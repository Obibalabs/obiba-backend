import { DepositReconciler } from './deposit-reconcile';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import { DelayedError, Queue, Worker, type ConnectionOptions, UnrecoverableError, type Job } from 'bullmq';
import Redis from 'ioredis';
import pino, { type Logger } from 'pino';
import type { Pool } from 'pg';
import { createPool, useNetwork } from '@obiba/db';
import { INGEST_QUEUE, MAIL_QUEUE, MAIN_QUEUE, TOPICS, emailJob, enqueueEmail, killSwitchKey, publishUserEvents, UNCAPPED_USD, type KillSwitchName, type AccountCallJob, type NotifyEmailJob, type ProvisionJob, type RecoveryJob, type RelayJob } from '@obiba/domain';
import { FastNearTxIndex, KmsSigner, LocalSigner, NearRpc, RedisNonceSource, StorageSponsor, TX_INDEX_URLS, type ExpectedCode, type Signer } from '@obiba/near';
import { base58 } from '@scure/base';
import type { WorkerConfig } from './config';
import { DepositPoller, OutboxDispatcher, Provisioner, Reconciler, Relayer, type Budget } from './core';
import { CONSOLIDATION_NETWORKS, ConsolidationQuoter, FORWARD_DESTINATIONS, RETURN_NETWORKS, returnFeeBps, DepositRouteRegistry, EvmRpc, MAINNET_DESTINATIONS, OneClickClient, OneClickRoutingProvider, SettlementVerifiers, exchangeBudget, STELLAR_PASSPHRASES, StellarMemoDepositAdapter, TIDEPOOL_NEAR_USDC, TidepoolCatalog, originsFor, parseDestinations, walletOrigins, TESTNET_SETTLEMENT_URLS, payoutNetwork, routedPayoutNetwork, settlementVerifierFor, stellarVerifier } from '@obiba/intents';
import { EvmSourceWatcher, JsonRpcEvm, type WatchedNetwork } from './evm-watcher';
import { InvoicePaymentTracker, SandboxSettler, WithdrawalTracker } from './tracking';
import { RecoveryRunner } from './recovery';
import { RecoveryBackups } from './recovery-backups';
import { guardianCosigner, deskCosigner } from './savings-cosigners';
import { AccountCallRunner } from './calls';
import { initializeApp } from 'firebase-admin/app';
import { GmailMailer, LogMailer, MailProviderError, ResendMailer, type Mailer } from './mailer';
import { EmailNotifier } from './email/notifier';
import { FirebaseAccountLinks } from './email/links';
import { GoogleAuth } from 'google-auth-library';
import { AccountWatcher, WATCH_CHECKED_KEY } from './watcher';
import { PayPruner } from './prune';
import { Keypair, rpc as stellarRpc } from '@stellar/stellar-sdk';
import { RpcWithdrawalChain, StellarWithdrawals } from './stellar-withdrawals';
import { DepositRouteRunner } from './deposit-routes';
import {
  AccountRelayerSubmitter,
  RpcStarknetClient,
  STARKNET_SEPOLIA_CHAIN_ID,
  Strk20SepoliaPool,
  loadStarknetRelayerKey,
  starknetNetworkForChainId,
  strk20Pool,
} from '@obiba/starknet-service';
import { StarknetWorkerLoop, type SettledDraw } from './starknet-loop';
import type { DetectedDeposit, SettledDeposit, SettledSavingsAdd } from '@obiba/starknet-service';
import { Strk20WorkerLoop } from './strk20-loop';
import { DEFAULT_SEPOLIA_USDC, RpcStarknetWithdrawalChain, StarknetWithdrawalWorker } from './starknet-withdrawals';
import { PayrollIntentsQuoter } from './payroll-intents';
import { WithdrawalOrderWorker } from './withdrawal-orders';
import { RpcConsolidationSource } from './consolidation-chain';
import { WithdrawalConsolidations } from './consolidations';
import { ReturnMoves } from './return-moves';
import { PrivatePayouts } from './private-payouts';
import { googleCaller, HttpTreasurySigner, NearTreasuryChain } from './treasury-clients';
import { ConfidentialSends } from './confidential-sends';
import { FeeReconciler } from './fee-reconciler';
import { NearDeliveries } from './near-delivery';
import { TreasuryArrivals } from './treasury-arrival';
import { TreasuryRecoveries, deskTreasurySigner, guardianTreasurySigner } from './treasury-recovery';
import { AlertTexts, sasuSyncText } from './alert-texts';
import { SecurityWatch } from './security';
import { TreasuryRuns } from './treasury-runs';
import { ForwardedPayouts } from './forwarded-payouts';

const STARKNET_ASSET_DECIMALS = 6;
const STARKNET_DEPOSIT_METHOD = 'Direct transfer on Starknet';

export const REDACT = ['*.signed_delegate', '*.signedDelegate', '*.seed', '*.secret', '*.authorization', '*.privateKey', '*.private_key'];

const SOURCE_CONFIRMATIONS: Record<string, number> = { ethereum: 3, base: 10, arbitrum: 20, 'ethereum-sepolia': 3, 'base-sepolia': 10, 'arbitrum-sepolia': 20 };

export class RedisBudget implements Budget {
  constructor(private readonly redis: Redis) {}

  async take(key: string, limit: number, ttlSeconds: number): Promise<boolean> {
    const n = await this.redis.incr(`budget:${key}`);
    if (n === 1) await this.redis.expire(`budget:${key}`, ttlSeconds);
    return n <= limit;
  }
}

function signers(cfg: WorkerConfig): { factory: Signer; relayer: Signer } {
  if (cfg.SIGNER === 'kms') {
    const kms = new KeyManagementServiceClient();
    return { factory: new KmsSigner(kms as never, cfg.FACTORY_KMS_KEY!), relayer: new KmsSigner(kms as never, cfg.RELAYER_KMS_KEY!) };
  }
  const prod = cfg.NODE_ENV === 'production';
  return { factory: new LocalSigner(cfg.FACTORY_SEED_HEX!, prod), relayer: new LocalSigner(cfg.RELAYER_SEED_HEX!, prod) };
}

export function withdrawalVerifiers(cfg: WorkerConfig): SettlementVerifiers {
  const mainnet = cfg.NEAR_NETWORK === 'mainnet';
  const horizon = cfg.STELLAR_HORIZON_URL ?? (mainnet ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org');
  const urls: Record<string, string> = {
    ...(mainnet ? {} : TESTNET_SETTLEMENT_URLS),
    ...cfg.EVM_RPC_URLS,
    ...(cfg.SOLANA_RPC_URL ? { [mainnet ? 'solana' : 'solana-devnet']: cfg.SOLANA_RPC_URL } : {}),
    [mainnet ? 'stellar-mainnet' : 'stellar-testnet']: horizon,
  };
  return new SettlementVerifiers(Object.entries(urls)
    .map(([network, url]) => [payoutNetwork(network), url] as const)
    .filter(([network]) => network.startsWith('stellar') || routedPayoutNetwork(network, mainnet))
    .map(([network, url]) => settlementVerifierFor(network, url)));
}

export class WorkerRuntime {
  private readonly redis: Redis;
  private readonly pool: Pool;
  private readonly log: Logger;
  private readonly queues: Record<string, Queue>;
  private worker: Worker | null = null;
  private mailWorker: Worker | null = null;
  private mailConnection: Redis | null = null;
  private timer: NodeJS.Timeout | null = null;
  readonly provisioner: Provisioner;
  readonly relayer: Relayer;
  readonly dispatcher: OutboxDispatcher;
  readonly deposits: DepositPoller;
  readonly reconciler: Reconciler;
  readonly depositReconciler: DepositReconciler;
  readonly sourceWatcher: EvmSourceWatcher;
  readonly withdrawals: WithdrawalTracker;
  readonly feeChecks: FeeReconciler;
  readonly invoicePayments: InvoicePaymentTracker;
  readonly recoveries: RecoveryRunner;
  readonly recoveryBackups: RecoveryBackups | null;
  readonly calls: AccountCallRunner;
  readonly sandbox: SandboxSettler;
  readonly mailer: Mailer;
  readonly notifier: EmailNotifier;
  readonly watcher: AccountWatcher | null;
  private watchTimer: NodeJS.Timeout | null = null;
  private trackTimer: NodeJS.Timeout | null = null;
  private withdrawalTrackTimer: NodeJS.Timeout | null = null;
  private backupTimer: NodeJS.Timeout | null = null;
  private feeTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private callSweepTimer: NodeJS.Timeout | null = null;
  private sourceWatchTimer: NodeJS.Timeout | null = null;
  private depositTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private stellarWithdrawTimer: NodeJS.Timeout | null = null;
  private readonly stellarWithdrawals: StellarWithdrawals | null;
  private depositRouteTimer: NodeJS.Timeout | null = null;
  private readonly depositRoutes: DepositRouteRunner | null;
  private starknetDepositTimer: NodeJS.Timeout | null = null;
  private starknetDepositRecoveryTimer: NodeJS.Timeout | null = null;
  private starknetDepositScanTimer: NodeJS.Timeout | null = null;
  private starknetBusinessScanTimer: NodeJS.Timeout | null = null;
  private starknetProvisioningTimer: NodeJS.Timeout | null = null;
  private starknetTimer: NodeJS.Timeout | null = null;
  private readonly starknetSubmitter: AccountRelayerSubmitter | null;
  private readonly starknetLoop: StarknetWorkerLoop | null;
  private strk20Timer: NodeJS.Timeout | null = null;
  private readonly strk20Loop: Strk20WorkerLoop | null;
  private readonly starknetWithdrawals: StarknetWithdrawalWorker | null;
  private readonly payrollIntentsQuoter: PayrollIntentsQuoter | null;
  private readonly settlementVerifiers: SettlementVerifiers;
  private readonly withdrawalOrders: WithdrawalOrderWorker;
  private withdrawalOrderTimer: NodeJS.Timeout | null = null;
  private readonly consolidations: WithdrawalConsolidations | null;
  private returnMoves: ReturnMoves | null = null;
  private readonly privatePayouts: PrivatePayouts | null;
  private privatePayoutTimer: NodeJS.Timeout | null = null;
  private privatePayoutBusy = false;
  private readonly treasuryRuns: TreasuryRuns | null;
  private treasuryRunTimer: NodeJS.Timeout | null = null;
  private treasuryRunBusy = false;
  private readonly treasuryRecoveries: TreasuryRecoveries | null;
  private readonly security: SecurityWatch | null;
  private readonly alertTexts: AlertTexts;
  private securityTimer: NodeJS.Timeout | null = null;
  private securityActTimer: NodeJS.Timeout | null = null;
  private securityActBusy = false;
  private readonly confidentialSends: ConfidentialSends;
  private confidentialSendTimer: NodeJS.Timeout | null = null;
  private confidentialSendBusy = false;
  private forwardedPayouts: ForwardedPayouts | null = null;
  private consolidationTimer: NodeJS.Timeout | null = null;
  private starknetPayoutTimer: NodeJS.Timeout | null = null;
  private readonly pruner: PayPruner;

  constructor(private readonly cfg: WorkerConfig) {
    this.log = pino({ level: cfg.LOG_LEVEL, redact: { paths: REDACT, censor: '[redacted]' } });
    this.redis = new Redis(cfg.REDIS_URL, { maxRetriesPerRequest: null });
    this.redis.on('error', () => this.log.warn('redis connection error'));
    this.pool = createPool({ connectionString: cfg.DATABASE_URL }, () => this.log.warn('idle database connection dropped'));
    const connection = this.redis as unknown as ConnectionOptions;
    this.queues = { [MAIN_QUEUE]: new Queue(MAIN_QUEUE, { connection }), [INGEST_QUEUE]: new Queue(INGEST_QUEUE, { connection }), [MAIL_QUEUE]: new Queue(MAIL_QUEUE, { connection }) };
    const rpc = new NearRpc(cfg.NEAR_RPC_URLS);
    const nonces = new RedisNonceSource(this.redis as never);
    const budget = new RedisBudget(this.redis);
    const { factory, relayer } = signers(cfg);
    const code = cfg.ACCOUNT_CODE_HASH ? { codeHash: base58.decode(cfg.ACCOUNT_CODE_HASH) } : { wasm: readFileSync(cfg.ACCOUNT_WASM_PATH!) };
    const expectedCode: ExpectedCode =
      'codeHash' in code ? { globalCodeHash: cfg.ACCOUNT_CODE_HASH! } : { codeHash: base58.encode(createHash('sha256').update(code.wasm).digest()) };
    const sponsor = new StorageSponsor(rpc, relayer, nonces, cfg.RELAYER_ACCOUNT);
    this.pruner = new PayPruner(rpc, relayer, nonces, cfg.RELAYER_ACCOUNT, cfg.PAY_CONTRACT, this.redis, this.log);
    this.settlementVerifiers = withdrawalVerifiers(cfg);
    this.stellarWithdrawals =
      cfg.STELLAR_WITHDRAW_RPC_URL && cfg.STELLAR_WITHDRAW_NETWORK && cfg.STELLAR_WITHDRAW_ASSET && cfg.STELLAR_WITHDRAW_SIGNER_SECRET && cfg.STELLAR_WITHDRAW_SOURCE_SECRET
        ? new StellarWithdrawals(
            this.pool,
            new RpcWithdrawalChain(
              new stellarRpc.Server(cfg.STELLAR_WITHDRAW_RPC_URL, { allowHttp: cfg.STELLAR_WITHDRAW_RPC_URL.startsWith('http://') }),
              cfg.STELLAR_WITHDRAW_NETWORK,
              { code: 'USDC', issuer: cfg.STELLAR_WITHDRAW_ASSET.slice(5) },
              Keypair.fromSecret(cfg.STELLAR_WITHDRAW_SIGNER_SECRET),
              Keypair.fromSecret(cfg.STELLAR_WITHDRAW_SOURCE_SECRET),
              cfg.STELLAR_WITHDRAW_ROUTE_ASSET ? { code: 'USDC', issuer: cfg.STELLAR_WITHDRAW_ROUTE_ASSET.slice(5) } : null,
              cfg.STELLAR_WITHDRAW_NETWORK === 'testnet' && cfg.STELLAR_WITHDRAW_ASSET.slice(5) !== CONSOLIDATION_NETWORKS.testnet.issuer
                ? {
                    issuer: CONSOLIDATION_NETWORKS.testnet.issuer,
                    budget: (units) => exchangeBudget(CONSOLIDATION_NETWORKS.testnet, cfg.STELLAR_HORIZON_URL ?? 'https://horizon-testnet.stellar.org', units),
                  }
                : null,
            ),
            this.log,
            {
              network: cfg.STELLAR_WITHDRAW_NETWORK === 'mainnet' ? 'stellar-mainnet' : 'stellar-testnet',
              asset: cfg.STELLAR_WITHDRAW_ASSET,
              ttlSeconds: 120,
              retentionSeconds: 3_600,
              graceSeconds: 30,
              paused: async () => {
                try {
                  return (await this.redis.exists(killSwitchKey('stellar_withdrawals'), killSwitchKey('withdrawals'))) > 0;
                } catch {
                  return true;
                }
              },
              publisher: this.redis,
              routeAsset: cfg.STELLAR_WITHDRAW_ROUTE_ASSET ?? null,
              intents: cfg.STELLAR_WITHDRAW_ROUTE_ASSET ? new OneClickClient(cfg.ONECLICK_BASE_URL, cfg.ONECLICK_API_KEY) : null,
              verifiers: this.settlementVerifiers,
            },
          )
        : null;
    const routes = new DepositRouteRegistry();
    if (cfg.STELLAR_DEPOSIT_ROUTES !== 'off') {
      const network = cfg.STELLAR_DEPOSIT_ROUTES === 'mainnet' ? 'stellar' : 'stellar-testnet';
      routes.register(
        new StellarMemoDepositAdapter({
          horizonUrl: cfg.STELLAR_HORIZON_URL!,
          network,
          passphrase: STELLAR_PASSPHRASES[network],
          destination: cfg.STELLAR_SETTLEMENT_CUSTODY_ADDRESS!,
          usdcIssuer: cfg.STELLAR_USDC_ISSUER!,
        }),
      );
    }
    this.depositRoutes =
      routes.list().length > 0
        ? new DepositRouteRunner(this.pool, routes, this.log, {
            publisher: this.redis,
            paused: async () => {
              try {
                return (await this.redis.exists(killSwitchKey('deposits'))) > 0;
              } catch {
                return true;
              }
            },
          })
        : null;
    this.provisioner = new Provisioner(
      this.pool,
      rpc,
      factory,
      relayer,
      nonces,
      budget,
      {
        factoryAccount: cfg.FACTORY_ACCOUNT,
        relayerAccount: cfg.RELAYER_ACCOUNT,
        payContract: cfg.PAY_CONTRACT,
        networkId: cfg.NEAR_NETWORK,
        tokens: cfg.TOKENS,
        guardianPublicKey: cfg.GUARDIAN_PUBLIC_KEY,
        dailyLimitUsd: UNCAPPED_USD,
        maxOpAmountUsd: UNCAPPED_USD,
        fundingYocto: cfg.ACCOUNT_FUNDING_YOCTO,
        deviceAllowanceYocto: cfg.DEVICE_ALLOWANCE_YOCTO,
        storageDepositYocto: cfg.STORAGE_DEPOSIT_YOCTO,
        code,
        expectedCode,
        dailyProvisionCap: cfg.DAILY_PROVISION_CAP,
        passkeyAccounts:
          cfg.PASSKEY_ACCOUNTS === 'on'
            ? {
                rpId: cfg.PASSKEY_RP_ID!,
                deskPublicKeys: cfg.RECOVERY_DESKS!.map((v) => v.publicKey),
                governanceContract: cfg.GOVERNANCE_CONTRACT!,
                intentsContract: cfg.INTENTS_TX_SENDER,
                dailyLimitUsd: BigInt(cfg.ACCOUNT_DAILY_LIMIT_USD) * 1_000_000n,
              }
            : null,
      },
      this.log,
    );
    this.relayer = new Relayer(
      this.pool,
      rpc,
      relayer,
      nonces,
      budget,
      {
        relayerAccount: cfg.RELAYER_ACCOUNT,
        accountSuffix: `.${cfg.FACTORY_ACCOUNT}`,
        maxGas: BigInt(cfg.MAX_RELAY_GAS_TGAS) * 1_000_000_000_000n,
        maxRelaysPerUserPerDay: cfg.MAX_RELAYS_PER_USER_PER_DAY,
      },
      this.log,
      sponsor,
    );
    this.dispatcher = new OutboxDispatcher(this.pool, this.queues, this.log);
    this.reconciler = new Reconciler(this.pool, rpc, cfg.TOKENS, this.log, cfg.ACCOUNT_WATCH === 'on' && cfg.NEAR_NETWORK === 'mainnet' ? async (id) => Number(await this.redis.hget(WATCH_CHECKED_KEY, id)) || null : null, async (id) => (this.watcher ? this.watcher.rescan(id) : 0));
    this.depositReconciler = new DepositReconciler(this.pool, this.log);
    const byChain = new Map(walletOrigins(originsFor(cfg.DEPOSIT_NETWORKS)).map((o) => [o.chainId!, o]));
    const watched: WatchedNetwork[] = [...byChain.values()].map((o) => ({
      chainId: o.chainId!,
      token: o.token!,
      rpcs: [cfg.EVM_RPC_URLS[o.network]!, cfg.EVM_VERIFY_RPC_URLS[o.network]].filter((u): u is string => typeof u === 'string').map((u) => new JsonRpcEvm(u)),
      confirmations: SOURCE_CONFIRMATIONS[o.network] ?? 12,
      maxRange: 1_000,
      lookback: 2_000,
    }));
    this.sourceWatcher = new EvmSourceWatcher(this.pool, watched, this.log);
    const oneclick = new OneClickClient(cfg.ONECLICK_BASE_URL, cfg.ONECLICK_API_KEY);
    const stellarHorizonUrl = cfg.STELLAR_HORIZON_URL ?? (cfg.NEAR_NETWORK === 'mainnet' ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org');
    const treasury = cfg.TREASURY_CONTRACT && cfg.TREASURY_TOKEN ? new TreasuryArrivals(rpc, cfg.INTENTS_TX_SENDER, cfg.TREASURY_CONTRACT, cfg.TREASURY_TOKEN) : null;
    this.deposits = new DepositPoller(this.pool, oneclick, cfg.INTENTS_TX_SENDER, this.log, this.redis, { horizonUrl: stellarHorizonUrl }, treasury);
    const destinations = cfg.WITHDRAW_DESTINATIONS ? parseDestinations(cfg.WITHDRAW_DESTINATIONS) : cfg.NEAR_NETWORK === 'mainnet' ? MAINNET_DESTINATIONS : [];
    const evm = new Map(Object.entries(cfg.EVM_RPC_URLS).map(([network, url]) => [network, new EvmRpc(url)]));
    const usdcContract = cfg.TOKENS.find((t) => t.currency === 'USDC')?.token ?? TIDEPOOL_NEAR_USDC;
    const catalog =
      cfg.DEPOSIT_NETWORKS === 'tidepool' && !cfg.WITHDRAW_DESTINATIONS
        ? new TidepoolCatalog(oneclick, {
            destinationAssetId: `nep141:${usdcContract}`,
            isTestnet: cfg.NEAR_NETWORK !== 'mainnet',
            fallbackOrigins: [],
            fallbackDestinations: destinations,
          })
        : null;
    this.withdrawals = new WithdrawalTracker(this.pool, oneclick, destinations, evm, this.log, this.redis, { catalog, stellarHorizonUrl, treasury, near: { deliveries: new NearDeliveries(rpc, cfg.INTENTS_TX_SENDER), token: usdcContract } });
    this.feeChecks = new FeeReconciler(this.pool, { view: (contract, method, args) => rpc.view<unknown>(contract, method, args) }, { intents: cfg.INTENTS_TX_SENDER, payContract: cfg.PAY_CONTRACT }, this.log);
    this.invoicePayments = new InvoicePaymentTracker(this.pool, oneclick, cfg.INTENTS_TX_SENDER, this.log, this.redis);
    this.recoveryBackups = cfg.RECOVERY_DESKS ? new RecoveryBackups(this.pool, cfg.RECOVERY_DESKS) : null;
    this.recoveries = new RecoveryRunner(
      this.pool,
      rpc,
      relayer,
      nonces,
      budget,
      { relayerAccount: cfg.RELAYER_ACCOUNT, accountSuffix: `.${cfg.FACTORY_ACCOUNT}`, maxGas: BigInt(cfg.MAX_RELAY_GAS_TGAS) * 1_000_000_000_000n },
      this.log,
      this.redis,
      sponsor,
    );
    this.mailer =
      cfg.MAIL_MODE === 'resend'
        ? new ResendMailer(cfg.RESEND_API_KEY!, cfg.MAIL_FROM, cfg.MAIL_REPLY_TO)
        : cfg.MAIL_MODE === 'gmail'
        ? new GmailMailer(cfg.MAIL_SENDER!, cfg.MAIL_SERVICE_ACCOUNT!, {
            getAccessToken: async () => {
              const t = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] }).getAccessToken();
              if (!t) throw new Error('no application default credentials');
              return t;
            },
          })
        : new LogMailer(this.log, cfg.MAIL_LOG_BODY === 'on' && cfg.NODE_ENV !== 'production');
    this.notifier = new EmailNotifier(
      this.pool,
      this.mailer,
      { appOrigin: cfg.APP_ORIGIN, assetOrigin: cfg.MAIL_ASSET_ORIGIN ?? cfg.APP_ORIGIN, supportEmail: cfg.MAIL_REPLY_TO },
      cfg.IDP_PROJECT_ID ? new FirebaseAccountLinks(initializeApp({ projectId: cfg.IDP_PROJECT_ID }, `obiba-worker-${process.pid}`), cfg.APP_ORIGIN) : null,
      this.log,
      () => Date.now(),
      this.redis,
    );
    this.sandbox = new SandboxSettler(this.pool, cfg.SANDBOX_SETTLE_SECONDS, this.log, this.redis);
    this.calls = new AccountCallRunner(
      this.pool,
      rpc,
      relayer,
      nonces,
      budget,
      {
        relayerAccount: cfg.RELAYER_ACCOUNT,
        accountSuffix: `.${cfg.FACTORY_ACCOUNT}`,
        maxGas: BigInt(cfg.MAX_RELAY_GAS_TGAS) * 1_000_000_000_000n,
        maxRelaysPerUserPerDay: cfg.MAX_RELAYS_PER_USER_PER_DAY,
      },
      this.log,
      this.redis,
      sponsor,
    );
    const indexUrl = cfg.TX_INDEX_URL ?? TX_INDEX_URLS[cfg.NEAR_NETWORK];
    this.watcher =
      cfg.ACCOUNT_WATCH === 'on' && indexUrl
        ? new AccountWatcher(this.pool, new FastNearTxIndex(indexUrl), this.queues[INGEST_QUEUE]!, this.redis, budget, { batch: cfg.WATCH_BATCH, maxCallsPerMinute: cfg.WATCH_MAX_CALLS_PER_MINUTE }, this.log)
        : null;
    const starknetChainId = cfg.STARKNET_CHAIN_ID ?? STARKNET_SEPOLIA_CHAIN_ID;
    const starknetNetwork = starknetNetworkForChainId(starknetChainId);
    const starknetRelayerAddress = cfg.STARKNET_RELAYER_ADDRESS ?? cfg.STARKNET_FUNDER_ADDRESS;
    const starknetKey = loadStarknetRelayerKey({
      keyFile: cfg.STARKNET_RELAYER_KEY_FILE,
      credentialName: cfg.STARKNET_RELAYER_CREDENTIAL_NAME,
      privateKeyEnv: cfg.STARKNET_RELAYER_PRIVATE_KEY,
      nodeEnv: cfg.NODE_ENV,
    });
    this.starknetSubmitter =
      cfg.STARKNET_RPC_URL && starknetRelayerAddress && starknetKey
        ? new AccountRelayerSubmitter({
            rpcUrl: cfg.STARKNET_RPC_URL,
            chainId: starknetChainId,
            relayerAddress: starknetRelayerAddress,
            privateKey: starknetKey.privateKey,
          })
        : null;
    if (this.starknetSubmitter && starknetKey) {
      this.log.info(
        {
          relayerAddress: this.starknetSubmitter.address,
          publicKey: this.starknetSubmitter.publicKey,
          network: starknetNetwork,
          keySource: starknetKey.source,
        },
        'starknet relayer signer configured',
      );
    }
    const admission = cfg.STARKNET_ADMISSION_CONTRACT && cfg.STARKNET_ADMISSION_SPONSOR_ADDRESS
      ? { address: cfg.STARKNET_ADMISSION_CONTRACT, sponsor: cfg.STARKNET_ADMISSION_SPONSOR_ADDRESS }
      : undefined;
    const admissionKey = admission && loadStarknetRelayerKey({
      keyFile: cfg.STARKNET_ADMISSION_SPONSOR_KEY_FILE,
      nodeEnv: cfg.NODE_ENV,
    });
    if (admission && starknetRelayerAddress && BigInt(admission.sponsor) === BigInt(starknetRelayerAddress)) {
      throw new Error('Starknet admission sponsor must be separate from the relayer');
    }
    const provisioningSigner = admission && admissionKey && cfg.STARKNET_RPC_URL
      ? new AccountRelayerSubmitter({
          rpcUrl: cfg.STARKNET_RPC_URL,
          chainId: starknetChainId,
          relayerAddress: admission.sponsor,
          privateKey: admissionKey.privateKey,
        })
      : undefined;
    this.starknetLoop =
      cfg.STARKNET_RPC_URL &&
      cfg.STARKNET_GATEWAY_CONTRACT &&
      cfg.STARKNET_LEDGER_CONTRACT &&
      cfg.STARKNET_VAULT_CONTRACT &&
      cfg.STARKNET_COMPLIANCE_REGISTRY_CONTRACT
        ? new StarknetWorkerLoop(
            this.pool,
            {
              rpcUrl: cfg.STARKNET_RPC_URL,
              chainId: starknetChainId,
              assetAddress: cfg.STARKNET_USDC_CONTRACT,
              assetDecimals: cfg.STARKNET_ASSET_DECIMALS,
              tongoRate: cfg.STARKNET_TONGO_RATE,
              gatewayAddress: cfg.STARKNET_GATEWAY_CONTRACT,
              ledgerAddress: cfg.STARKNET_LEDGER_CONTRACT,
              vaultAddress: cfg.STARKNET_VAULT_CONTRACT,
              shieldedPoolAddress: cfg.STARKNET_PRIVACY_POOL_CONTRACT,
              complianceRegistryAddress: cfg.STARKNET_COMPLIANCE_REGISTRY_CONTRACT,
              workerId: `worker-${process.pid}`,
              depositScanFromBlock: cfg.STARKNET_DEPOSIT_SCAN_FROM_BLOCK,
              provisioning: cfg.STARKNET_PROVISIONING_CLASS_HASH
                ? { classHash: cfg.STARKNET_PROVISIONING_CLASS_HASH, appOrigin: cfg.APP_ORIGIN, admission }
                : undefined,
              recovery: cfg.STARKNET_RECOVERY_COUNCIL
                ? {
                    chainId: cfg.STARKNET_CHAIN_ID ?? STARKNET_SEPOLIA_CHAIN_ID,
                    council: cfg.STARKNET_RECOVERY_COUNCIL,
                    guardian: guardianCosigner({ url: cfg.GUARDIAN_URL!, audience: cfg.GUARDIAN_AUDIENCE, devToken: cfg.GUARDIAN_DEV_TOKEN, starkKey: cfg.GUARDIAN_STARK_KEY! }),
                    desks: cfg.RECOVERY_DESKS!.map(deskCosigner),
                  }
                : undefined,
            },
            this.log,
            this.starknetSubmitter ?? undefined,
            provisioningSigner,
            (settled) => this.announceStarknetDeposit(settled),
            (settled) => this.announceNetworkDraw(settled),
            (settled) => this.announceSavingsAdd(settled), (queued) => this.announceSavingsReturn(queued),
            (detected) => this.announceDetectedDeposit(detected),
          )
        : null;
    if (cfg.STARKNET_PROVISIONING_CLASS_HASH && !this.starknetLoop?.provisioning) {
      throw new Error('Starknet provisioning requires a funded relayer and chain configuration');
    }
    this.strk20Loop =
      cfg.STRK20_AGENT_URL && cfg.STRK20_AGENT_TOKEN && cfg.STARKNET_RPC_URL && cfg.STRK20_WITNESS_RPC_URL &&
      cfg.STRK20_PROVER_URL && cfg.STRK20_POOL_CONTRACT && cfg.STRK20_POOL_CLASS_HASH &&
      cfg.STRK20_PROVER_RELEASE && cfg.STRK20_PROVER_GIT_SHA && cfg.STRK20_PROVER_CIRCUIT_REVISION
        ? new Strk20WorkerLoop(
            this.pool,
            {
              agentUrl: cfg.STRK20_AGENT_URL,
              agentToken: cfg.STRK20_AGENT_TOKEN,
              discoveryAgentUrl: cfg.STRK20_DISCOVERY_AGENT_URL ?? null,
              discoveryAgentToken: cfg.STRK20_DISCOVERY_AGENT_TOKEN ?? null,
              rpcUrl: cfg.STARKNET_RPC_URL,
              witnessRpcUrl: cfg.STRK20_WITNESS_RPC_URL,
              proverUrl: cfg.STRK20_PROVER_URL,
              poolAddress: cfg.STRK20_POOL_CONTRACT,
              poolClassHash: cfg.STRK20_POOL_CLASS_HASH,
              poolStartBlock: cfg.STRK20_POOL_START_BLOCK ?? 0,
              proverRelease: cfg.STRK20_PROVER_RELEASE,
              proverGitSha: cfg.STRK20_PROVER_GIT_SHA,
              proverCircuitRevision: cfg.STRK20_PROVER_CIRCUIT_REVISION,
            },
            this.log,
            this.redis,
          )
        : null;
    this.starknetWithdrawals =
      this.starknetLoop && cfg.STARKNET_FUNDER_ADDRESS && cfg.STARKNET_RPC_URL
        ? new StarknetWithdrawalWorker(
            this.pool,
            new RpcStarknetWithdrawalChain(
              this.starknetLoop.chain,
              cfg.STARKNET_RPC_URL,
              cfg.STARKNET_FUNDER_ADDRESS,
              cfg.STARKNET_USDC_CONTRACT ?? DEFAULT_SEPOLIA_USDC,
              starknetNetwork,
              this.starknetSubmitter ?? undefined,
            ),
            this.log,
            {
              publisher: this.redis,
              requireDeployedRecipient: true,
              paused: async () => {
                try {
                  return (await this.redis.exists(killSwitchKey('withdrawals'))) > 0;
                } catch {
                  return true;
                }
              },
            },
          )
        : null;
    const pool = this.starknetWithdrawals;
    if (this.starknetLoop && pool) this.starknetLoop.beforeDrawsSettle = () => pool.refreshFloat();
    this.withdrawalOrders = new WithdrawalOrderWorker(this.pool, this.log, {
      starknetReaders: [cfg.STARKNET_RPC_URL, cfg.STRK20_WITNESS_RPC_URL].filter((url): url is string => Boolean(url)).map((url) => new RpcStarknetClient(url)),
      starknetToken: cfg.STARKNET_USDC_CONTRACT ?? DEFAULT_SEPOLIA_USDC,
      poolAddress: cfg.STRK20_POOL_CONTRACT ?? null,
      router: cfg.STELLAR_ROUTING_USDC_ASSET && cfg.STELLAR_WITHDRAW_ROUTE_ASSET && cfg.ONECLICK_QUOTE_PUBLIC_KEY
        ? new OneClickRoutingProvider(oneclick, {
            isTestnet: cfg.NEAR_NETWORK !== 'mainnet', quotePublicKey: cfg.ONECLICK_QUOTE_PUBLIC_KEY,
          })
        : null,
      originAsset: cfg.STELLAR_ROUTING_USDC_ASSET ?? null,
      publisher: this.redis,
      paused: async () => {
        try {
          return (await this.redis.exists(killSwitchKey('withdrawals'), killSwitchKey('stellar_withdrawals'))) > 0;
        } catch {
          return true;
        }
      },
    });
    this.consolidations = this.buildConsolidations(oneclick);
    this.privatePayouts = this.buildPrivatePayouts();
    this.confidentialSends = new ConfidentialSends(this.pool, oneclick, this.log, this.redis);
    this.security = cfg.GOVERNANCE_CONTRACT
      ? new SecurityWatch(this.pool, rpc, relayer, nonces, {
          relayerAccount: cfg.RELAYER_ACCOUNT,
          payContract: cfg.PAY_CONTRACT,
          governanceContract: cfg.GOVERNANCE_CONTRACT,
          treasuryContract: cfg.TREASURY_CONTRACT ?? null,
          minFreeYocto: BigInt(Math.round(cfg.SECURITY_MIN_NEAR * 1e6)) * 10n ** 18n,
          factoryAccount: cfg.FACTORY_ACCOUNT,
          minContractYocto: BigInt(Math.round(cfg.SECURITY_CONTRACT_MIN_NEAR * 1e6)) * 10n ** 18n,
          alertEmails: cfg.SECURITY_ALERT_EMAILS,
        }, this.log, this.redis)
      : null;
    this.alertTexts = new AlertTexts(this.pool, cfg.SECURITY_ALERT_PHONES, cfg.SASUSYNC_API_KEY && cfg.SASUSYNC_SENDER_ID ? sasuSyncText(cfg.SASUSYNC_BASE_URL, cfg.SASUSYNC_API_KEY, cfg.SASUSYNC_SENDER_ID) : null, this.log);
    this.treasuryRecoveries = cfg.TREASURY_CONTRACT && cfg.TREASURY_TOKEN && cfg.RECOVERY_DESKS && cfg.GUARDIAN_URL && (cfg.GUARDIAN_AUDIENCE || cfg.GUARDIAN_DEV_TOKEN)
      ? new TreasuryRecoveries(this.pool, new NearTreasuryChain(rpc, relayer, nonces, cfg.RELAYER_ACCOUNT, cfg.TREASURY_CONTRACT, cfg.TREASURY_TOKEN), {
          network: cfg.NEAR_NETWORK,
          treasury: cfg.TREASURY_CONTRACT,
          guardian: guardianTreasurySigner({ url: cfg.GUARDIAN_URL, audience: cfg.GUARDIAN_AUDIENCE, devToken: cfg.GUARDIAN_DEV_TOKEN, publicKey: cfg.GUARDIAN_PUBLIC_KEY }),
          desks: cfg.RECOVERY_DESKS.map(deskTreasurySigner),
        }, this.log)
      : null;
    this.treasuryRuns = cfg.TREASURY_CONTRACT && cfg.TREASURY_TOKEN && cfg.TREASURY_SIGNER_URL && cfg.TREASURY_SIGNER_TOKEN && cfg.ONECLICK_QUOTE_PUBLIC_KEY
      ? new TreasuryRuns(this.pool, this.log, {
          chain: new NearTreasuryChain(rpc, relayer, nonces, cfg.RELAYER_ACCOUNT, cfg.TREASURY_CONTRACT, cfg.TREASURY_TOKEN),
          signer: new HttpTreasurySigner(cfg.TREASURY_SIGNER_URL, cfg.TREASURY_SIGNER_TOKEN, 20_000, cfg.TREASURY_SIGNER_AUDIENCE ? googleCaller(cfg.TREASURY_SIGNER_AUDIENCE) : null),
          oneclick,
          quoteKey: cfg.ONECLICK_QUOTE_PUBLIC_KEY,
          treasury: cfg.TREASURY_CONTRACT,
          token: cfg.TREASURY_TOKEN,
          depositEveryMs: 15_000,
          publisher: this.redis,
          paused: async () => {
            try {
              return (await this.redis.exists(killSwitchKey('withdrawals'))) > 0;
            } catch {
              return true;
            }
          },
        })
      : null;
    this.payrollIntentsQuoter = cfg.STELLAR_ROUTING_USDC_ASSET
      ? new PayrollIntentsQuoter(this.pool, oneclick, this.log, {
          originAsset: cfg.STELLAR_ROUTING_USDC_ASSET,
          quotePublicKey: cfg.ONECLICK_QUOTE_PUBLIC_KEY,
          destinations: () => (catalog ? catalog.destinations() : Promise.resolve(destinations)),
          paused: async () => {
            try {
              return (await this.redis.exists(killSwitchKey('withdrawals'), killSwitchKey('stellar_withdrawals'))) > 0;
            } catch {
              return true;
            }
          },
        })
      : null;
  }

  private buildPrivatePayouts(): PrivatePayouts | null {
    const cfg = this.cfg;
    if (!cfg.STRK20_PAYROLL_ADDRESS || !cfg.STRK20_PAYROLL_PUBLIC_KEY || !this.strk20Loop || !this.starknetSubmitter || !cfg.STARKNET_FUNDER_ADDRESS ||
        !cfg.STARKNET_RPC_URL || !cfg.STRK20_WITNESS_RPC_URL || !cfg.STRK20_POOL_CONTRACT || !cfg.STRK20_POOL_CLASS_HASH) return null;
    if (BigInt(this.starknetSubmitter.address) !== BigInt(cfg.STARKNET_FUNDER_ADDRESS)) return null;
    const readers = [new RpcStarknetClient(cfg.STARKNET_RPC_URL), new RpcStarknetClient(cfg.STRK20_WITNESS_RPC_URL)] as const;
    return new PrivatePayouts(this.pool, this.log, {
      payer: { address: cfg.STRK20_PAYROLL_ADDRESS, publicKey: cfg.STRK20_PAYROLL_PUBLIC_KEY },
      funder: cfg.STARKNET_FUNDER_ADDRESS,
      asset: cfg.STARKNET_USDC_CONTRACT ?? DEFAULT_SEPOLIA_USDC,
      agent: this.strk20Loop.agent,
      chain: new Strk20SepoliaPool(readers[0], readers[1], strk20Pool(cfg.STRK20_POOL_CONTRACT, cfg.STRK20_POOL_CLASS_HASH)),
      readers: [...readers],
      rpc: readers[0],
      submitter: this.starknetSubmitter,
      publisher: this.redis,
      paused: async () => {
        try {
          return (await this.redis.exists(killSwitchKey('withdrawals'))) > 0;
        } catch {
          return true;
        }
      },
    });
  }

  private buildConsolidations(oneclick: OneClickClient): WithdrawalConsolidations | null {
    const cfg = this.cfg;
    const network = cfg.STELLAR_WITHDRAW_NETWORK;
    if (cfg.WITHDRAWAL_CONSOLIDATION !== 'on' || !network || !this.stellarWithdrawals || !this.starknetSubmitter || !cfg.STARKNET_FUNDER_ADDRESS ||
        !cfg.STARKNET_RPC_URL || !cfg.STELLAR_WITHDRAW_RPC_URL || !cfg.STELLAR_WITHDRAW_ASSET || !cfg.STELLAR_WITHDRAW_SIGNER_SECRET) return null;
    const net = CONSOLIDATION_NETWORKS[network];
    if (starknetNetworkForChainId(cfg.STARKNET_CHAIN_ID ?? STARKNET_SEPOLIA_CHAIN_ID) !== net.destinationNetwork) throw new Error('Withdrawal networks do not match');
    const signer = Keypair.fromSecret(cfg.STELLAR_WITHDRAW_SIGNER_SECRET);
    if (cfg.STELLAR_SETTLEMENT_CUSTODY_ADDRESS && cfg.STELLAR_SETTLEMENT_CUSTODY_ADDRESS !== signer.publicKey()) return null;
    const heldIssuer = cfg.STELLAR_WITHDRAW_ASSET.slice(5);
    const horizonUrl = cfg.STELLAR_HORIZON_URL ?? (network === 'mainnet' ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org');
    const verifier = stellarVerifier(net.sourceNetwork, horizonUrl);
    const starknet = new RpcStarknetClient(cfg.STARKNET_RPC_URL);
    const back = RETURN_NETWORKS[network];
    const stellar = new RpcConsolidationSource(new stellarRpc.Server(cfg.STELLAR_WITHDRAW_RPC_URL, { allowHttp: cfg.STELLAR_WITHDRAW_RPC_URL.startsWith('http://') }), network, net, heldIssuer, signer, back);
    const paused = async () => {
      try {
        return (await this.redis.exists(killSwitchKey('withdrawals'), killSwitchKey('stellar_withdrawals'))) > 0;
      } catch {
        return true;
      }
    };
    const usdc = cfg.STARKNET_USDC_CONTRACT ?? DEFAULT_SEPOLIA_USDC;
    if (BigInt(this.starknetSubmitter.address) === BigInt(cfg.STARKNET_FUNDER_ADDRESS)) {
      this.returnMoves = new ReturnMoves(this.pool, stellar, this.log, {
        net: { ...back, usdc }, sender: cfg.STARKNET_FUNDER_ADDRESS, wholeAmount: heldIssuer !== back.issuer, starknet, submitter: this.starknetSubmitter,
        feeBps: () => returnFeeBps(back), paused,
      });
      this.forwardedPayouts = new ForwardedPayouts(this.pool, this.log, {
        environment: network, destinations: FORWARD_DESTINATIONS[network], usdc, sender: cfg.STARKNET_FUNDER_ADDRESS, starknet, submitter: this.starknetSubmitter,
        verifiers: this.settlementVerifiers, paused,
      });
    }
    return new WithdrawalConsolidations(
      this.pool,
      stellar,
      this.log,
      {
        net, horizonUrl, starknet, readers: [starknet], route: oneclick, submitter: this.starknetSubmitter, publisher: this.redis,
        quoter: new ConsolidationQuoter(net, new OneClickRoutingProvider(oneclick, { isTestnet: network !== 'mainnet', quotePublicKey: cfg.ONECLICK_QUOTE_PUBLIC_KEY! }), {
          horizonUrl, heldIssuer, heldAssetId: cfg.STELLAR_ROUTING_USDC_ASSET ?? null,
        }),
        deliveredNative: (hashes, minimum) => verifier.verify({
          hashes, network: net.sourceNetwork, token: null, issuer: null, symbol: 'XLM', native: true, recipient: signer.publicKey(), minAmount: minimum, confirmations: 1,
        }),
        token: usdc, recipient: cfg.STARKNET_FUNDER_ADDRESS,
        paused,
      },
    );
  }

  private async announceDetectedDeposit(detected: DetectedDeposit): Promise<void> {
    const members = detected.businessId
      ? (await this.pool.query<{ uid: string }>('select uid from ops.worker_business_member_uids($1)', [detected.businessId]).catch(() => ({ rows: [] as { uid: string }[] }))).rows.map((r) => r.uid)
      : [];
    await publishUserEvents(this.redis, [...new Set([detected.ownerUid, ...members])].map((uid) => ({ uid, kind: 'deposit' as const, id: detected.depositId, status: 'DETECTED' })))
      .catch(() => this.log.warn('Deposit detection notice failed'));
  }

  private async announceStarknetDeposit(settled: SettledDeposit): Promise<void> {
    const scope = settled.businessId ? 'business' : 'personal';
    try {
      if (settled.status === 'COMPLETED' && settled.destination === 'SAVINGS') {
        await publishUserEvents(this.redis, [
          { uid: settled.ownerUid, kind: 'deposit', id: settled.depositId, status: settled.status },
          { uid: settled.ownerUid, kind: 'balance', id: settled.accountId, status: settled.status },
        ]);
        return;
      }
      if (settled.status === 'COMPLETED') {
        await this.pool.query(
          "select ops.record_notification($1, 'DEPOSIT_CONFIRMED', $2, 'Deposit completed', 'Your funds have been added to your account.', '/activity', 'deposit', $3)",
          [settled.ownerUid, settled.depositId, scope],
        );
        if (!settled.businessId) {
          await enqueueEmail(this.pool, emailJob('DEPOSIT_CONFIRMED', { uid: settled.ownerUid }, `starknet:${settled.depositId}:CREDITED`, {
            units: settled.amountUnits,
            decimals: STARKNET_ASSET_DECIMALS,
            currency: 'USDC',
            reference: settled.txHash,
            method: STARKNET_DEPOSIT_METHOD,
            from: null,
            at: new Date().toISOString(),
          }));
        }
      } else {
        await this.pool.query(
          "select ops.record_notification($1, 'DEPOSIT_FAILED', $2, 'Deposit failed', 'Your deposit could not be completed.', '/activity', 'deposit', $3)",
          [settled.ownerUid, settled.depositId, scope],
        );
      }
      await publishUserEvents(this.redis, [
        { uid: settled.ownerUid, kind: 'deposit', id: settled.depositId, status: settled.status },
        { uid: settled.ownerUid, kind: 'balance', id: settled.accountId, status: settled.status },
        {
          uid: settled.ownerUid,
          kind: 'notification',
          id: settled.depositId,
          status: settled.status === 'COMPLETED' ? 'DEPOSIT_CONFIRMED' : 'DEPOSIT_FAILED',
        },
      ]);
    } catch {
      this.log.warn({ deposit: settled.depositId }, 'Starknet deposit notice failed');
    }
  }

  private async announceSavingsAdd(settled: SettledSavingsAdd): Promise<void> {
    if (settled.outcome === 'ADDED') {
      await this.announceStarknetDeposit({ ...settled, businessId: null, mode: 'PUBLIC_ONLY', destination: null,
        status: 'COMPLETED', failureCode: null });
      return;
    }
    try {
      await this.pool.query(
        "select ops.record_notification($1, 'DEPOSIT_FAILED', $2, 'Deposit returned', 'Your money is back in your wallet.', '/activity', 'deposit', 'personal')",
        [settled.ownerUid, settled.depositId],
      );
      await publishUserEvents(this.redis, [
        { uid: settled.ownerUid, kind: 'deposit', id: settled.depositId, status: 'RETURNED' },
        { uid: settled.ownerUid, kind: 'balance', id: settled.accountId, status: 'RETURNED' },
        { uid: settled.ownerUid, kind: 'notification', id: settled.depositId, status: 'DEPOSIT_FAILED' },
      ]);
    } catch {
      this.log.warn({ deposit: settled.depositId }, 'Savings return notice failed');
    }
  }

  private async announceSavingsReturn(queued: { ownerUid: string; accountId: string }): Promise<void> {
    await publishUserEvents(this.redis, [{ uid: queued.ownerUid, kind: 'balance', id: queued.accountId, status: 'RETURNING' }])
      .catch(() => this.log.warn('Savings return update failed'));
  }

  private async announceNetworkDraw(settled: SettledDraw): Promise<void> {
    const scope = settled.businessId ? 'business' : 'personal';
    try {
      if (settled.state === 'FAILED') {
        await this.pool.query(
          "select ops.record_notification($1, 'FUNDS_UNAVAILABLE', $2, 'We could not move your money', 'Nothing left your account. Try again.', '/activity', 'deposit', $3)",
          [settled.uid, settled.drawId, scope],
        );
      }
      const memberUids = settled.businessId
        ? (await this.pool.query<{ uid: string }>('select uid from ops.worker_business_member_uids($1)', [settled.businessId]).catch(() => ({ rows: [{ uid: settled.uid }] }))).rows.map((r) => r.uid)
        : [settled.uid];
      const targets = [...new Set([settled.uid, ...memberUids])];
      await publishUserEvents(
        this.redis,
        targets.flatMap((uid) => [
          { uid, kind: 'deposit' as const, id: settled.drawId, status: settled.state },
          { uid, kind: 'balance' as const, id: settled.drawId, status: settled.state },
          { uid, kind: 'notification' as const, id: settled.drawId, status: settled.state },
        ]),
      );
    } catch {
      this.log.warn({ draw: settled.drawId }, 'network draw notice failed');
    }
  }

  private async deliverEmail(job: Job<NotifyEmailJob>): Promise<string> {
    try {
      return await this.notifier.deliver(job.data, String(job.id));
    } catch (err) {
      if (err instanceof MailProviderError && err.permanent) throw new UnrecoverableError(err.message);
      throw err;
    }
  }

  checkNetwork(): Promise<void> {
    return useNetwork(this.pool, this.cfg.NEAR_NETWORK);
  }

  start(): void {
    const connection = this.redis.duplicate() as unknown as ConnectionOptions;
    this.worker = new Worker(
      MAIN_QUEUE,
      async (job, token) => {
        const gate: KillSwitchName | null = job.name === TOPICS.provision ? 'provisioning' : job.name === TOPICS.relay || job.name === TOPICS.accountCall ? 'relay' : null;
        if (gate && (await this.redis.exists(killSwitchKey(gate)).catch(() => 1)) > 0) {
          await job.moveToDelayed(Date.now() + 30_000, token);
          throw new DelayedError();
        }
        if (job.name === TOPICS.provision) return this.provisioner.provision((job.data as ProvisionJob).uid);
        if (job.name === TOPICS.relay) return this.relayer.relay((job.data as RelayJob).op_id);
        if (job.name === TOPICS.recoverySubmit) return this.recoveries.submit((job.data as RecoveryJob).recovery_id);
        if (job.name === TOPICS.recoveryCancel) return this.recoveries.cancel((job.data as RecoveryJob).recovery_id);
        if (job.name === TOPICS.accountCall) return this.calls.run((job.data as AccountCallJob).call_id);
        if (job.name === TOPICS.notifyEmail) return this.deliverEmail(job as Job<NotifyEmailJob>);
        throw new Error(`unknown job ${job.name}`);
      },
      { connection, concurrency: 1 },
    );
    this.worker.on('failed', (job, err) => this.log.error({ job: job?.name, id: job?.id, err: err.message }, 'job failed'));
    this.mailConnection = this.redis.duplicate();
    this.mailWorker = new Worker(MAIL_QUEUE, (job) => this.deliverEmail(job as Job<NotifyEmailJob>), {
      connection: this.mailConnection as unknown as ConnectionOptions,
      concurrency: this.cfg.MAIL_CONCURRENCY,
      limiter: { max: this.cfg.MAIL_RATE_PER_SECOND, duration: 1_000 },
    });
    this.mailWorker.on('failed', (job, err) => {
      const final = !job || err.name === 'UnrecoverableError' || job.attemptsMade >= (job.opts.attempts ?? 1);
      this.log.warn({ id: job?.id, kind: (job?.data as NotifyEmailJob | undefined)?.kind, attempts: job?.attemptsMade, err: err.message, final }, 'email attempt failed');
      if (final && job) void this.notifier.markDead(job.data as NotifyEmailJob, String(job.id)).catch(() => undefined);
    });
    const tick = async () => {
      try {
        const leader = await this.redis.set('lock:outbox', process.pid.toString(), 'PX', 2_000, 'NX');
        if (leader === 'OK') await this.dispatcher.dispatchBatch();
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'outbox dispatch failed');
      }
    };
    this.timer = setInterval(() => void tick(), 500);
    const pollDeposits = async () => {
      try {
        const leader = await this.redis.set('lock:deposits', process.pid.toString(), 'PX', 60_000, 'NX');
        if (leader !== 'OK') return;
        try {
          await this.deposits.pollBatch();
        } finally {
          await this.redis.del('lock:deposits');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'deposit polling failed');
      }
    };
    this.depositTimer = setInterval(() => void pollDeposits(), 5_000);
    const trackWithdrawals = async () => {
      try {
        if ((await this.redis.set('lock:withdrawal-tracking', process.pid.toString(), 'PX', 60_000, 'NX')) !== 'OK') return;
        try {
          await this.withdrawals.trackBatch();
        } finally {
          await this.redis.del('lock:withdrawal-tracking');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'withdrawal tracking failed');
      }
    };
    this.withdrawalTrackTimer = setInterval(() => void trackWithdrawals(), 5_000);
    const track = async () => {
      try {
        const leader = await this.redis.set('lock:tracking', process.pid.toString(), 'PX', 14_000, 'NX');
        if (leader !== 'OK') return;
        await this.invoicePayments.trackBatch();
        await this.recoveries.tick();
        await this.sandbox.settleBatch();
        await this.notifier.watchPasswords();
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'invoice payment tracking failed');
      }
    };
    this.trackTimer = setInterval(() => void track(), 15_000);
    const checkBackups = async () => {
      try {
        if (!this.recoveryBackups || (await this.redis.set('lock:recovery-backups', process.pid.toString(), 'PX', 59_000, 'NX')) !== 'OK') return;
        const r = await this.recoveryBackups.run(6);
        if (r.unavailable > 0) this.log.warn(r, 'recovery backups could not be checked');
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'recovery backup check failed');
      }
    };
    this.backupTimer = setInterval(() => void checkBackups(), 60_000);
    const sourceWatch = async () => {
      try {
        const leader = await this.redis.set('lock:evm-watch', process.pid.toString(), 'PX', 29_000, 'NX');
        if (leader !== 'OK') return;
        await this.sourceWatcher.run();
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'source chain watching failed');
      }
    };
    this.sourceWatchTimer = setInterval(() => void sourceWatch(), 30_000);
    const safety = async () => {
      try {
        const leader = await this.redis.set('lock:reconcile', process.pid.toString(), 'PX', 290_000, 'NX');
        if (leader !== 'OK') return;
        await this.reconciler.reapHolds();
        await this.depositReconciler.run();
        await this.reconciler.reconcile();
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'reconciliation failed');
      }
    };
    const sweepCalls = async () => {
      try {
        if ((await this.redis.set('lock:account-calls', process.pid.toString(), 'PX', 120_000, 'NX')) !== 'OK') return;
        try {
          await this.calls.sweep();
        } finally {
          await this.redis.del('lock:account-calls');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message.slice(0, 120) }, 'account call sweep failed');
      }
    };
    this.callSweepTimer = setInterval(() => void sweepCalls(), 30_000);
    void sweepCalls();
    this.reconcileTimer = setInterval(() => void safety(), 300_000);
    const checkFees = async () => {
      try {
        if ((await this.redis.set('lock:fee-checks', process.pid.toString(), 'PX', 590_000, 'NX')) === 'OK') await this.feeChecks.run();
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'fee check failed');
      }
    };
    this.feeTimer = setInterval(() => void checkFees(), 600_000);
    const watch = async () => {
      try {
        const leader = await this.redis.set('lock:watch', process.pid.toString(), 'PX', this.cfg.WATCH_INTERVAL_MS * 6, 'NX');
        if (leader !== 'OK') return;
        try {
          await this.watcher!.tick();
        } finally {
          await this.redis.del('lock:watch');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'account watch failed');
      }
    };
    if (this.watcher) this.watchTimer = setInterval(() => void watch(), this.cfg.WATCH_INTERVAL_MS);
    const prune = async () => {
      try {
        const leader = await this.redis.set('lock:prune', process.pid.toString(), 'PX', 3_000_000, 'NX');
        if (leader === 'OK') await this.pruner.tick();
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'obiba-pay prune failed');
      }
    };
    this.pruneTimer = setInterval(() => void prune(), 3_600_000);
    const stellarWithdraw = async () => {
      try {
        const leader = await this.redis.set('lock:stellar-withdrawals', process.pid.toString(), 'PX', this.cfg.STELLAR_WITHDRAW_INTERVAL_MS * 5, 'NX');
        if (leader !== 'OK') return;
        try {
          await this.stellarWithdrawals!.run();
        } finally {
          await this.redis.del('lock:stellar-withdrawals');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message.slice(0, 120) }, 'stellar withdrawals failed');
      }
    };
    if (this.stellarWithdrawals) this.stellarWithdrawTimer = setInterval(() => void stellarWithdraw(), this.cfg.STELLAR_WITHDRAW_INTERVAL_MS);
    const depositRoutes = async () => {
      try {
        const leader = await this.redis.set('lock:deposit-routes', process.pid.toString(), 'PX', this.cfg.STELLAR_DEPOSIT_ROUTES_INTERVAL_MS * 6, 'NX');
        if (leader !== 'OK') return;
        try {
          await this.depositRoutes!.run();
        } finally {
          await this.redis.del('lock:deposit-routes');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message.slice(0, 120) }, 'deposit routes failed');
      }
    };
    if (this.depositRoutes) this.depositRouteTimer = setInterval(() => void depositRoutes(), this.cfg.STELLAR_DEPOSIT_ROUTES_INTERVAL_MS);
    if (this.starknetLoop) {
      const deposits = this.starknetLoop.deposits;
      const runDepositCheck = async (key: string, work: () => Promise<void>) => {
        const token = randomUUID();
        try {
          if (await this.redis.set(key, token, 'PX', 120_000, 'NX') !== 'OK') return;
          try {
            await work();
          } finally {
            await this.redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end", 1, key, token);
          }
        } catch {
          this.log.warn({ task: key }, 'Starknet deposit check will retry');
        }
      };
      const check = () => void runDepositCheck('lock:starknet-deposits', () => deposits.runPending());
      const recover = () => void runDepositCheck('lock:starknet-deposit-recovery', () => deposits.recoverMissed());
      const scan = () => void runDepositCheck('lock:starknet-deposit-scan', async () => {
        await deposits.scanIncoming();
      });
      const scanBusiness = () => void runDepositCheck('lock:starknet-business-scan', async () => {
        await this.starknetLoop!.scanExactDeposits();
      });
      this.starknetDepositTimer = setInterval(check, 2_000);
      this.starknetDepositScanTimer = setInterval(scan, 3_000);
      this.starknetBusinessScanTimer = setInterval(scanBusiness, 3_000);
      this.starknetDepositRecoveryTimer = setInterval(recover, 30_000);
      check();
      scan();
      recover();
    }
    const provisioning = this.starknetLoop?.provisioning;
    if (provisioning) {
      const tick = async () => {
        try {
          const result = await provisioning.run();
          if (result.linked || result.failed) this.log.info(result, 'Starknet account provisioning');
        } catch {
          this.log.warn('Starknet account provisioning will retry');
        }
      };
      this.starknetProvisioningTimer = setInterval(() => void tick(), this.cfg.STARKNET_INTERVAL_MS);
      void tick();
    }
    const starknetTick = async () => {
      try {
        const leader = await this.redis.set('lock:starknet-loop', process.pid.toString(), 'PX', this.cfg.STARKNET_INTERVAL_MS * 6, 'NX');
        if (leader !== 'OK') return;
        try {
          if (this.starknetLoop) await this.starknetLoop.run();
          if (this.payrollIntentsQuoter) await this.payrollIntentsQuoter.run();
        } finally {
          await this.redis.del('lock:starknet-loop');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message.slice(0, 120) }, 'starknet loop failed');
      }
    };
    const starknetPayoutTick = async () => {
      try {
        const leader = await this.redis.set('lock:starknet-payouts', process.pid.toString(), 'PX', 120_000, 'NX');
        if (leader !== 'OK') return;
        try {
          await this.starknetWithdrawals!.run();
        } finally {
          await this.redis.del('lock:starknet-payouts');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message.slice(0, 120) }, 'starknet payouts failed');
      }
    };
    if (this.starknetWithdrawals) this.starknetPayoutTimer = setInterval(() => void starknetPayoutTick(), 2_000);
    const withdrawalOrderTick = async () => {
      try {
        const leader = await this.redis.set('lock:withdrawal-orders', process.pid.toString(), 'PX', 120_000, 'NX');
        if (leader !== 'OK') return;
        try {
          await this.redis.set('withdrawals:verifiable-networks', JSON.stringify(this.settlementVerifiers.networks()), 'EX', 300);
          await this.withdrawalOrders.run();
        } finally {
          await this.redis.del('lock:withdrawal-orders');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message.slice(0, 120) }, 'withdrawal orders failed');
      }
    };
    this.withdrawalOrderTimer = setInterval(() => void withdrawalOrderTick(), 1_500);
    const consolidationTick = async () => {
      try {
        const leader = await this.redis.set('lock:withdrawal-consolidations', process.pid.toString(), 'PX', 120_000, 'NX');
        if (leader !== 'OK') return;
        try {
          for (let step = 0; step < 12 && (await this.consolidations!.run()) + ((await this.returnMoves?.run()) ?? 0) + ((await this.forwardedPayouts?.run()) ?? 0) > 0; step += 1);
        } finally {
          await this.redis.del('lock:withdrawal-consolidations');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message.slice(0, 120) }, 'withdrawal consolidations failed');
      }
    };
    if (this.consolidations) {
      this.consolidationTimer = setInterval(() => void consolidationTick(), 1_000);
      void consolidationTick();
    }
    void withdrawalOrderTick();
    if (this.starknetLoop || this.starknetWithdrawals || this.payrollIntentsQuoter) {
      if (this.starknetSubmitter) {
        void this.starknetSubmitter
          .verifyBinding()
          .then((binding) => this.log.info(binding, 'starknet relayer binding verified'))
          .catch((err) => this.log.error({ err: (err as Error).message.slice(0, 140) }, 'starknet relayer binding verification failed'));
      }
      this.starknetTimer = setInterval(() => void starknetTick(), this.cfg.STARKNET_INTERVAL_MS);
    }
    const strk20Tick = async () => {
      try {
        const leader = await this.redis.set('lock:strk20-loop', process.pid.toString(), 'PX', this.cfg.STRK20_INTERVAL_MS * 6, 'NX');
        if (leader !== 'OK') return;
        try {
          await this.strk20Loop?.run();
        } finally {
          await this.redis.del('lock:strk20-loop');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message.slice(0, 120) }, 'strk20 loop failed');
      }
    };
    const privatePayoutTick = async () => {
      if (this.privatePayoutBusy) return;
      this.privatePayoutBusy = true;
      try {
        if ((await this.redis.set('lock:private-payouts', process.pid.toString(), 'PX', 900_000, 'NX')) !== 'OK') return;
        try {
          await this.privatePayouts!.run();
        } finally {
          await this.redis.del('lock:private-payouts');
        }
      } catch (err) {
        this.log.error({ err: (err as Error).message.slice(0, 120) }, 'private payouts failed');
      } finally {
        this.privatePayoutBusy = false;
      }
    };
    const treasuryRunTick = async () => {
      if (this.treasuryRunBusy) return;
      this.treasuryRunBusy = true;
      try {
        await this.treasuryRuns!.run();
      } catch (err) {
        this.log.error({ err: (err as Error).message.slice(0, 120) }, 'treasury payroll failed');
      } finally {
        this.treasuryRunBusy = false;
      }
    };
    const watchSecurity = async () => {
      try {
        if ((await this.redis.set('lock:security-watch', process.pid.toString(), 'PX', 55_000, 'NX')) !== 'OK') return;
        await this.security?.watch().catch((err: Error) => this.log.error({ err: err.message.slice(0, 120) }, 'contract watch failed'));
        await this.security?.send();
        await this.alertTexts.text().catch((err: Error) => this.log.error({ err: err.message.slice(0, 120) }, 'alert text failed'));
        await this.treasuryRecoveries?.run();
      } catch (err) {
        this.log.error({ err: (err as Error).message.slice(0, 120) }, 'security watch failed');
      }
    };
    this.securityTimer = setInterval(() => void watchSecurity(), 60_000);
    if (this.security)
      this.securityActTimer = setInterval(() => {
        if (this.securityActBusy) return;
        this.securityActBusy = true;
        void this.security!.act()
          .catch((err: Error) => this.log.error({ err: err.message.slice(0, 120) }, 'security actions failed'))
          .finally(() => {
            this.securityActBusy = false;
          });
      }, 3_000);
    this.confidentialSendTimer = setInterval(() => {
      if (this.confidentialSendBusy) return;
      this.confidentialSendBusy = true;
      void this.confidentialSends
        .run()
        .catch((err: Error) => this.log.error({ err: err.message.slice(0, 120) }, 'confidential sends failed'))
        .finally(() => {
          this.confidentialSendBusy = false;
        });
    }, 5_000);
    if (this.treasuryRuns) this.treasuryRunTimer = setInterval(() => void treasuryRunTick(), this.cfg.TREASURY_RUNS_INTERVAL_MS);
    if (this.privatePayouts) this.privatePayoutTimer = setInterval(() => void privatePayoutTick(), 5_000);
    if (this.strk20Loop) this.strk20Timer = setInterval(() => void strk20Tick(), this.cfg.STRK20_INTERVAL_MS);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.depositTimer) clearInterval(this.depositTimer);
    if (this.trackTimer) clearInterval(this.trackTimer);
    if (this.withdrawalTrackTimer) clearInterval(this.withdrawalTrackTimer);
    if (this.backupTimer) clearInterval(this.backupTimer);
    if (this.feeTimer) clearInterval(this.feeTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    if (this.callSweepTimer) clearInterval(this.callSweepTimer);
    if (this.sourceWatchTimer) clearInterval(this.sourceWatchTimer);
    if (this.watchTimer) clearInterval(this.watchTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.stellarWithdrawTimer) clearInterval(this.stellarWithdrawTimer);
    if (this.withdrawalOrderTimer) clearInterval(this.withdrawalOrderTimer);
    if (this.consolidationTimer) clearInterval(this.consolidationTimer);
    if (this.starknetPayoutTimer) clearInterval(this.starknetPayoutTimer);
    if (this.depositRouteTimer) clearInterval(this.depositRouteTimer);
    if (this.starknetTimer) clearInterval(this.starknetTimer);
    if (this.strk20Timer) clearInterval(this.strk20Timer);
    if (this.privatePayoutTimer) clearInterval(this.privatePayoutTimer);
    if (this.treasuryRunTimer) clearInterval(this.treasuryRunTimer);
    if (this.securityTimer) clearInterval(this.securityTimer);
    if (this.securityActTimer) clearInterval(this.securityActTimer);
    if (this.confidentialSendTimer) clearInterval(this.confidentialSendTimer);
    if (this.starknetDepositTimer) clearInterval(this.starknetDepositTimer);
    if (this.starknetDepositScanTimer) clearInterval(this.starknetDepositScanTimer);
    if (this.starknetBusinessScanTimer) clearInterval(this.starknetBusinessScanTimer);
    if (this.starknetDepositRecoveryTimer) clearInterval(this.starknetDepositRecoveryTimer);
    if (this.starknetProvisioningTimer) clearInterval(this.starknetProvisioningTimer);
    await Promise.allSettled([this.worker?.close(), this.mailWorker?.close()]);
    this.mailConnection?.disconnect();
    await Promise.allSettled(Object.values(this.queues).map((q) => q.close()));
    await this.pool.end();
    this.redis.disconnect();
  }
}
