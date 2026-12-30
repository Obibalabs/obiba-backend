import type { Logger } from 'pino';
import type { Pool } from 'pg';
import {
  businessDepositScanner,
  CIRCLE_SEPOLIA_USDC,
  EVENT_KEYS,
  hexEquals,
  normalizeHex,
  PgStarknetStore,
  RpcStarknetClient,
  STARKNET_SEPOLIA_CHAIN_ID,
  StarknetAccountProvisioning,
  StarknetAccountService,
  StarknetDepositTracking,
  StarknetPasskeyRotations,
  StarknetRecoveryMoves,
  type CouncilParties,
  StarknetPaymentOrchestrator,
  StarknetReconciler,
  StarknetSavingsReturns,
  unpackU256,
  verifyBusinessDepositSignature,
  type SettledSavingsAdd,
  StarknetRelayerService,
  type RelayerSubmitter,
  type DetectedDeposit,
  type SettledDeposit,
  type StarknetDeploymentConfig,
  type StarknetEmittedEvent,
} from '@obiba/starknet-service';

const EXACT_OVERLAP_BLOCKS = 5;
const EXACT_SCAN_BLOCKS = 240;

export interface StarknetLoopConfig {
  rpcUrl: string;
  chainId?: string;
  assetAddress?: string;
  assetDecimals?: number;
  tongoRate?: bigint;
  gatewayAddress: string;
  ledgerAddress: string;
  vaultAddress: string;
  shieldedPoolAddress?: string;
  complianceRegistryAddress: string;
  requireLockedLedger?: boolean;
  workerId: string;
  depositScanFromBlock?: number;
  provisioning?: { classHash: string; appOrigin: string; admission?: { address: string; sponsor: string } };
  recovery?: CouncilParties;
}

export interface SettledDraw {
  drawId: string;
  uid: string;
  state: string;
  creditUnits: string;
  businessId: string | null;
}

interface BusinessDirectDeposit {
  id: string;
  uid: string;
  business_id: string;
  source_address: string | null;
  destination_address: string;
  destination_tx_hash: string | null;
  sender_claim_signature: string[] | null;
  expected_units: string;
  expires_at: string | null;
  overdue: boolean;
}

export class StarknetWorkerLoop {
  readonly store: PgStarknetStore;
  readonly chain: RpcStarknetClient;
  readonly accounts: StarknetAccountService;
  readonly relayer: StarknetRelayerService;
  readonly deposits: StarknetDepositTracking;
  readonly provisioning: StarknetAccountProvisioning | null;
  readonly reconciler: StarknetReconciler;
  readonly returns: StarknetSavingsReturns;
  readonly rotations: StarknetPasskeyRotations | null;
  readonly recoveries: StarknetRecoveryMoves | null;
  private readonly assetAddress: string;
  private readonly chainId: string;
  private tickCount = 0;

  constructor(
    private readonly pool: Pool,
    cfg: StarknetLoopConfig,
    private readonly log: Logger,
    submitter?: RelayerSubmitter,
    provisioningSubmitter?: RelayerSubmitter,
    onDepositSettled?: (settled: SettledDeposit) => Promise<void>,
    private readonly onDrawSettled?: (settled: SettledDraw) => Promise<void>,
    onSavingsSettled?: (settled: SettledSavingsAdd) => Promise<void>,
    onSavingsQueued?: (queued: { ownerUid: string; accountId: string }) => Promise<void>,
    private readonly onDepositDetected?: (detected: DetectedDeposit) => Promise<void>,
  ) {
    const rate = cfg.tongoRate ?? CIRCLE_SEPOLIA_USDC.tongoRate;
    const deployment: StarknetDeploymentConfig = {
      chainId: cfg.chainId ?? STARKNET_SEPOLIA_CHAIN_ID,
      rpcUrl: cfg.rpcUrl,
      asset: {
        ...CIRCLE_SEPOLIA_USDC,
        address: cfg.assetAddress ?? CIRCLE_SEPOLIA_USDC.address,
        decimals: cfg.assetDecimals ?? CIRCLE_SEPOLIA_USDC.decimals,
        tongoRate: rate,
        minDepositUnits: rate,
      },
      gatewayAddress: cfg.gatewayAddress,
      ledgerAddress: cfg.ledgerAddress,
      vaultAddress: cfg.vaultAddress,
      shieldedPoolAddress: cfg.shieldedPoolAddress,
      complianceRegistryAddress: cfg.complianceRegistryAddress,
      personalAccountClassHash: '0x0',
      businessAccountClassHash: '0x0',
      requireLockedLedger: cfg.requireLockedLedger ?? true,
    };
    this.store = new PgStarknetStore(pool);
    this.chain = new RpcStarknetClient(deployment.rpcUrl, submitter);
    this.accounts = new StarknetAccountService(this.store, this.chain, deployment);
    const provisioningSigner = cfg.provisioning?.admission ? provisioningSubmitter : submitter;
    this.provisioning = cfg.provisioning && provisioningSigner
      ? new StarknetAccountProvisioning(pool, this.store, this.accounts,
          new RpcStarknetClient(deployment.rpcUrl, provisioningSigner), deployment,
          cfg.provisioning.classHash, cfg.provisioning.appOrigin, undefined, cfg.provisioning.admission, cfg.recovery?.council)
      : null;
    this.relayer = new StarknetRelayerService(this.store, this.chain, deployment, cfg.workerId);
    this.deposits = new StarknetDepositTracking(pool, this.store, this.chain, deployment, cfg.depositScanFromBlock, undefined, onDepositSettled, onDepositDetected);
    this.returns = new StarknetSavingsReturns(pool, new StarknetPaymentOrchestrator(this.store, deployment), onSavingsSettled, onSavingsQueued);
    this.rotations = submitter ? new StarknetPasskeyRotations(pool, this.chain) : null;
    this.recoveries = submitter && cfg.recovery ? new StarknetRecoveryMoves(pool, this.chain, cfg.recovery) : null;
    this.reconciler = new StarknetReconciler(this.store, this.chain, this.accounts, deployment);
    this.assetAddress = normalizeHex(deployment.asset.address);
    this.chainId = deployment.chainId;
  }

  beforeDrawsSettle: (() => Promise<unknown>) | null = null;

  async settleBusinessDirectDeposits(limit = 20): Promise<number> {
    await this.pool.query(
      `update ops.deposits set status = 'EXPIRED', updated_at = now()
        where provider = 'starknet_direct' and business_id is not null and status = 'AWAITING_DEPOSIT' and deadline < now()`,
    );
    await this.pool.query(
      `update ops.deposits set status = case when deadline < now() then 'EXPIRED' else 'AWAITING_DEPOSIT' end, destination_tx_hash = null, updated_at = now()
        where provider = 'starknet_direct' and claim_mode = 'EXACT_AMOUNT' and status = 'DETECTED' and updated_at < now() - interval '30 minutes'`,
    );
    const rows = (
      await this.pool.query<BusinessDirectDeposit>(
        `with due as (
           select d.id from ops.deposits d
            where d.provider = 'starknet_direct' and d.claim_mode = 'SIGNED' and d.business_id is not null and d.destination_chain = 'starknet'
              and d.status in ('DETECTED', 'VERIFYING_SETTLEMENT')
              and (d.next_check_at is null or d.next_check_at <= now())
            order by d.next_check_at nulls first, d.created_at
            limit $1
            for update skip locked
         )
         update ops.deposits d set next_check_at = now() + interval '20 seconds' from due where d.id = due.id
         returning d.id, d.uid, d.business_id, d.source_address, d.destination_address, d.destination_tx_hash, d.sender_claim_signature,
                   coalesce(d.expected_amount_out, d.min_amount_out)::text as expected_units,
                   floor(extract(epoch from d.deadline))::bigint::text as expires_at,
                   d.deadline < now() - interval '1 day' as overdue`,
        [limit],
      )
    ).rows;
    if (!rows.length) return 0;
    const funder = (
      await this.pool.query<{ account: string }>('select account from ops.starknet_funder_status where id = 1')
    ).rows[0]?.account;
    if (!funder) return 0;
    const custody = normalizeHex(funder);
    let credited = 0;
    for (const row of rows) {
      try {
        if (await this.settleBusinessDirectDeposit(row, custody)) credited += 1;
      } catch (err) {
        this.log.warn({ depositId: row.id, err: (err as Error).message.slice(0, 120) }, 'starknet business deposit check failed');
      }
    }
    return credited;
  }

  async scanExactDeposits(): Promise<number> {
    const funder = (
      await this.pool.query<{ account: string }>('select account from ops.starknet_funder_status where id = 1')
    ).rows[0]?.account;
    if (!funder) return 0;
    const custody = normalizeHex(funder);
    const scanner = businessDepositScanner(this.chainId);
    try {
      const [latest, saved] = await Promise.all([
        this.chain.getBlockNumber(),
        this.pool.query<{ cursor: string | null }>('select ops.scan_cursor($1) as cursor', [scanner]),
      ]);
      const cursor = saved.rows[0]?.cursor == null ? latest : Number(saved.rows[0].cursor);
      const from = Math.max(0, Math.min(cursor, latest) - EXACT_OVERLAP_BLOCKS);
      const to = Math.min(latest, from + EXACT_SCAN_BLOCKS);
      const events = await this.chain.getEvents({
        fromBlock: from, toBlock: to === latest ? 'pre_confirmed' : to, address: this.assetAddress, keys: [[EVENT_KEYS.Transfer], [], [custody]],
      });
      let credited = 0;
      const early = events.filter((e) => e.blockNumber < 0 || e.blockNumber > to);
      await this.detectExactDeposits(early, latest);
      for (const hash of new Set(events.filter((e) => !early.includes(e)).map((e) => normalizeHex(e.transactionHash)))) {
        if (await this.creditExactDeposit(hash, custody)) credited += 1;
      }
      await this.pool.query('select ops.touch_scan_cursor($1, $2, null)', [scanner, String(to)]);
      return credited;
    } catch (err) {
      await this.pool.query("select ops.touch_scan_cursor($1, null, 'scan_failed')", [scanner]).catch(() => undefined);
      throw err;
    }
  }

  private async detectExactDeposits(events: StarknetEmittedEvent[], latest: number): Promise<void> {
    for (const event of events) {
      if (event.keys.length !== 3 || event.data.length !== 2) continue;
      const { rows } = await this.pool.query<{ deposit_id: string; uid: string; business_id: string }>(
        'select * from ops.detect_exact_starknet_deposit($1, $2, $3::numeric, $4::bigint)',
        [normalizeHex(event.transactionHash), normalizeHex(event.keys[1]!), unpackU256(event.data, 0).toString(), String(latest + 1)],
      );
      const found = rows[0];
      if (found) await this.onDepositDetected?.({ depositId: found.deposit_id, ownerUid: found.uid, businessId: found.business_id });
    }
  }

  private async creditExactDeposit(hash: string, custody: string): Promise<boolean> {
    const receipt = await this.chain.getTransactionReceipt(hash);
    const accepted = receipt?.finalityStatus === 'ACCEPTED_ON_L2' || receipt?.finalityStatus === 'ACCEPTED_ON_L1';
    if (!receipt || !accepted || receipt.blockNumber === null) throw new Error('Custody transfer receipt unavailable');
    if (receipt.executionStatus !== 'SUCCEEDED') return false;
    const senders = new Set<string>();
    let units = 0n;
    for (const ev of receipt.events) {
      if (hexEquals(ev.fromAddress, this.assetAddress) && ev.keys.length === 3 && ev.data.length === 2 &&
          hexEquals(ev.keys[0]!, EVENT_KEYS.Transfer) && hexEquals(ev.keys[2]!, custody)) {
        senders.add(normalizeHex(ev.keys[1]!));
        units += unpackU256(ev.data, 0);
      }
    }
    const [sender] = senders;
    if (senders.size !== 1 || !sender || sender === '0x0' || sender === custody || units <= 0n || units >= 10n ** 39n) return false;
    const block = String(receipt.blockNumber);
    const depositId = (
      await this.pool.query<{ id: string | null }>('select ops.match_exact_starknet_deposit($1, $2, $3::numeric, $4::bigint) as id', [
        hash, sender, units.toString(), block])
    ).rows[0]?.id;
    if (!depositId) return false;
    try {
      const { rows } = await this.pool.query<{ credited: boolean }>(
        'select credited from ops.credit_verified_starknet_business_deposit($1, $2, $3::numeric, $4::bigint, $5, $6, $7)',
        [depositId, hash, units.toString(), block, custody, this.assetAddress, sender],
      );
      if (rows[0]?.credited !== true) return false;
    } catch (err) {
      const { code, message } = err as { code?: string; message: string };
      if (code !== '23505' && code !== '23514') throw err;
      await this.pool.query('select ops.review_starknet_business_deposit($1, $2, $3::numeric, $4)', [depositId, hash, units.toString(), message.slice(0, 60)]);
      this.log.warn({ depositId, reason: message.slice(0, 60) }, 'starknet business deposit needs review');
      return false;
    }
    const owner = (await this.pool.query<{ uid: string; business_id: string }>('select uid, business_id from ops.deposits where id = $1', [depositId])).rows[0]!;
    await this.onDrawSettled?.({ drawId: depositId, uid: owner.uid, state: 'CONFIRMED', creditUnits: units.toString(), businessId: owner.business_id });
    return true;
  }

  private async settleBusinessDirectDeposit(row: BusinessDirectDeposit, custody: string): Promise<boolean> {
    const review = async (reason: string, units: bigint | null = null) => {
      await this.pool.query('select ops.review_starknet_business_deposit($1, $2, $3::numeric, $4)', [
        row.id, row.destination_tx_hash, units?.toString() ?? null, reason]);
      this.log.warn({ depositId: row.id, reason }, 'starknet business deposit needs review');
      return false;
    };
    if (!row.source_address || !row.destination_tx_hash || !row.sender_claim_signature?.length || !row.expires_at) {
      return review('missing_sender_proof');
    }
    if (!hexEquals(row.destination_address, custody)) return review('destination_mismatch');
    const sender = normalizeHex(row.source_address);
    const signed = await verifyBusinessDepositSignature(this.chain, {
      chainId: this.chainId,
      depositId: row.id,
      businessId: row.business_id,
      senderAddress: sender,
      recipientAddress: custody,
      assetAddress: this.assetAddress,
      expectedAmountUnits: row.expected_units,
      expiresAtUnix: Number(row.expires_at),
    }, row.sender_claim_signature);
    if (!signed) return review('invalid_sender_signature');

    const receipt = await this.chain.getTransactionReceipt(row.destination_tx_hash);
    if (!receipt) return row.overdue ? review('transaction_not_found') : false;
    if (receipt.executionStatus === 'REVERTED' || receipt.finalityStatus === 'REJECTED') {
      await this.pool.query('select ops.fail_starknet_business_deposit($1, $2, $3)', [row.id, row.destination_tx_hash, 'transaction_reverted']);
      return false;
    }
    const accepted = receipt.finalityStatus === 'ACCEPTED_ON_L2' || receipt.finalityStatus === 'ACCEPTED_ON_L1';
    if (!accepted || receipt.executionStatus !== 'SUCCEEDED' || receipt.blockNumber === null) return false;

    let units = 0n;
    for (const ev of receipt.events) {
      if (hexEquals(ev.fromAddress, this.assetAddress) && ev.keys.length === 3 && ev.data.length === 2 &&
          hexEquals(ev.keys[0]!, EVENT_KEYS.Transfer) && hexEquals(ev.keys[1]!, sender) && hexEquals(ev.keys[2]!, custody)) {
        units += unpackU256(ev.data, 0);
      }
    }
    if (units === 0n) return review('no_matching_transfer');
    try {
      const { rows } = await this.pool.query<{ credited: boolean }>(
        'select credited from ops.credit_verified_starknet_business_deposit($1, $2, $3::numeric, $4::bigint, $5, $6, $7)',
        [row.id, row.destination_tx_hash, units.toString(), String(receipt.blockNumber), custody, this.assetAddress, sender],
      );
      if (rows[0]?.credited !== true) return false;
    } catch (err) {
      const { code, message } = err as { code?: string; message: string };
      if (code === '23505' || code === '23514') return review(message.slice(0, 60), units);
      throw err;
    }
    await this.onDrawSettled?.({
      drawId: row.id, uid: row.uid, state: 'CONFIRMED', creditUnits: units.toString(), businessId: row.business_id,
    });
    return true;
  }

  async settleDraws(limit = 25): Promise<SettledDraw[]> {
    const res = await this.pool.query<{
      draw_id: string; uid: string; state: string; credit_units: string; business_id: string | null;
    }>('select * from ops.settle_network_draws($1)', [limit]);
    const settled = res.rows.map((row) => ({
      drawId: row.draw_id,
      uid: row.uid,
      state: row.state,
      creditUnits: row.credit_units,
      businessId: row.business_id,
    }));
    for (const draw of settled) {
      await this.onDrawSettled?.(draw);
    }
    return settled;
  }

  async run(): Promise<void> {
    this.tickCount += 1;
    const returns = await this.returns.run().catch((err: unknown) => {
      this.log.error({ err }, 'savings returns unavailable');
      return { sent: 0, returned: 0 };
    });
    if (returns.sent > 0 || returns.returned > 0) this.log.info(returns, 'savings returns');
    const rotations = await this.rotations?.run().catch((err: unknown) => {
      this.log.error({ err }, 'savings passkey moves unavailable');
      return null;
    });
    const recoveries = await this.recoveries?.run().catch((err: unknown) => {
      this.log.warn({ err: err instanceof Error ? err.message : 'unknown' }, 'savings recovery failed');
      return null;
    });
    if (recoveries && (recoveries.moved || recoveries.stopped || recoveries.retrying)) this.log.info(recoveries, 'savings recoveries');
    if (rotations && (rotations.moved || rotations.failed || rotations.retrying)) this.log.info(rotations, 'savings passkey moves');
    const relayerRes = await this.relayer.processBatch(20);
    const confirmRes = await this.reconciler.reconcileSubmittedOperations(30);
    if (confirmRes.confirmed > 0) await this.beforeDrawsSettle?.();
    const draws = await this.settleDraws();
    const bizDeposits = await this.settleBusinessDirectDeposits().catch((err: unknown) => {
      this.log.warn({ err: (err as Error).message?.slice(0, 120) }, 'starknet business deposits check failed');
      return 0;
    });
    if (this.tickCount % 5 === 1) {
      const treasury = await this.reconciler.reconcileTreasuryAndBypass();
      if (!treasury.healthy) {
        this.log.error(
          { blockNumber: treasury.blockNumber, anomalies: treasury.anomalies },
          'starknet treasury reconciliation anomaly',
        );
      }
      await this.reconciler.syncAllActiveBalances();
    }
    if (relayerRes.submitted > 0 || confirmRes.confirmed > 0 || confirmRes.anomalies > 0 || draws.length > 0 || bizDeposits > 0) {
      this.log.info(
        {
          submitted: relayerRes.submitted,
          confirmed: confirmRes.confirmed,
          reverted: confirmRes.reverted,
          anomalies: confirmRes.anomalies,
          draws: draws.length,
          bizDeposits,
        },
        'starknet worker cycle',
      );
    }
  }
}
