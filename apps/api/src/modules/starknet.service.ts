import { Inject, Injectable, Optional } from '@nestjs/common';
import type { Pool } from 'pg';
import {
  CIRCLE_SEPOLIA_USDC,
  PgStarknetStore,
  RpcStarknetClient,
  STARKNET_SEPOLIA_CHAIN_ID,
  StarknetAccountService,
  StarknetComplianceService,
  StarknetPaymentOrchestrator,
  StarknetReconciler,
  StarknetDepositTracking,
  verifyOnChainAssetAndLedger,
  type StarknetDeploymentConfig,
} from '@obiba/starknet-service';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { PG_POOL } from '../infra/tokens';

@Injectable()
export class StarknetBackendService {
  readonly enabled: boolean;
  readonly config: StarknetDeploymentConfig | null;
  readonly store: PgStarknetStore | null;
  readonly chain: RpcStarknetClient | null;
  readonly accounts: StarknetAccountService | null;
  readonly orchestrator: StarknetPaymentOrchestrator | null;
  readonly deposits: StarknetDepositTracking | null;
  readonly reconciler: StarknetReconciler | null;
  readonly compliance: StarknetComplianceService | null;

  constructor(
    @Inject(PG_POOL) pool: Pool,
    @Inject(APP_CONFIG) @Optional() appConfig?: AppConfig,
  ) {
    if (
      appConfig?.STARKNET_RPC_URL &&
      appConfig.STARKNET_GATEWAY_CONTRACT &&
      appConfig.STARKNET_LEDGER_CONTRACT &&
      appConfig.STARKNET_VAULT_CONTRACT &&
      appConfig.STARKNET_COMPLIANCE_REGISTRY_CONTRACT
    ) {
      const assetAddress = appConfig.STARKNET_USDC_CONTRACT ?? CIRCLE_SEPOLIA_USDC.address;
      const decimals = appConfig.STARKNET_ASSET_DECIMALS ?? CIRCLE_SEPOLIA_USDC.decimals;
      const rate = appConfig.STARKNET_TONGO_RATE ?? CIRCLE_SEPOLIA_USDC.tongoRate;
      const cfg: StarknetDeploymentConfig = {
        chainId: appConfig.STARKNET_CHAIN_ID ?? STARKNET_SEPOLIA_CHAIN_ID,
        rpcUrl: appConfig.STARKNET_RPC_URL,
        asset: {
          ...CIRCLE_SEPOLIA_USDC,
          address: assetAddress,
          decimals,
          tongoRate: rate,
          minDepositUnits: rate,
        },
        gatewayAddress: appConfig.STARKNET_GATEWAY_CONTRACT,
        ledgerAddress: appConfig.STARKNET_LEDGER_CONTRACT,
        vaultAddress: appConfig.STARKNET_VAULT_CONTRACT,
        shieldedPoolAddress: appConfig.STARKNET_PRIVACY_POOL_CONTRACT,
        complianceRegistryAddress: appConfig.STARKNET_COMPLIANCE_REGISTRY_CONTRACT,
        personalAccountClassHash: appConfig.STARKNET_PERSONAL_CLASS_HASH ?? '0x0',
        businessAccountClassHash: appConfig.STARKNET_BUSINESS_CLASS_HASH ?? '0x0',
        requireLockedLedger: appConfig.STARKNET_REQUIRE_LOCKED_LEDGER ?? true,
      };
      const store = new PgStarknetStore(pool);
      const chain = new RpcStarknetClient(cfg.rpcUrl);
      const accounts = new StarknetAccountService(store, chain, cfg);
      this.enabled = true;
      this.config = cfg;
      this.store = store;
      this.chain = chain;
      this.accounts = accounts;
      this.orchestrator = new StarknetPaymentOrchestrator(store, cfg);
      this.deposits = new StarknetDepositTracking(pool, store, chain, cfg);
      this.reconciler = new StarknetReconciler(store, chain, accounts, cfg);
      this.compliance = new StarknetComplianceService(store, chain, cfg);
    } else {
      this.enabled = false;
      this.config = null;
      this.store = null;
      this.chain = null;
      this.accounts = null;
      this.orchestrator = null;
      this.deposits = null;
      this.reconciler = null;
      this.compliance = null;
    }
  }

  requireEnabled(): {
    config: StarknetDeploymentConfig;
    store: PgStarknetStore;
    chain: RpcStarknetClient;
    accounts: StarknetAccountService;
    orchestrator: StarknetPaymentOrchestrator;
    deposits: StarknetDepositTracking;
    reconciler: StarknetReconciler;
    compliance: StarknetComplianceService;
  } {
    if (
      !this.enabled ||
      !this.config ||
      !this.store ||
      !this.chain ||
      !this.accounts ||
      !this.orchestrator ||
      !this.deposits ||
      !this.reconciler ||
      !this.compliance
    ) {
      throw appError('SERVICE_PAUSED');
    }
    return {
      config: this.config,
      store: this.store,
      chain: this.chain,
      accounts: this.accounts,
      orchestrator: this.orchestrator,
      deposits: this.deposits,
      reconciler: this.reconciler,
      compliance: this.compliance,
    };
  }

  async healthCheck() {
    const s = this.requireEnabled();
    return verifyOnChainAssetAndLedger(s.chain, s.config);
  }
}
