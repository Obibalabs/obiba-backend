import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { PASSPHRASES, openStellarShieldClient, type StellarShieldClient } from '@obiba/confidential';
import type { AppConfig } from '../config';
import type { PrivateBalances } from './private-balance.resolver';
import type { BoundaryTransferExecutors, PersonalAccountRow } from './personal-accounts.service';

const STELLAR_PUB_RE = /^G[A-Z2-7]{55}$/;
const POLL_INTERVAL_MS = 1_500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scaleUnits(units: bigint, fromDecimals: number, toDecimals: number): bigint {
  if (toDecimals === fromDecimals) return units;
  if (toDecimals > fromDecimals) return units * 10n ** BigInt(toDecimals - fromDecimals);
  return units / 10n ** BigInt(fromDecimals - toDecimals);
}

export interface BoundaryExecutorDeps {
  pool: Pool;
  config: AppConfig;
  privateBalances: PrivateBalances | null;
  shieldClient?: StellarShieldClient | null;
  pollIntervalMs?: number;
}

export function createBoundaryTransferExecutors(deps: BoundaryExecutorDeps): BoundaryTransferExecutors {
  const { pool, config, privateBalances } = deps;
  const pollMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;

  let shield: StellarShieldClient | null = deps.shieldClient ?? null;
  if (
    !shield &&
    config.STELLAR_SHIELD_FUNDER_SECRET &&
    config.PRIVATE_BALANCE_RPC_URL &&
    config.PRIVATE_BALANCE_NETWORK &&
    config.PRIVATE_BALANCE_TOKEN &&
    config.PRIVATE_BALANCE_AUDITOR
  ) {
    shield = openStellarShieldClient({
      rpcUrl: config.PRIVATE_BALANCE_RPC_URL,
      passphrase: PASSPHRASES[config.PRIVATE_BALANCE_NETWORK],
      token: config.PRIVATE_BALANCE_TOKEN,
      auditor: config.PRIVATE_BALANCE_AUDITOR,
      funderSecret: config.STELLAR_SHIELD_FUNDER_SECRET,
    });
  }

  if (!shield) {
    return {};
  }

  const activeShield = shield;
  const timeoutMs = (config.STELLAR_SHIELD_TIMEOUT_SECONDS ?? 60) * 1000;

  async function resolveConfidentialAddress(uid: string, destination: PersonalAccountRow): Promise<string | null> {
    if (privateBalances?.service) {
      const view = await privateBalances.service.personal.view({
        uid,
        email: null,
        emailVerified: true,
        authTime: Math.floor(Date.now() / 1000),
      });
      if (view && view.state === 'active' && STELLAR_PUB_RE.test(view.account)) {
        return view.account;
      }
    }
    const isSharedCustody =
      destination.wallet_address === config.PRIVATE_BALANCE_VIEW_ACCOUNT ||
      destination.wallet_address === config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS;
    if (destination.wallet_address && !isSharedCustody && STELLAR_PUB_RE.test(destination.wallet_address)) {
      const registered = await activeShield.isConfidentialAccountActive(destination.wallet_address);
      if (registered) return destination.wallet_address;
    }
    return null;
  }

  async function settleLoop(envelope: string): Promise<'sent' | 'failed' | 'sending'> {
    const deadline = Date.now() + timeoutMs;
    let lastState: 'sent' | 'failed' | 'sending' = 'sending';
    while (Date.now() <= deadline) {
      try {
        lastState = await activeShield.settleDeposit(envelope);
      } catch {
        lastState = 'sending';
      }
      if (lastState === 'sent' || lastState === 'failed') return lastState;
      await sleep(pollMs);
    }
    return lastState;
  }

  async function releaseHold(uid: string, transferId: string): Promise<void> {
    try {
      await withUserTx(pool, uid, async (c) => {
        await c.query('select ledger.release_personal_public_bridge_hold($1)', [transferId]);
      });
    } catch {
    }
  }

  async function settleLedgerDebit(
    uid: string,
    transferId: string,
    source: PersonalAccountRow,
    destination: PersonalAccountRow,
    amountUnits: bigint,
    txHash: string,
    providerRef: string,
  ): Promise<string> {
    return withUserTx(pool, uid, async (c) => {
      const res = await c.query<{ journal_id: string }>(
        'select ledger.settle_personal_public_to_bridge($1, $2, $3, $4)::text as journal_id',
        [
          transferId,
          source.id,
          amountUnits.toString(),
          JSON.stringify({
            tx_hash: txHash,
            to_account: destination.label,
            provider_ref: providerRef,
          }),
        ],
      );
      return res.rows[0]!.journal_id;
    });
  }

  return {
    async executePublicToConfidential({ transferId, uid, source, destination, amountUnits }) {
      const targetAddress = await resolveConfidentialAddress(uid, destination);
      if (!targetAddress) {
        return {
          ok: false,
          stage: 'SOURCE',
          errorCode: 'DESTINATION_NOT_READY',
          errorMessage: 'Confidential Personal account is not registered on Stellar yet. Open Confidential Personal first to complete setup.',
        };
      }

      const activeOnChain = await activeShield.isConfidentialAccountActive(targetAddress).catch(() => false);
      if (!activeOnChain) {
        return {
          ok: false,
          stage: 'SOURCE',
          errorCode: 'DESTINATION_NOT_REGISTERED',
          errorMessage: 'Confidential Personal account is not active on the Stellar confidential contract.',
        };
      }

      const destinationUnits = scaleUnits(amountUnits, source.asset_decimals, destination.asset_decimals);
      const feeAmount = '0';
      const providerRef = `stellar-shield:${transferId}`;

      if (destinationUnits <= 0n) {
        return {
          ok: false,
          stage: 'SOURCE',
          errorCode: 'AMOUNT_TOO_SMALL',
          errorMessage: 'Amount is too small after network conversion fees.',
        };
      }

      try {
        await withUserTx(pool, uid, async (c) => {
          await c.query('select ledger.hold_personal_public_for_bridge($1, $2, $3)', [
            transferId,
            source.id,
            amountUnits.toString(),
          ]);
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to reserve funds';
        return {
          ok: false,
          stage: 'SOURCE',
          errorCode: msg.includes('insufficient') ? 'INSUFFICIENT_FUNDS' : 'HOLD_FAILED',
          errorMessage: msg.includes('insufficient')
            ? 'Insufficient available balance in your public account.'
            : 'Could not reserve source funds for this transfer.',
        };
      }

      let prepared: { envelope: string; hash: string };
      try {
        prepared = await activeShield.prepareDeposit(targetAddress, destinationUnits);
      } catch (err) {
        await releaseHold(uid, transferId);
        return {
          ok: false,
          stage: 'SOURCE',
          errorCode: 'SHIELD_PREPARE_FAILED',
          errorMessage: err instanceof Error ? err.message.slice(0, 200) : 'Failed to prepare Stellar confidential deposit.',
        };
      }

      await withUserTx(pool, uid, async (c) => {
        await c.query(
          `update ops.personal_account_transfers
              set shielding_envelope = $2,
                  destination_tx_hash = $3,
                  destination_amount = $4,
                  fee_amount = $5,
                  provider_ref = $6,
                  updated_at = now()
            where id = $1`,
          [transferId, prepared.envelope, prepared.hash, destinationUnits.toString(), feeAmount, providerRef],
        );
      });

      const settled = await settleLoop(prepared.envelope);
      if (settled === 'failed') {
        await releaseHold(uid, transferId);
        return {
          ok: false,
          stage: 'SOURCE',
          errorCode: 'SHIELD_REJECTED',
          errorMessage: 'Stellar confidential deposit was rejected on-chain. Your public balance has been restored.',
          providerRef,
          destinationTxHash: prepared.hash,
          destinationAmount: destinationUnits.toString(),
        };
      }

      if (settled !== 'sent') {
        return {
          ok: false,
          stage: 'SHIELDING',
          errorCode: 'SHIELD_PENDING',
          errorMessage: 'Stellar confidential deposit is still confirming. Use Retry shielding to finalize.',
          providerRef,
          destinationTxHash: prepared.hash,
          destinationAmount: destinationUnits.toString(),
        };
      }

      const journalId = await settleLedgerDebit(
        uid,
        transferId,
        source,
        destination,
        amountUnits,
        prepared.hash,
        providerRef,
      );

      return {
        ok: true,
        destinationAmount: destinationUnits.toString(),
        feeAmount,
        providerRef,
        sourceTxHash: null,
        destinationTxHash: prepared.hash,
        shieldingTxHash: prepared.hash,
        journalId,
      };
    },

    async retryPublicToConfidentialShielding({ transfer, source, destination }) {
      const stored = await withUserTx(pool, transfer.uid, async (c) => {
        const row = (
          await c.query<{ shielding_envelope: string | null; destination_tx_hash: string | null; provider_ref: string | null }>(
            'select shielding_envelope, destination_tx_hash, provider_ref from ops.personal_account_transfers where id = $1',
            [transfer.id],
          )
        ).rows[0];
        return row ?? null;
      });

      const providerRef = stored?.provider_ref ?? transfer.provider_ref ?? `stellar-shield:${transfer.id}`;
      let txHash = stored?.destination_tx_hash ?? transfer.destination_tx_hash;
      let state: 'sent' | 'failed' | 'sending' = 'sending';

      if (txHash) {
        const checked = await activeShield.checkDepositHash(txHash).catch(() => 'pending' as const);
        if (checked === 'sent') state = 'sent';
        else if (checked === 'failed') state = 'failed';
      }

      if (state !== 'sent' && stored?.shielding_envelope) {
        state = await settleLoop(stored.shielding_envelope);
      }

      if (state === 'failed') {
        const targetAddress = await resolveConfidentialAddress(transfer.uid, destination);
        const destUnits = BigInt(transfer.destination_amount ?? scaleUnits(BigInt(transfer.amount), transfer.source_decimals, transfer.destination_decimals).toString());
        if (!targetAddress || destUnits <= 0n) {
          return { ok: false, errorCode: 'DESTINATION_NOT_READY', errorMessage: 'Confidential destination is unavailable.' };
        }
        try {
          const fresh = await activeShield.prepareDeposit(targetAddress, destUnits);
          txHash = fresh.hash;
          await withUserTx(pool, transfer.uid, async (c) => {
            await c.query(
              'update ops.personal_account_transfers set shielding_envelope = $2, destination_tx_hash = $3, updated_at = now() where id = $1',
              [transfer.id, fresh.envelope, fresh.hash],
            );
          });
          state = await settleLoop(fresh.envelope);
        } catch (err) {
          return {
            ok: false,
            errorCode: 'SHIELD_RETRY_FAILED',
            errorMessage: err instanceof Error ? err.message.slice(0, 200) : 'Failed to retry Stellar shielding.',
          };
        }
      }

      if (state !== 'sent' || !txHash) {
        return {
          ok: false,
          errorCode: 'SHIELD_PENDING',
          errorMessage: 'Stellar deposit has not confirmed yet. Please retry shortly.',
        };
      }

      const journalId = await settleLedgerDebit(
        transfer.uid,
        transfer.id,
        source,
        destination,
        BigInt(transfer.amount),
        txHash,
        providerRef,
      );

      await withUserTx(pool, transfer.uid, async (c) => {
        await c.query(
          'update ops.personal_account_transfers set journal_id = coalesce(journal_id, $2::bigint), updated_at = now() where id = $1',
          [transfer.id, journalId],
        );
      });

      return { ok: true, shieldingTxHash: txHash };
    },
  };
}
