import type { Queue } from 'bullmq';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { withTx } from '@obiba/db';
import { passkeyFromCose, MAIL_ATTEMPTS, MAIL_QUEUE, TOPIC_QUEUE, TOPICS, accountIdFor, accountNameProblem, internalAccountLabel, isObibaUserAccount, emailJob, enqueueEmail, originLabel, publishUserEvents, states, type EventPublisher, type Topic, type TokenSpec, type TypedEmailJob } from '@obiba/domain';
import { depositState, verifyStellarTransfer, type OneClickClient, type OneClickStatus } from '@obiba/intents';
import {
  DEFAULT_RELAY_METHODS,
  RpcError,
  accountCallAction,
  actions,
  buildSignedTx,
  checkRelayable,
  isFailure,
  neverIncluded,
  provisionActions,
  provisionActionsV2,
  signedDelegateAction,
  verifyProvisioned,
  verifyProvisionedV2,
  type AccountCallV2,
  type ExpectedCode,
  type RelayCheck,
  type NearRpc,
  type StorageSponsor,
  type NonceSource,
  type Signer,
} from '@obiba/near';

export interface Budget {
  take(key: string, limit: number, ttlSeconds: number): Promise<boolean>;
}

export class OutboxDispatcher {
  constructor(
    private readonly pool: Pool,
    private readonly queues: Record<string, Queue>,
    private readonly log: Logger,
  ) {}

  async dispatchBatch(limit = 100): Promise<number> {
    return withTx(this.pool, async (c) => {
      const rows = await c.query<{ id: string; topic: string; payload: unknown }>(
        'select id, topic, payload from infra.outbox where dispatched_at is null order by id limit $1 for update skip locked',
        [limit],
      );
      for (const row of rows.rows) {
        const queueName = TOPIC_QUEUE[row.topic as Topic];
        const queue = queueName ? this.queues[queueName] : undefined;
        if (!queue) {
          this.log.error({ topic: row.topic, id: row.id }, 'outbox row has unknown topic');
          continue;
        }
        const mail = queueName === MAIL_QUEUE;
        await queue.add(row.topic, row.payload, {
          jobId: `outbox-${row.id}`,
          attempts: mail ? MAIL_ATTEMPTS : 8,
          backoff: { type: 'exponential', delay: mail ? 5_000 : 2_000 },
          removeOnComplete: 1_000,
          removeOnFail: false,
        });
        await c.query('update infra.outbox set dispatched_at = now() where id = $1', [row.id]);
      }
      return rows.rowCount ?? 0;
    });
  }
}

export interface ProvisionConfig {
  factoryAccount: string;
  relayerAccount: string;
  payContract: string;
  networkId: string;
  tokens: TokenSpec[];
  guardianPublicKey: string;
  dailyLimitUsd: bigint;
  maxOpAmountUsd: bigint;
  fundingYocto: bigint;
  deviceAllowanceYocto: bigint;
  storageDepositYocto: bigint;
  code: { codeHash: Uint8Array } | { wasm: Uint8Array };
  expectedCode: ExpectedCode;
  dailyProvisionCap: number;
  passkeyAccounts?: PasskeyAccounts | null;
}

export interface PasskeyAccounts {
  rpId: string;
  deskPublicKeys: string[];
  governanceContract: string;
  intentsContract: string;
  dailyLimitUsd: bigint;
}

export type ProvisionOutcome = 'provisioned' | 'already_active' | 'skipped' | 'quarantined' | 'over_budget';

export class Provisioner {
  constructor(
    private readonly pool: Pool,
    private readonly rpc: NearRpc,
    private readonly factory: Signer,
    private readonly relayer: Signer,
    private readonly nonces: NonceSource,
    private readonly budget: Budget,
    private readonly cfg: ProvisionConfig,
    private readonly log: Logger,
  ) {}

  async provision(uid: string): Promise<ProvisionOutcome> {
    const t = (await this.pool.query('select * from ops.provisioning_target($1)', [uid])).rows[0];
    if (!t || t.status !== 'active' || !t.pilot_allowed || !t.device_key) return 'skipped';
    if (t.account_status === 'active') return 'already_active';
    if (t.account_status === 'quarantined') return 'quarantined';
    const setup = await this.passkeySetup(uid, t.account_id);
    if (setup === 'waiting') return 'skipped';
    let accountId: string = t.account_id;
    if (!accountId) {
      if (t.account_name && accountNameProblem(t.account_name, this.cfg.factoryAccount) !== null) return 'skipped';
      const day = new Date().toISOString().slice(0, 10);
      if (!(await this.budget.take(`prov:${day}`, this.cfg.dailyProvisionCap, 172_800))) return 'over_budget';
      accountId = t.account_name ? accountIdFor(t.account_name, this.cfg.factoryAccount) : await this.internalAccountId();
      if (await this.rpc.accountExists(accountId)) {
        await this.audit(uid, 'account.provision', accountId, 'FAILED', { reason: 'name_exists_on_chain' });
        this.log.error({ accountId }, 'chosen account name already exists on-chain');
        return 'skipped';
      }
      await this.pool.query("insert into chain.accounts(account_id, uid, status, contract_version) values ($1, $2, 'provisioning', $3)", [accountId, uid, setup ? 2 : 1]);
    }
    if (!(await this.rpc.accountExists(accountId))) {
      const status = await this.send(
        this.factory,
        this.cfg.factoryAccount,
        accountId,
        setup ? provisionActionsV2({ ...setup, fundingYocto: this.cfg.fundingYocto, code: this.cfg.code }) : provisionActions({
          accountId,
          devicePublicKey: t.device_key,
          guardianPublicKey: this.cfg.guardianPublicKey,
          payContract: this.cfg.payContract,
          networkId: this.cfg.networkId,
          tokens: this.cfg.tokens.map(({ token, decimals }) => ({ token, decimals })),
          dailyLimitUsd: this.cfg.dailyLimitUsd,
          maxOpAmountUsd: this.cfg.maxOpAmountUsd,
          fundingYocto: this.cfg.fundingYocto,
          deviceAllowanceYocto: this.cfg.deviceAllowanceYocto,
          code: this.cfg.code,
        }),
      );
      if (isFailure(status.status)) throw new Error('provisioning transaction failed');
    }
    const check = setup ? await verifyProvisionedV2(this.rpc, accountId, setup, this.cfg.expectedCode) : await verifyProvisioned(this.rpc, accountId, t.device_key, this.cfg.expectedCode);
    if (!check.ok) {
      await this.pool.query("update chain.accounts set status = 'quarantined' where account_id = $1", [accountId]);
      await this.audit(uid, 'account.quarantine', accountId, 'FAILED', { reason: check.reason });
      this.log.error({ accountId, reason: check.reason }, 'provisioned account failed verification');
      return 'quarantined';
    }
    for (const token of this.cfg.tokens) {
      const reg = await this.rpc.view<unknown>(token.token, 'storage_balance_of', { account_id: accountId });
      if (reg) continue;
      const status = await this.send(this.relayer, this.cfg.relayerAccount, token.token, [
        actions.functionCall('storage_deposit', { account_id: accountId, registration_only: true }, 30_000_000_000_000n, this.cfg.storageDepositYocto),
      ]);
      if (isFailure(status.status)) throw new Error(`storage registration failed for ${token.token}`);
    }
    await withTx(this.pool, async (c) => {
      await c.query("update chain.accounts set status = 'active' where account_id = $1", [accountId]);
      await c.query("update identity.devices set status = 'active' where uid = $1 and initial and status = 'pending'", [uid]);
      if (setup) {
        await c.query(
          "update identity.devices d set status = 'active' from identity.passkeys p where p.uid = $1 and p.device_public_key = d.public_key and p.public_key = $2 and d.status = 'pending'",
          [uid, setup.cose],
        );
        await c.query("update identity.passkeys set status = 'active' where uid = $1 and public_key = $2 and status = 'pending'", [uid, setup.cose]);
      }
    });
    await this.audit(uid, 'account.provision', accountId, 'ALLOWED', {});
    return 'provisioned';
  }

  private async passkeySetup(uid: string, existing: string | null) {
    const accounts = this.cfg.passkeyAccounts;
    if (existing) {
      const r = await this.pool.query<{ contract_version: number }>('select contract_version from chain.accounts where account_id = $1', [existing]);
      if (r.rows[0]?.contract_version !== 2) return null;
    }
    if (!accounts) return existing ? 'waiting' : null;
    const cose = (await this.pool.query<{ key: string | null }>('select ops.provisioning_passkey($1) as key', [uid])).rows[0]?.key;
    if (!cose) return 'waiting';
    return {
      cose,
      passkey: passkeyFromCose(Buffer.from(cose, 'base64url')),
      guardianPublicKey: this.cfg.guardianPublicKey,
      deskPublicKeys: accounts.deskPublicKeys,
      payContract: this.cfg.payContract,
      intentsContract: accounts.intentsContract,
      governanceContract: accounts.governanceContract,
      networkId: this.cfg.networkId,
      rpId: accounts.rpId,
      tokens: this.cfg.tokens.map(({ token, decimals }) => ({ token, decimals })),
      dailyLimitUsd: accounts.dailyLimitUsd,
    };
  }

  private async send(signer: Signer, sender: string, receiver: string, list: Parameters<typeof buildSignedTx>[5]) {
    const tx = await buildSignedTx(this.rpc, signer, this.nonces, sender, receiver, list);
    try {
      return await this.rpc.sendTx(tx.signedBase64, 'FINAL');
    } catch (err) {
      if (neverIncluded(err)) await this.nonces.reset(sender, await signer.publicKey());
      throw err;
    }
  }

  private async internalAccountId(): Promise<string> {
    for (let i = 0; i < 5; i++) {
      const id = `${internalAccountLabel()}.${this.cfg.factoryAccount}`;
      const taken = await this.pool.query('select 1 from chain.accounts where account_id = $1', [id]);
      if (!taken.rowCount && !(await this.rpc.accountExists(id))) return id;
    }
    throw new Error('could not allocate an account id');
  }

  private async audit(actor: string, action: string, target: string, outcome: string, details: Record<string, string>) {
    await this.pool.query('insert into audit.log(actor, action, target, outcome, details) values ($1, $2, $3, $4, $5)', [actor, action, target, outcome, JSON.stringify(details)]);
  }
}

export interface RelayConfig {
  relayerAccount: string;
  accountSuffix: string;
  maxGas: bigint;
  maxRelaysPerUserPerDay: number;
}

export type RelayOutcome = 'relayed' | 'not_submittable' | 'rejected' | 'over_budget';

export class Relayer {
  constructor(
    private readonly pool: Pool,
    private readonly rpc: NearRpc,
    private readonly signer: Signer,
    private readonly nonces: NonceSource,
    private readonly budget: Budget,
    private readonly cfg: RelayConfig,
    private readonly log: Logger,
    private readonly sponsor: StorageSponsor,
  ) {}

  async relay(opId: string): Promise<RelayOutcome> {
    const op = (
      await this.pool.query<{ uid: string; account_id: string; status: string; signed_delegate: string | null; signed_call: AccountCallV2 | null; relay_attempts: number }>(
        'select uid, account_id, status, signed_delegate, signed_call, relay_attempts from ops.prepared_ops where op_id = $1',
        [opId],
      )
    ).rows[0];
    if (!op || (!op.signed_delegate && !op.signed_call) || !['SUBMITTED', 'RELAYED', 'UNKNOWN'].includes(op.status)) return 'not_submittable';
    const check = op.signed_call ? this.checkCall(op.account_id, op.signed_call) : checkRelayable(op.signed_delegate!, { accountSuffix: this.cfg.accountSuffix, allowedMethods: DEFAULT_RELAY_METHODS, maxGas: this.cfg.maxGas });
    if (!check.ok || check.sender !== op.account_id) {
      await this.fail(opId, op.uid, check.ok ? 'sender_mismatch' : check.reason);
      return 'rejected';
    }
    const day = new Date().toISOString().slice(0, 10);
    if (!(await this.budget.take(`relay:${op.uid}:${day}`, this.cfg.maxRelaysPerUserPerDay, 172_800))) {
      await this.fail(opId, op.uid, 'relay_budget');
      return 'over_budget';
    }
    await this.sponsor.ensure(op.account_id, check.method);
    const tx = await buildSignedTx(this.rpc, this.signer, this.nonces, this.cfg.relayerAccount, op.account_id, [op.signed_call ? accountCallAction(op.signed_call) : signedDelegateAction(op.signed_delegate!)]);
    await withTx(this.pool, async (c) => {
      await c.query(
        "update ops.prepared_ops set status = 'RELAYED', relay_tx_hashes = array_append(relay_tx_hashes, $2), relay_attempts = relay_attempts + 1, updated_at = now() where op_id = $1",
        [opId, tx.hash],
      );
      await c.query('insert into infra.outbox(topic, payload) values ($1, $2)', [TOPICS.ingest, JSON.stringify({ tx_hash: tx.hash, sender: this.cfg.relayerAccount })]);
    });
    try {
      await this.rpc.sendTx(tx.signedBase64, 'INCLUDED_FINAL');
    } catch (err) {
      if (err instanceof RpcError && /InvalidNonce|INVALID_TRANSACTION/.test(err.message)) {
        await this.nonces.reset(this.cfg.relayerAccount, await this.signer.publicKey());
        throw err;
      }
      this.log.warn({ opId, tx: tx.hash }, 'relay outcome unknown; indexer will resolve by hash');
      await this.pool.query("update ops.prepared_ops set status = 'UNKNOWN', updated_at = now() where op_id = $1 and status = 'RELAYED'", [opId]);
    }
    return 'relayed';
  }

  private checkCall(accountId: string, call: AccountCallV2): RelayCheck {
    if (!isObibaUserAccount(accountId, this.cfg.accountSuffix.slice(1))) return { ok: false, reason: 'sender_not_obiba' };
    if (call.method !== 'execute') return { ok: false, reason: 'method' };
    return { ok: true, sender: accountId, method: call.method };
  }

  private async fail(opId: string, uid: string, reason: string) {
    await withTx(this.pool, async (c) => {
      await c.query("update ops.prepared_ops set status = 'FAILED', updated_at = now() where op_id = $1 and status in ('SUBMITTED', 'RELAYED', 'UNKNOWN')", [opId]);
      await c.query("select ledger.close_hold($1, 'RELEASED')", [`op:${opId}`]);
      await c.query("insert into audit.log(actor, action, target, outcome, details) values ($1, 'op.relay', $2, 'DENIED', $3)", [uid, opId, JSON.stringify({ reason })]);
    });
  }
}
import type { TreasuryArrivals } from './treasury-arrival';

const NO_PUBLISH: EventPublisher = { publish: async () => 0 };

export function swapHashes(st: Pick<OneClickStatus, 'swapDetails'>): { origin: string[]; near: string[] } {
  const pick = (v: Array<{ hash: string }> | undefined) =>
    (v ?? []).map((h) => h?.hash).filter((h): h is string => typeof h === 'string' && /^[0-9A-Za-z]{32,90}$/.test(h)).slice(0, 10);
  return { origin: pick(st.swapDetails?.originChainTxHashes), near: pick(st.swapDetails?.destinationChainTxHashes) };
}

const ACTIVE_DEPOSIT_STATES = ['AWAITING_DEPOSIT', 'DETECTED', 'CONVERTING', 'INCOMPLETE', 'REFUND_PENDING', 'VERIFYING_SETTLEMENT'];
const VERIFY_TIMEOUT_MINUTES = 30;
const QUOTE_GRACE_HOURS = 72;

interface DepositPollRow {
  id: string;
  uid: string;
  checkout_id?: string | null;
  deposit_address: string;
  deposit_memo: string | null;
  status: string;
  stale: boolean;
  expired: boolean;
  tx_hashes: { origin?: string[]; near?: string[] } | null;
  origin_asset: string;
  amount_formatted: string | null;
  source_chain_id: string | null;
  source_network: string | null;
  source_asset: string | null;
  refund_address: string | null;
  provider_status: string | null;
  check_failures: number;
  destination_network?: string | null;
  destination_chain?: string | null;
  destination_address?: string | null;
  destination_usdc_contract?: string | null;
  destination_tx_hash?: string | null;
  min_amount_out?: string | null;
  requires_shielding?: boolean;
  privacy_mode?: string | null;
  business_id?: string | null;
  message?: string | null;
}

const REFUND_STATES = new Set(['INCOMPLETE', 'REFUND_PENDING', 'REFUNDED']);
const MAX_BACKOFF_MINUTES = 60;

const DECIMAL = /^\d{1,30}(\.\d{1,24})?$/;

export function depositEmail(d: Pick<DepositPollRow, 'id' | 'uid' | 'origin_asset' | 'amount_formatted' | 'checkout_id'>, to: states.DepositState, at = new Date().toISOString()): TypedEmailJob | null {
  if (d.checkout_id) return null;
  const facts = { depositId: d.id, origin: originLabel(d.origin_asset), amount: d.amount_formatted && DECIMAL.test(d.amount_formatted) ? d.amount_formatted : null, at };
  const target = { uid: d.uid };
  switch (to) {
    case 'REVIEW_REQUIRED':
      return emailJob('DEPOSIT_REVIEW', target, `deposit:${d.id}:REVIEW`, facts);
    case 'INCOMPLETE':
    case 'REFUND_PENDING':
      return emailJob('DEPOSIT_FAILED', target, `deposit:${d.id}:REFUNDING`, { ...facts, reason: 'REFUNDING' });
    case 'REFUNDED':
      return emailJob('DEPOSIT_FAILED', target, `deposit:${d.id}:REFUNDED`, { ...facts, reason: 'REFUNDED' });
    case 'FAILED':
      return emailJob('DEPOSIT_FAILED', target, `deposit:${d.id}:FAILED`, { ...facts, reason: 'FAILED' });
    default:
      return null;
  }
}

export interface StellarDepositVerifyOptions {
  horizonUrl?: string;
  defaultUsdcIssuer?: string;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIDEPOOL_STELLAR_ISSUER = 'GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN';

function stellarIssuerFromContract(contract: string | null | undefined, fallback: string): string {
  if (contract && contract.startsWith('USDC:')) {
    const iss = contract.slice(5);
    if (/^G[A-Z2-7]{55}$/.test(iss)) return iss;
  }
  return fallback;
}

export class DepositPoller {
  constructor(
    private readonly pool: Pool,
    private readonly oneclick: Pick<OneClickClient, 'status'>,
    private readonly intentsSender: string,
    private readonly log: Logger,
    private readonly publisher: EventPublisher = NO_PUBLISH,
    private readonly stellar: StellarDepositVerifyOptions = {},
    private readonly treasury: TreasuryArrivals | null = null,
  ) {}

  private async settleTreasury(d: DepositPollRow, hashes: string[]): Promise<boolean> {
    const kept = await this.treasury?.find(hashes, d.message, BigInt(d.min_amount_out ?? '1'));
    if (!kept || !d.business_id) return false;
    const settled = await withTx(this.pool, async (c) => {
      const r = await c.query(
        `update ops.deposits set status = 'CREDITED', destination_tx_hash = $2, actual_settled_amount = $3::numeric, updated_at = now()
          where id = $1 and status = 'VERIFYING_SETTLEMENT' and business_id is not null and destination_chain = 'near'`,
        [d.id, kept.txHash, kept.units.toString()],
      );
      if (!r.rowCount) return false;
      await c.query(
        "insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details) values ($1, $2, 'VERIFYING_SETTLEMENT', 'CREDITED', 'destination_adapter', $3, $4)",
        [d.id, d.uid, kept.txHash, JSON.stringify({ destination_network: d.destination_network ?? 'near', settled_units: kept.units.toString() })],
      );
      await c.query(
        "select ops.record_notification($1, 'DEPOSIT_CONFIRMED', $2, 'Treasury deposit completed', 'Funds have been added to your Business Treasury.', $3, 'deposit', 'business')",
        [d.uid, d.id, `/business/treasury?b=${encodeURIComponent(d.business_id!)}`],
      );
      return true;
    });
    if (settled) {
      await publishUserEvents(this.publisher, [
        { uid: d.uid, kind: 'deposit', id: d.id, status: 'CREDITED' },
        { uid: d.uid, kind: 'notification', id: d.id, status: 'DEPOSIT_CONFIRMED' },
      ]);
    }
    return settled;
  }

  private async verifyAndSettleStellar(d: DepositPollRow, txHash: string): Promise<'credited' | 'shielding_pending' | 'review' | 'pending'> {
    const destNet = (d.destination_network ?? 'stellar-testnet').toLowerCase();
    const horizonUrl = this.stellar.horizonUrl ?? (destNet === 'stellar' || destNet === 'stellar-mainnet' ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org');
    const issuer = stellarIssuerFromContract(d.destination_usdc_contract, this.stellar.defaultUsdcIssuer ?? DEFAULT_TIDEPOOL_STELLAR_ISSUER);
    const recipient = d.destination_address ?? '';
    if (!/^G[A-Z2-7]{55}$/.test(recipient) || !d.min_amount_out) return 'review';
    const check = await verifyStellarTransfer(
      horizonUrl,
      {
        txHash,
        recipient,
        minAmount: BigInt(d.min_amount_out),
        assetCode: 'USDC',
        assetIssuer: issuer,
      },
      this.stellar.fetchImpl,
    );
    if (!check.ok) {
      if (check.final) {
        await this.move(d, 'REVIEW_REQUIRED', { reason: check.reason });
        return 'review';
      }
      return 'pending';
    }
    if (d.checkout_id) {
      const outcome = await withTx(this.pool, async (c) => {
        const r = await c.query<{ s: string }>('select ops.credit_verified_stellar_checkout_deposit($1, $2, $3::numeric, $4::bigint, $5, $6) as s', [
          d.id,
          txHash,
          check.amount.toString(),
          check.ledger.toString(),
          recipient,
          d.destination_usdc_contract ?? `USDC:${issuer}`,
        ]);
        return r.rows[0]?.s ?? 'REVIEW';
      });
      if (outcome === 'CREDITED' || outcome === 'DUPLICATE') {
        await publishUserEvents(this.publisher, [{ uid: d.uid, kind: 'invoice', id: d.checkout_id, status: 'PAID' }]);
        return 'credited';
      }
      return 'review';
    }
    if (!d.requires_shielding && (d.privacy_mode ?? 'public') === 'public') {
      const bizId = d.business_id ?? null;
      await withTx(this.pool, async (c) => {
        await c.query(
          'select * from ops.credit_verified_stellar_public_deposit($1, $2, $3::numeric, $4::bigint, $5, $6)',
          [d.id, txHash, check.amount.toString(), check.ledger.toString(), recipient, d.destination_usdc_contract ?? `USDC:${issuer}`],
        );
        if (bizId) {
          await c.query(
            "select ops.record_notification($1, 'DEPOSIT_CONFIRMED', $2, 'Treasury deposit completed', 'Funds have been added to your Business Treasury.', $3, 'deposit', 'business')",
            [d.uid, d.id, `/business/treasury?b=${encodeURIComponent(bizId)}`],
          );
        } else {
          await c.query("select ops.record_notification($1, 'DEPOSIT_CONFIRMED', $2, 'Deposit completed', 'Your funds have been added to your account.', '/activity', 'deposit', 'personal')", [d.uid, d.id]);
        }
      });
      const uids = bizId
        ? (await this.pool.query<{ uid: string }>('select uid from ops.worker_business_member_uids($1)', [bizId]).catch(() => ({ rows: [{ uid: d.uid }] }))).rows.map((r) => r.uid)
        : [d.uid];
      const targets = [...new Set([d.uid, ...uids])];
      await publishUserEvents(
        this.publisher,
        targets.flatMap((u) => [
          { uid: u, kind: 'deposit' as const, id: d.id, status: 'CREDITED' },
          { uid: u, kind: 'balance' as const, id: d.id, status: 'CREDITED' },
          ...(u === d.uid ? [{ uid: u, kind: 'notification' as const, id: d.id, status: 'DEPOSIT_CONFIRMED' }] : []),
        ]),
      );
      return 'credited';
    }
    await withTx(this.pool, async (c) => {
      await c.query(
        `update ops.deposits
            set status = 'SHIELDING_PENDING',
                destination_tx_hash = $2,
                actual_settled_amount = $3::numeric,
                shielding_status = 'PENDING',
                shielding_error = null,
                shielding_next_at = now(),
                updated_at = now()
          where id = $1 and status in ('VERIFYING_SETTLEMENT', 'DESTINATION_SETTLEMENT_CONFIRMED')`,
        [d.id, txHash, check.amount.toString()],
      );
      await c.query(
        "insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details) values ($1, $2, $3, 'SHIELDING_PENDING', 'destination_adapter', $4, $5)",
        [d.id, d.uid, d.status, txHash, JSON.stringify({ destination_network: destNet, settled_stroops: check.amount.toString() })],
      );
    });
    await publishUserEvents(this.publisher, [{ uid: d.uid, kind: 'deposit', id: d.id, status: 'SHIELDING_PENDING' }]);
    return 'shielding_pending';
  }

  private async askForCredit(depositId: string, txHashes: string[]): Promise<void> {
    for (const hash of txHashes.filter((h) => /^[1-9A-HJ-NP-Za-km-z]{32,64}$/.test(h))) {
      await this.pool.query(
        `insert into infra.outbox(topic, payload) select $1, $2::jsonb
          where not exists (select 1 from infra.outbox o where o.topic = $1 and o.payload->>'deposit_id' = $3 and o.payload->>'tx_hash' = $4 and o.created_at > now() - interval '1 minute')`,
        [TOPICS.ingest, JSON.stringify({ tx_hash: hash, sender: this.intentsSender, deposit_id: depositId }), depositId, hash],
      );
    }
  }

  async pollBatch(limit = 25): Promise<number> {
    const rows = (
      await this.pool.query<DepositPollRow>(
        `select id, uid, deposit_address, deposit_memo, status, tx_hashes, origin_asset, quote->'quote'->>'amountInFormatted' as amount_formatted,
                source_chain_id::text, source_network, source_asset, refund_address, provider_status, check_failures,
                destination_network, destination_chain, destination_address, destination_usdc_contract, destination_tx_hash,
                min_amount_out::text, requires_shielding, privacy_mode, checkout_id, business_id, quote->'quoteRequest'->>'customRecipientMsg' as message,
                updated_at < now() - make_interval(mins => $2) as stale,
                coalesce(deadline, created_at + interval '1 hour') + make_interval(hours => $3) < now() as expired
           from ops.deposits where status = any($1) and coalesce(provider, '') <> 'starknet_direct' and (next_check_at is null or next_check_at <= now())
             or (status = 'EXPIRED' and coalesce(provider, '') <> 'starknet_direct' and (next_check_at is null or next_check_at <= now())
                 and exists (select 1 from ops.evm_source_transfers t where t.deposit_id = ops.deposits.id and t.direction = 'in' and t.status = 'final')
                 and not exists (select 1 from ops.evm_source_transfers t where t.deposit_id = ops.deposits.id and t.direction = 'out' and t.status = 'final'))
          order by next_check_at nulls first, updated_at limit $4`,
        [ACTIVE_DEPOSIT_STATES, VERIFY_TIMEOUT_MINUTES, QUOTE_GRACE_HOURS, limit],
      )
    ).rows;
    let moved = 0;
    if (rows.length) await this.pool.query('update ops.deposits set next_check_at = clock_timestamp() where id = any($1)', [rows.map((r) => r.id)]);
    for (const d of rows) {
      if (d.status === 'VERIFYING_SETTLEMENT' && d.stale) {
        moved += await this.move(d, 'REVIEW_REQUIRED', { reason: 'settlement_not_verified' });
        continue;
      }
      let st;
      try {
        st = await this.oneclick.status(d.deposit_address, d.deposit_memo);
      } catch {
        await this.pool.query(
          "update ops.deposits set check_failures = check_failures + 1, next_check_at = now() + make_interval(mins => least(power(2, least(check_failures, 20)), $2)::int), last_error = 'provider_unavailable' where id = $1",
          [d.id, MAX_BACKOFF_MINUTES],
        );
        continue;
      }
      if (d.check_failures > 0 || st.status !== d.provider_status) {
        await this.pool.query('update ops.deposits set check_failures = 0, next_check_at = null, last_error = null, provider_status = $2 where id = $1', [d.id, String(st.status).slice(0, 40)]);
      }
      const hashes = swapHashes(st);
      const hashesChanged = hashes.origin.join() !== (d.tx_hashes?.origin ?? []).join() || hashes.near.join() !== (d.tx_hashes?.near ?? []).join();
      let next = depositState(st.status);
      if (d.expired && d.status === 'AWAITING_DEPOSIT' && (!next || next === 'AWAITING_DEPOSIT')) next = 'EXPIRED';
      if (d.status === 'EXPIRED' && (!next || next === 'AWAITING_DEPOSIT' || next === 'EXPIRED')) {
        await this.pool.query("update ops.deposits set next_check_at = now() + interval '10 minutes' where id = $1", [d.id]);
        continue;
      }
      if (!next || next === d.status) {
        if (hashesChanged && (hashes.origin.length || hashes.near.length)) {
          await this.pool.query('update ops.deposits set tx_hashes = $2, updated_at = now() where id = $1', [d.id, JSON.stringify(hashes)]);
          await publishUserEvents(this.publisher, [{ uid: d.uid, kind: 'deposit', id: d.id, status: d.status }]);
        }
        const destChain = (d.destination_chain ?? (d.destination_network?.startsWith('stellar') ? 'stellar' : 'near')).toLowerCase();
        if (d.status === 'VERIFYING_SETTLEMENT' && destChain === 'near' && d.business_id && (await this.settleTreasury(d, hashes.near))) moved++;
        if (d.status === 'VERIFYING_SETTLEMENT' && destChain === 'near' && !d.business_id) await this.askForCredit(d.id, hashes.near);
        if (d.status === 'VERIFYING_SETTLEMENT' && destChain === 'stellar') {
          const stellarHash =
            (st.swapDetails?.destinationChainTxHashes ?? []).map((x) => x.hash).find((h) => typeof h === 'string' && /^[0-9a-fA-F]{64}$/.test(h)) ??
            d.destination_tx_hash ??
            null;
          if (stellarHash) {
            const settled = await this.verifyAndSettleStellar(d, stellarHash);
            if (settled !== 'pending') moved++;
          }
        }
        continue;
      }
      if (!states.deposit.can(d.status as states.DepositState, next)) {
        this.log.warn({ deposit: d.id, from: d.status, to: next }, 'ignoring impossible deposit transition');
        continue;
      }
      const applied = await withTx(this.pool, async (c) => {
        const cas = await c.query('update ops.deposits set status = $3, tx_hashes = $4, updated_at = now() where id = $1 and status = $2', [d.id, d.status, next, JSON.stringify(hashes)]);
        if (!cas.rowCount) return false;
        await c.query('insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details) values ($1, $2, $3, $4, $5, $6, $7)', [
          d.id,
          d.uid,
          d.status,
          next,
          next === 'EXPIRED' ? 'expiry' : 'provider',
          String(st.status).slice(0, 40),
          JSON.stringify({ refundReason: st.swapDetails?.refundReason ?? null, refundedAmount: st.swapDetails?.refundedAmount ?? null }),
        ]);
        if (REFUND_STATES.has(next!) && d.source_chain_id && d.source_network && d.refund_address) {
          const reported = next === 'REFUNDED';
          await c.query(
            `insert into ops.deposit_refunds(deposit_id, uid, source_network, source_chain_id, refund_address, refund_asset, provider_status, provider_reason, provider_amount, status, reported_at)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, case when $11 then now() end)
             on conflict (deposit_id) do update set
               provider_status = excluded.provider_status, provider_reason = excluded.provider_reason, provider_amount = excluded.provider_amount,
               status = case when ops.deposit_refunds.status in ('EXPECTED', 'PROVIDER_REPORTED') then excluded.status else ops.deposit_refunds.status end,
               reported_at = coalesce(ops.deposit_refunds.reported_at, excluded.reported_at), updated_at = now()`,
            [
              d.id,
              d.uid,
              d.source_network,
              d.source_chain_id,
              d.refund_address,
              d.source_asset ?? d.origin_asset,
              String(st.status).slice(0, 40),
              typeof st.swapDetails?.refundReason === 'string' ? st.swapDetails.refundReason.slice(0, 64) : null,
              typeof st.swapDetails?.refundedAmount === 'string' && /^\d{1,78}$/.test(st.swapDetails.refundedAmount) ? st.swapDetails.refundedAmount : null,
              reported ? 'PROVIDER_REPORTED' : 'EXPECTED',
              reported,
            ],
          );
        }
        const email = depositEmail(d, next!);
        if (email) await enqueueEmail(c, email);
        if (next === 'REFUNDED') {
          await c.query("select ops.record_notification($1, 'DEPOSIT_REFUNDED', $2, 'Deposit refunded', 'Your deposit was refunded to your refund address.', '/activity', 'deposit', 'personal')", [d.uid, d.id]);
        } else if (next === 'FAILED') {
          await c.query("select ops.record_notification($1, 'DEPOSIT_FAILED', $2, 'Deposit failed', 'Your deposit could not be completed.', '/activity', 'deposit', 'personal')", [d.uid, d.id]);
        } else if (next === 'REVIEW_REQUIRED') {
          await c.query("select ops.record_notification($1, 'DEPOSIT_REVIEW', $2, 'Deposit under review', 'Our team is reviewing your deposit.', '/activity', 'deposit', 'personal')", [d.uid, d.id]);
        }
        if (next === 'VERIFYING_SETTLEMENT') {
          const destNet = (d.destination_network ?? 'near').toLowerCase();
          if (d.business_id && (destNet === 'near' || destNet.startsWith('near-'))) {
            this.log.debug({ deposit: d.id }, 'treasury deposit waits for its receipt');
          } else if (destNet === 'near' || destNet.startsWith('near-')) {
            for (const h of st.swapDetails?.destinationChainTxHashes ?? []) {
              if (typeof h.hash !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,64}$/.test(h.hash)) continue;
              await c.query('insert into infra.outbox(topic, payload) values ($1, $2)', [TOPICS.ingest, JSON.stringify({ tx_hash: h.hash, sender: this.intentsSender, deposit_id: d.id })]);
            }
          } else {
            for (const h of st.swapDetails?.destinationChainTxHashes ?? []) {
              if (typeof h.hash !== 'string' || !/^[0-9a-fA-Fx]{32,128}$/.test(h.hash)) continue;
              await c.query("insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details) values ($1, $2, 'VERIFYING_SETTLEMENT', 'VERIFYING_SETTLEMENT', 'destination_adapter', $3, $4)", [
                d.id,
                d.uid,
                h.hash,
                JSON.stringify({ destination_network: destNet, privacy_mode: d.privacy_mode ?? 'public' }),
              ]);
            }
          }
        }
        return true;
      });
      if (!applied) continue;
      const notifyDeposit = next === 'REFUNDED' || next === 'FAILED' || next === 'REVIEW_REQUIRED';
      await publishUserEvents(this.publisher, [
        { uid: d.uid, kind: 'deposit', id: d.id, status: next },
        ...(notifyDeposit ? [{ uid: d.uid, kind: 'notification' as const, id: d.id, status: next }] : []),
      ]);
      moved++;
      const destChain = (d.destination_chain ?? (d.destination_network?.startsWith('stellar') ? 'stellar' : 'near')).toLowerCase();
      if (next === 'VERIFYING_SETTLEMENT' && destChain === 'near' && d.business_id) await this.settleTreasury(d, hashes.near);
      if (next === 'VERIFYING_SETTLEMENT' && destChain === 'stellar') {
        const stellarHash = (st.swapDetails?.destinationChainTxHashes ?? []).map((x) => x.hash).find((h) => typeof h === 'string' && /^[0-9a-fA-F]{64}$/.test(h));
        if (stellarHash) {
          await this.verifyAndSettleStellar({ ...d, status: 'VERIFYING_SETTLEMENT', destination_tx_hash: stellarHash }, stellarHash);
        }
      }
    }
    return moved;
  }

  private async move(d: DepositPollRow, to: states.DepositState, details: Record<string, string>): Promise<number> {
    const applied = await withTx(this.pool, async (c) => {
      const cas = await c.query('update ops.deposits set status = $3, updated_at = now() where id = $1 and status = $2', [d.id, d.status, to]);
      if (!cas.rowCount) return false;
      await c.query("insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, details) values ($1, $2, $3, $4, 'reconciler', $5)", [d.id, d.uid, d.status, to, JSON.stringify(details)]);
      await c.query("insert into audit.log(actor, action, target, outcome, details) values ($1, 'deposit.review', $2, 'FAILED', $3)", [d.uid, d.id, JSON.stringify(details)]);
      const email = depositEmail(d, to);
      if (email) await enqueueEmail(c, email);
      if (to === 'REVIEW_REQUIRED') {
        await c.query("select ops.record_notification($1, 'DEPOSIT_REVIEW', $2, 'Deposit under review', 'Our team is reviewing your deposit.', '/activity', 'deposit', 'personal')", [d.uid, d.id]);
      } else if (to === 'FAILED') {
        await c.query("select ops.record_notification($1, 'DEPOSIT_FAILED', $2, 'Deposit failed', 'Your deposit could not be completed.', '/activity', 'deposit', 'personal')", [d.uid, d.id]);
      }
      return true;
    });
    if (!applied) return 0;
    const notifyMove = to === 'REVIEW_REQUIRED' || to === 'FAILED';
    await publishUserEvents(this.publisher, [
      { uid: d.uid, kind: 'deposit', id: d.id, status: to },
      ...(notifyMove ? [{ uid: d.uid, kind: 'notification' as const, id: d.id, status: to }] : []),
    ]);
    return 1;
  }
}

const SETTLED_BLOCKS = 900n;
const CHECKED_WITHIN_MS = 180_000;
const LATE_RECORD_MINUTES = 30;

export class Reconciler {
  constructor(
    private readonly pool: Pool,
    private readonly rpc: NearRpc,
    private readonly tokens: TokenSpec[],
    private readonly log: Logger,
    private readonly checkedAt: ((accountId: string) => Promise<number | null>) | null = null,
    private readonly rescan: ((accountId: string) => Promise<number>) | null = null,
  ) {}

  async reconcile(limit = 50): Promise<{ checked: number; mismatched: string[]; recovered: string[]; late: string[]; height: bigint }> {
    const final = (await this.rpc.finalBlock()).height;
    const cursor = (await this.pool.query<{ block_height: string }>("select block_height::text from chain.cursor where stream = 'blocks'")).rows[0];
    const settled = !cursor && this.checkedAt && final > SETTLED_BLOCKS ? final - SETTLED_BLOCKS : final;
    const height = cursor && BigInt(cursor.block_height) < final ? BigInt(cursor.block_height) : settled;
    const accounts = (
      await this.pool.query<{ account_id: string; status: string; waiting: boolean }>(
        `select a.account_id, a.status, coalesce(s.mismatched_since < now() - make_interval(mins => $2), false) as waiting
           from chain.accounts a
           left join ops.reconciliation_state s on s.account_id = a.account_id
          where a.status = 'active' or (a.status = 'frozen' and s.frozen_at is not null)
          order by case when s.frozen_at is null then s.tried_at else s.tried_at - interval '1 hour' end nulls first, a.account_id
          limit $1`,
        [limit, LATE_RECORD_MINUTES],
      )
    ).rows;
    const mismatched: string[] = [];
    const recovered: string[] = [];
    const late: string[] = [];
    for (const { account_id, status, waiting } of accounts) {
      await this.pool.query('insert into ops.reconciliation_state(account_id) values ($1) on conflict (account_id) do update set tried_at = now()', [account_id]);
      if (!cursor && this.checkedAt && Date.now() - ((await this.checkedAt(account_id)) ?? 0) > CHECKED_WITHIN_MS) continue;
      const wrong = await this.compare(account_id, height);
      if (wrong.length === 0) {
        if (await this.recover(account_id)) recovered.push(account_id);
        continue;
      }
      if (status === 'frozen') {
        await this.rescan?.(account_id);
        continue;
      }
      if (!waiting && this.rescan && (await this.rescan(account_id)) > 0) {
        await this.pool.query('update ops.reconciliation_state set mismatched_since = coalesce(mismatched_since, now()) where account_id = $1', [account_id]);
        late.push(account_id);
        continue;
      }
      mismatched.push(account_id);
      await this.freeze(account_id, wrong);
    }
    return { checked: accounts.length, mismatched, recovered, late, height };
  }

  private async compare(accountId: string, height: bigint): Promise<Array<{ token: string; ledger: string; chain: string }>> {
    const wrong: Array<{ token: string; ledger: string; chain: string }> = [];
    for (const currency of new Set(this.tokens.map((t) => t.currency))) {
      const group = this.tokens.filter((t) => t.currency === currency);
      const ledger = await this.pool.query<{ posted: string }>(
        `select coalesce(sum(e.amount), 0)::text as posted
           from ledger.entries e
           join ledger.journals j on j.id = e.journal_id
           join ledger.accounts a on a.id = e.account_id
           left join chain.events ev on ev.receipt_id = j.source->>'receipt_id' and ev.log_index = (j.source->>'log_index')::integer
          where a.domain = 'REAL' and a.kind = 'WALLET' and a.ref = $1 and a.currency = $2
            and (ev.block_height is null or ev.block_height <= $3)`,
        [`wallet:${accountId}`, currency, height.toString()],
      );
      const posted = BigInt(ledger.rows[0]?.posted ?? '0');
      let chain = 0n;
      for (const t of group) chain += BigInt(await this.rpc.view<string>(t.token, 'ft_balance_of', { account_id: accountId }, height));
      const token = group.map((t) => t.token).join(',');
      await this.pool.query('insert into ops.reconciliation_runs(account_id, token, ledger_posted, chain_balance, matched) values ($1, $2, $3, $4, $5)', [
        accountId,
        token,
        posted.toString(),
        chain.toString(),
        posted === chain,
      ]);
      if (posted !== chain) wrong.push({ token, ledger: posted.toString(), chain: chain.toString() });
    }
    return wrong;
  }

  private async recover(accountId: string): Promise<boolean> {
    return withTx(this.pool, async (c) => {
      const state = (await c.query<{ frozen: boolean }>('select frozen_at is not null as frozen from ops.reconciliation_state where account_id = $1 for update', [accountId])).rows[0];
      const healed = state?.frozen ? await c.query("update chain.accounts set status = 'active' where account_id = $1 and status = 'frozen'", [accountId]) : null;
      await c.query('update ops.reconciliation_state set mismatched_since = null, frozen_at = null where account_id = $1 and (mismatched_since is not null or frozen_at is not null)', [accountId]);
      if (!healed?.rowCount) return false;
      await c.query("insert into audit.log(actor, action, target, outcome, details) values ('reconciler', 'ledger.matched', $1, 'ALLOWED', '{}')", [accountId]);
      this.log.warn({ account_id: accountId }, 'ledger matches chain again; outgoing operations resumed for this account');
      return true;
    });
  }

  private async freeze(accountId: string, wrong: Array<{ token: string; ledger: string; chain: string }>): Promise<void> {
    await withTx(this.pool, async (c) => {
      const frozen = await c.query("update chain.accounts set status = 'frozen' where account_id = $1 and status = 'active'", [accountId]);
      if (!frozen.rowCount) return;
      await c.query('update ops.reconciliation_state set mismatched_since = coalesce(mismatched_since, now()), frozen_at = now() where account_id = $1', [accountId]);
      for (const w of wrong) {
        await c.query("insert into audit.log(actor, action, target, outcome, details) values ('reconciler', 'ledger.mismatch', $1, 'FAILED', $2)", [accountId, JSON.stringify(w)]);
      }
      this.log.error({ account_id: accountId }, 'ledger does not match chain; outgoing operations paused for this account');
    });
  }

  async reapHolds(limit = 100): Promise<number> {
    const rows = (await this.pool.query<{ op_ref: string }>('select op_ref from ledger.expired_holds($1)', [limit])).rows;
    for (const { op_ref } of rows) await this.pool.query("select ledger.close_hold($1, 'RELEASED')", [op_ref]);
    return rows.length;
  }
}
