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
  StarknetReconciler,
  StarknetRelayerService,
  type RelayerSubmitter,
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

export class StarknetWorkerLoop {
  readonly store: PgStarknetStore;
  readonly chain: RpcStarknetClient;
  readonly accounts: StarknetAccountService;
  readonly relayer: StarknetRelayerService;
  readonly deposits: StarknetDepositTracking;
  readonly provisioning: StarknetAccountProvisioning | null;
  readonly reconciler: StarknetReconciler;
  private tickCount = 0;

  constructor(
    pool: Pool,
    cfg: StarknetLoopConfig,
    private readonly log: Logger,
    submitter?: RelayerSubmitter,
    provisioningSubmitter?: RelayerSubmitter,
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
    this.deposits = new StarknetDepositTracking(pool, this.store, this.chain, deployment, cfg.depositScanFromBlock);
    this.reconciler = new StarknetReconciler(this.store, this.chain, this.accounts, deployment);
  }

  async run(): Promise<void> {
    this.tickCount += 1;
    const relayerRes = await this.relayer.processBatch(20);
    const confirmRes = await this.reconciler.reconcileSubmittedOperations(30);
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
    if (relayerRes.submitted > 0 || confirmRes.confirmed > 0 || confirmRes.anomalies > 0) {
      this.log.info(
        {
          submitted: relayerRes.submitted,
          confirmed: confirmRes.confirmed,
          reverted: confirmRes.reverted,
          anomalies: confirmRes.anomalies,
        },
        'starknet worker cycle',
      );
    }
  }
}
