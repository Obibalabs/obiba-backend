import type { Logger } from 'pino';
import type { Pool } from 'pg';
import {
  CIRCLE_SEPOLIA_USDC,
  PgStarknetStore,
  RpcStarknetClient,
  STARKNET_SEPOLIA_CHAIN_ID,
  StarknetAccountProvisioning,
  StarknetAccountService,
  StarknetDepositTracking,
  StarknetPasskeyRotations,
  StarknetPaymentOrchestrator,
  StarknetReconciler,
  StarknetSavingsReturns,
  type SettledSavingsAdd,
  StarknetRelayerService,
  type RelayerSubmitter,
  type DetectedDeposit,
  type SettledDeposit,
  type StarknetDeploymentConfig,
} from '@obiba/starknet-service';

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
}

export interface SettledDraw {
  drawId: string;
  uid: string;
  state: string;
  creditUnits: string;
  businessId: string | null;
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
    onDepositDetected?: (detected: DetectedDeposit) => Promise<void>,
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
          cfg.provisioning.classHash, cfg.provisioning.appOrigin, undefined, cfg.provisioning.admission)
      : null;
    this.relayer = new StarknetRelayerService(this.store, this.chain, deployment, cfg.workerId);
    this.deposits = new StarknetDepositTracking(pool, this.store, this.chain, deployment, cfg.depositScanFromBlock, undefined, onDepositSettled, onDepositDetected);
    this.returns = new StarknetSavingsReturns(pool, new StarknetPaymentOrchestrator(this.store, deployment), onSavingsSettled, onSavingsQueued);
    this.rotations = submitter ? new StarknetPasskeyRotations(pool, this.chain) : null;
    this.reconciler = new StarknetReconciler(this.store, this.chain, this.accounts, deployment);
  }

  beforeDrawsSettle: (() => Promise<unknown>) | null = null;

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
    if (rotations && (rotations.moved || rotations.failed || rotations.retrying)) this.log.info(rotations, 'savings passkey moves');
    const relayerRes = await this.relayer.processBatch(20);
    const confirmRes = await this.reconciler.reconcileSubmittedOperations(30);
    if (confirmRes.confirmed > 0) await this.beforeDrawsSettle?.();
    const draws = await this.settleDraws();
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
    if (relayerRes.submitted > 0 || confirmRes.confirmed > 0 || confirmRes.anomalies > 0 || draws.length > 0) {
      this.log.info(
        {
          submitted: relayerRes.submitted,
          confirmed: confirmRes.confirmed,
          reverted: confirmRes.reverted,
          anomalies: confirmRes.anomalies,
          draws: draws.length,
        },
        'starknet worker cycle',
      );
    }
  }
}
