import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { Asset, Keypair, Networks, StrKey, rpc as stellarRpc } from '@stellar/stellar-sdk';
import { Pool, type PoolClient } from 'pg';
import { FanoutSink, NtfySink, WebhookSink, type AlertSink } from '../alerts';
import { Archive, FileMirror, GcsMirror, metadataToken, type ArchiveMirror } from '../archive';
import { DeadMan } from '../deadman';
import { FailureScanner } from '../failures';
import { Indexer } from '../indexer';
import { BatchParties } from '../parties';
import { Monitor } from '../monitor';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, Relayer } from '../relayer';
import { RpcPool } from '../rpc';
import { SCHEMA } from '../schema';
import { buildYoga } from '../business/api';
import { EmailHandoff, HANDOFF_DEFAULTS } from '../business/handoff';
import { FirebaseVerifier, PgLiveDirectory, type FirebaseAuthLike } from '../business/identity';
import { NO_PROVER, Payroll, payrollFunding, RelayBindings, type BatchProver } from '../business/payroll';
import { CustodyBatchProver } from '../custody/batch-prover';
import { TestnetKeyStore, testnetCustodyConfig } from '../custody/testnet-keystore';
import { TreasurySetup } from '../custody/treasury';
import { FaucetRefused, TestFaucet } from '../personal/faucet';
import { BUSINESS_SCHEMA } from '../business/schema';
import { ScheduledPayrolls } from '../business/schedules';
import { TEAM_DEFAULTS, Team } from '../business/team';
import type { TxFactory } from '../soroban';
import { KeypairSigner, KmsRelaySigner, chooseSigner, type KmsClientLike, type RelaySigner, type SignerChoice } from '../signer';
import { SorobanRpcProvider, SorobanTxFactory } from '../soroban';
import { submitServer } from '../submit';
import { SorobanPersonalChain } from '../personal/chain';
import { HorizonFeed, StellarWallets, WALLET_DEFAULTS } from '../personal/wallet';
import { SorobanWalletChain, resolveWalletAsset } from '../personal/wallet-chain';
import { BusinessTreasuryService, CommerceProceeds, CommerceTreasuryInbound, DepositTreasuryInbound } from '../business/treasury';
import { PgPendingLedger } from '../personal/pending';
import { PERSONAL_SCHEMA } from '../personal/schema';
import { PERSONAL_DEFAULTS, PersonalAccounts, importAuditorKeys } from '../personal/service';
import { PgRequestLedger } from '../personal/requests';
import { DepositShielding, SHIELD_DEFAULTS, SHIELD_SCHEMA } from '../personal/shielding';
import { PgWithdrawalLedger } from '../personal/withdrawals';

const COMPONENTS = ['relayer', 'indexer', 'monitor', 'archive', 'deadman', 'business'] as const;
const DEFAULT_COMPONENTS = ['relayer', 'indexer', 'monitor', 'archive', 'deadman'];
type Component = typeof COMPONENTS[number];

const PAYMENT_FUNCTIONS = [
  'register', 'deposit', 'merge', 'withdraw', 'confidential_transfer',
  'confidential_transfer_from', 'set_spender', 'revoke_spender', 'confidential_transfer_batch', 'rekey',
];

const now = () => Math.floor(Date.now() / 1000);

async function openSigner(choice: SignerChoice): Promise<RelaySigner> {
  if (choice.mode === 'local') return new KeypairSigner(Keypair.fromSecret(choice.secret));
  const { KeyManagementServiceClient } = await import('@google-cloud/kms');
  return KmsRelaySigner.connect(new KeyManagementServiceClient() as unknown as KmsClientLike, choice.keyVersion, choice.account);
}

class ConfigurationError extends Error {}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new ConfigurationError(`${name} is required`);
  return value;
}

function integer(name: string, defaultValue?: number): number {
  const value = process.env[name] ?? defaultValue;
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new ConfigurationError(`${name} must be a positive integer`);
  }
  return Number(value);
}

function contract(value: unknown, label: string): string {
  if (typeof value !== 'string' || !StrKey.isValidContract(value)) throw new ConfigurationError(`Invalid contract: ${label}`);
  return value;
}

function rpcUrl(value: string, network: string): string {
  const url = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(network === 'local' && loopback && url.protocol === 'http:')) {
    throw new ConfigurationError('Use HTTPS for RPC or loopback HTTP for the local network');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString();
}

function setup() {
  if (process.env.NEAR_NETWORK === 'mainnet') throw new ConfigurationError('This service holds test money only and cannot run on mainnet');
  const manifest = JSON.parse(readFileSync(required('CONFIDENTIAL_MANIFEST'), 'utf8'));
  if (manifest.network !== 'local' && manifest.network !== 'testnet') {
    throw new ConfigurationError('Manifest network must be local or testnet');
  }
  const network: string = manifest.network;
  const passphrase = network === 'local' ? Networks.STANDALONE : Networks.TESTNET;
  const token = contract(manifest.contracts?.token, 'token');
  const auditor = contract(manifest.contracts?.auditor, 'auditor');
  const timelocks = manifest.contracts?.timelock === undefined ? [] : [contract(manifest.contracts.timelock, 'timelock')];
  const underlyingAsset = contract(manifest.config?.underlying_asset, 'underlying asset');
  const stream = `${network}-${token}`;
  const requested = (process.env.CONFIDENTIAL_COMPONENTS ?? DEFAULT_COMPONENTS.join(',')).split(',');
  if (!requested.every((value) => COMPONENTS.includes(value as Component))) {
    throw new ConfigurationError('CONFIDENTIAL_COMPONENTS accepts relayer,indexer,monitor,archive,deadman,business');
  }
  const enabled = new Set(requested as Component[]);

  let submit: { signer: SignerChoice; port: number; bearer: string } | undefined;
  let signer: SignerChoice | undefined;
  if (enabled.has('relayer')) {
    try {
      signer = chooseSigner(process.env, network);
    } catch (error) {
      throw new ConfigurationError((error as Error).message);
    }
    const port = integer('CONFIDENTIAL_SUBMIT_PORT', 8787);
    if (port > 65535) throw new ConfigurationError('CONFIDENTIAL_SUBMIT_PORT must be at most 65535');
    const bearer = required('CONFIDENTIAL_SUBMIT_BEARER');
    if (bearer.length < 32 || !/^[!-~]+$/.test(bearer)) throw new ConfigurationError('Use a submit bearer with at least 32 printable non-space characters');
    submit = { signer, port, bearer };
  }
  const source = signer?.mode === 'local' ? Keypair.fromSecret(signer.secret).publicKey() : signer?.account ?? process.env.CONFIDENTIAL_RELAYER_ACCOUNT;
  if (source && !StrKey.isValidEd25519PublicKey(source)) throw new ConfigurationError('Invalid CONFIDENTIAL_RELAYER_ACCOUNT');

  const urls = [rpcUrl(required('CONFIDENTIAL_RPC_PRIMARY'), network)];
  if (process.env.CONFIDENTIAL_RPC_SECONDARY) {
    const url = rpcUrl(process.env.CONFIDENTIAL_RPC_SECONDARY, network);
    if (url === urls[0]) throw new ConfigurationError('Use distinct primary and secondary RPC endpoints');
    urls.push(url);
  }
  const providers = urls.map((url, i) => new SorobanRpcProvider(i === 0 ? 'primary' : 'secondary', url, passphrase));
  let mirror: ArchiveMirror | undefined;
  if (enabled.has('archive')) {
    const bucket = process.env.CONFIDENTIAL_ARCHIVE_GCS_BUCKET;
    if (bucket) {
      const staticToken = process.env.CONFIDENTIAL_GCS_ACCESS_TOKEN;
      try {
        mirror = new GcsMirror(bucket, staticToken ? async () => staticToken : metadataToken(), process.env.CONFIDENTIAL_ARCHIVE_GCS_PREFIX ?? `${network}/`);
      } catch (error) {
        throw new ConfigurationError((error as Error).message);
      }
    } else {
      mirror = new FileMirror(required('CONFIDENTIAL_ARCHIVE_DIR'));
    }
  }
  const startLedger = enabled.has('indexer') ? integer('CONFIDENTIAL_START_LEDGER') : 1;
  const firstDay = process.env.CONFIDENTIAL_ARCHIVE_FIRST_DAY;
  if (firstDay && (!/^\d{4}-\d{2}-\d{2}$/.test(firstDay) || new Date(`${firstDay}T00:00:00Z`).toISOString().slice(0, 10) !== firstDay)) {
    throw new ConfigurationError('Invalid CONFIDENTIAL_ARCHIVE_FIRST_DAY');
  }
  const sink: AlertSink = { async fire(alert) { console.log(JSON.stringify(alert)); } };
  const sinks: AlertSink[] = [sink];
  const webhook = process.env.CONFIDENTIAL_ALERT_WEBHOOK;
  if (webhook) sinks.push(new WebhookSink(webhook, required('CONFIDENTIAL_ALERT_TOKEN')));
  const ntfyTopic = process.env.CONFIDENTIAL_NTFY_TOPIC;
  if (ntfyTopic) {
    const ntfyUrl = process.env.CONFIDENTIAL_NTFY_URL;
    if ((process.env.NODE_ENV === 'production' || network === 'mainnet') && (!ntfyUrl || new URL(ntfyUrl).hostname === 'ntfy.sh')) {
      throw new ConfigurationError('production alerts need a self-hosted CONFIDENTIAL_NTFY_URL');
    }
    try {
      sinks.push(new NtfySink(process.env.CONFIDENTIAL_NTFY_URL ?? 'https://ntfy.sh', ntfyTopic, process.env.CONFIDENTIAL_NTFY_TOKEN));
    } catch (error) {
      throw new ConfigurationError((error as Error).message);
    }
  }
  const alerts = sinks.length > 1 ? new FanoutSink(sinks) : sink;
  let business: { liveDatabaseUrl: string; port: number | null; appOrigin: string; operations: Map<string, string>; allowArbitrary: boolean; projectId: string } | undefined;
  if (enabled.has('business')) {
    const production = process.env.NODE_ENV === 'production';
    const appOrigin = required('APP_ORIGIN');
    if (production && !appOrigin.startsWith('https://')) throw new ConfigurationError('APP_ORIGIN must use HTTPS in production');
    const port = process.env.CONFIDENTIAL_API_PORT ? integer('CONFIDENTIAL_API_PORT', 8790) : null;
    if (production && port !== null) throw new ConfigurationError('Users are served by the main API; leave CONFIDENTIAL_API_PORT unset in production');
    const allowArbitrary = process.env.CONFIDENTIAL_GRAPHQL_ALLOW_ARBITRARY === '1';
    if (production && allowArbitrary) throw new ConfigurationError('Production accepts persisted operations only');
    const file = process.env.CONFIDENTIAL_PERSISTED_OPERATIONS;
    const operations = new Map<string, string>();
    if (file) {
      for (const [hash, query] of Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)) {
        if (!/^[0-9a-f]{64}$/.test(hash) || typeof query !== 'string') throw new ConfigurationError('Invalid persisted operations file');
        operations.set(hash, query);
      }
    } else if (port !== null && !allowArbitrary) {
      throw new ConfigurationError('CONFIDENTIAL_PERSISTED_OPERATIONS is required');
    }
    business = { liveDatabaseUrl: required('CONFIDENTIAL_LIVE_DATABASE_URL'), port, appOrigin, operations, allowArbitrary, projectId: required('IDP_PROJECT_ID') };
  }
  let personal: { funder: Keypair; registrar: Keypair; owner: Keypair; groupId: number; pool: string | undefined; rpcUrl: string; horizonUrl: string | null } | undefined;
  if (enabled.has('business') && process.env.CONFIDENTIAL_PERSONAL_FUNDER_SECRET) {
    const groupId = Number(manifest.personal_group);
    if (!Number.isInteger(groupId) || groupId < 0) throw new ConfigurationError('Manifest needs personal_group for private balances');
    let keys: Keypair[];
    try {
      keys = ['FUNDER', 'REGISTRAR', 'OWNER'].map((k) => Keypair.fromSecret(required(`CONFIDENTIAL_PERSONAL_${k}_SECRET`)));
    } catch (error) {
      throw new ConfigurationError(error instanceof ConfigurationError ? error.message : 'Invalid private balance signer');
    }
    if (manifest.config?.registrar && keys[1]!.publicKey() !== manifest.config.registrar) throw new ConfigurationError('Registrar key does not match the manifest');
    if (manifest.config?.group_owner && keys[2]!.publicKey() !== manifest.config.group_owner) throw new ConfigurationError('Group owner key does not match the manifest');
    const horizonUrl = process.env.CONFIDENTIAL_HORIZON_URL ?? (network === 'testnet' ? 'https://horizon-testnet.stellar.org' : null);
    if (horizonUrl && network === 'testnet' && !horizonUrl.startsWith('https://')) throw new ConfigurationError('CONFIDENTIAL_HORIZON_URL must be https on testnet');
    personal = { funder: keys[0]!, registrar: keys[1]!, owner: keys[2]!, groupId, pool: process.env.CONFIDENTIAL_AUDITOR_POOL, rpcUrl: urls[0]!, horizonUrl };
  }
  const custody = testnetCustodyConfig(process.env, passphrase);
  return { enabled, passphrase, token, auditor, timelocks, underlyingAsset, stream, submit, source, providers, business, personal, custody,
    mirror, startLedger, firstDay, alerts, databaseUrl: required('DATABASE_URL'),
    feeFloor: BigInt(integer('CONFIDENTIAL_FEE_FLOOR', 10_000_000)),
    pollMs: integer('CONFIDENTIAL_POLL_MS', 1_000),
    confirmPollSeconds: integer('CONFIDENTIAL_CONFIRM_POLL_SECONDS', 1),
    archivePollMs: integer('CONFIDENTIAL_ARCHIVE_POLL_MS', 60_000),
    stallSeconds: integer('CONFIDENTIAL_STALL_SECONDS', 30),
    maxIndexerLag: integer('CONFIDENTIAL_MAX_INDEXER_LAG', 5),
    largeWithdrawal: BigInt(integer('CONFIDENTIAL_LARGE_WITHDRAWAL', 1_000_000_000)),
    queueMaxAge: integer('CONFIDENTIAL_QUEUE_MAX_AGE', 120),
    proofRejections: integer('CONFIDENTIAL_PROOF_REJECTIONS_PER_HOUR', 10),
    keeperBackupDir: process.env.CONFIDENTIAL_KEEPER_DIR,
    keeperMaxAge: integer('CONFIDENTIAL_KEEPER_MAX_AGE', 86_400),
    capWindow: integer('CONFIDENTIAL_CAP_WINDOW_SECONDS', 600),
    capPageCount: integer('CONFIDENTIAL_CAP_PAGE_COUNT', 5),
    surplusTolerance: BigInt(/^\d+$/.test(process.env.CONFIDENTIAL_SURPLUS_TOLERANCE ?? '0') ? process.env.CONFIDENTIAL_SURPLUS_TOLERANCE ?? '0' : '0'),
    drainLedgers: integer('CONFIDENTIAL_DRAIN_LEDGERS', 60),
    drainPercent: integer('CONFIDENTIAL_DRAIN_PERCENT', 20),
    deadmanMaxAge: integer('CONFIDENTIAL_DEADMAN_MAX_AGE', 120),
    deadmanRpcDown: integer('CONFIDENTIAL_DEADMAN_RPC_DOWN', 300),
  };
}

export function failureSite(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const raw = (error as unknown as { code?: unknown }).code;
  const code = typeof raw === 'string' ? `:${raw}` : '';
  const frame = (error.stack ?? '').split('\n').map((l) => /[\/](src|dist)[\/](.+?\.[jt]s:\d+)/.exec(l)?.[2]).find(Boolean) ?? 'unknown';
  return `${error.name}${code} at ${frame}`;
}

async function loop(component: Component, interval: number, signal: AbortSignal, alerts: AlertSink, step: () => Promise<unknown>): Promise<void> {
  let failing = false;
  while (!signal.aborted) {
    try {
      await step();
      failing = false;
    } catch (error) {
      if (!failing) {
        console.error(JSON.stringify({ rule: `${component}_loop_error`, error: failureSite(error) }));
        await alerts.fire({ rule: `${component}_loop_error`, severity: 'page', summary: 'A worker could not complete its iteration', metrics: {}, at: now() });
        failing = true;
      }
    }
    await delay(interval, undefined, { signal }).catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const cfg = setup();
  await Promise.all(cfg.providers.map((provider) => provider.checkNetwork()));
  const db = new Pool({ connectionString: cfg.databaseUrl, connectionTimeoutMillis: 5_000, statement_timeout: 15_000 });
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  const poolError = () => shutdown();
  db.on('error', poolError);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  let lock: PoolClient | undefined;
  let server: ReturnType<typeof submitServer> | undefined;
  let api: Server | undefined;
  let live: Pool | undefined;
  const workers: Promise<void>[] = [];
  try {
    lock = await db.connect();
    lock.on('error', poolError);
    for (const component of cfg.enabled) {
      const subject = component === 'relayer' ? `${cfg.passphrase}:${cfg.source}` : cfg.stream;
      const { rows } = await lock.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [`confidential:${component}:${subject}`]);
      if (!rows[0]?.acquired) throw new ConfigurationError(`A ${component} worker already holds its database lock`);
    }
    await lock.query('BEGIN');
    await lock.query("SELECT pg_advisory_xact_lock(hashtextextended('confidential:schema', 0))");
    await lock.query(SCHEMA);
    await lock.query(BUSINESS_SCHEMA);
    await lock.query(PERSONAL_SCHEMA);
    await lock.query('COMMIT');

    const rpc = new RpcPool(cfg.providers);
    const primary = cfg.providers[0]!;
    const indexer = new Indexer(db, primary, cfg.providers[1] ?? primary, cfg.alerts, {
      stream: cfg.stream, contracts: [cfg.token, cfg.auditor, ...cfg.timelocks],
      startLedger: cfg.startLedger, batchLedgers: 100, safetyLag: 0, now,
    });
    const launch = (component: Component, interval: number, step: () => Promise<unknown>) => {
      workers.push(loop(component, interval, stop.signal, cfg.alerts, step));
    };
    if (cfg.submit) {
      const relaySigner = await openSigner(cfg.submit.signer);
      const relayer = new Relayer(db, rpc, new SorobanTxFactory(relaySigner, cfg.passphrase), cfg.alerts, {
        ...DEFAULT_OPTIONS, owner: randomUUID(), source: relaySigner.account,
        allow: { [cfg.token]: PAYMENT_FUNCTIONS }, bound: BOUND_FUNCTIONS, quotaPerHour: { user: 30, business: 2_000 }, feeFloor: cfg.feeFloor, leaseSeconds: 90, pollSeconds: cfg.confirmPollSeconds, now,
      });
      server = submitServer(relayer, cfg.submit.bearer);
      const listener = server;
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(cfg.submit!.port, '127.0.0.1', resolve);
      });
      server.on('error', shutdown);
      launch('relayer', cfg.pollMs, () => relayer.drain(10));
    }
    if (cfg.business) {
      const b = cfg.business;
      live = new Pool({ connectionString: b.liveDatabaseUrl, connectionTimeoutMillis: 5_000, statement_timeout: 10_000, max: 5 });
      live.on('error', () => undefined);
      const directory = new PgLiveDirectory(live);
      if ((await directory.network()) === 'mainnet') throw new ConfigurationError('This service holds test money only and cannot use a mainnet database');
      const team = new Team(db, directory, { ...TEAM_DEFAULTS, now, appOrigin: b.appOrigin, anyAccount: payrollFunding() === 'treasury' });
      const refusing: TxFactory = {
        build: () => { throw new Error('submit only'); },
        sign: () => { throw new Error('submit only'); },
      };
      const submitter = new Relayer(db, rpc, refusing, cfg.alerts, {
        ...DEFAULT_OPTIONS, owner: randomUUID(), source: cfg.source ?? '', allow: { [cfg.token]: PAYMENT_FUNCTIONS },
        bound: BOUND_FUNCTIONS, quotaPerHour: { user: 30, business: 2_000 }, feeFloor: cfg.feeFloor, now,
      });
      let prover: BatchProver = NO_PROVER;
      const { initializeApp } = await import('firebase-admin/app');
      const { getAuth } = await import('firebase-admin/auth');
      const verifier = new FirebaseVerifier(getAuth(initializeApp({ projectId: b.projectId }, `confidential-${randomUUID()}`)) as unknown as FirebaseAuthLike);
      let personal: PersonalAccounts | undefined;
      if (cfg.personal) {
        const p = cfg.personal;
        if (p.pool) await importAuditorKeys(db, JSON.parse(readFileSync(p.pool, 'utf8')));
        const chain = new SorobanPersonalChain(new stellarRpc.Server(p.rpcUrl, { allowHttp: p.rpcUrl.startsWith('http:') }), cfg.passphrase, cfg.token, cfg.auditor,
          { funder: p.funder, registrar: p.registrar, owner: p.owner });
        personal = new PersonalAccounts(db, directory, chain, submitter, {
          ...PERSONAL_DEFAULTS, token: cfg.token, passphrase: cfg.passphrase, groupId: p.groupId, now,
          onActivated: async (uid) => { await live!.query('select bridge.wake_user_shields($1)', [uid]); },
        }, new PgRequestLedger(live), new PgPendingLedger(live), new PgWithdrawalLedger(live));
        const accounts = personal;
        launch('business', cfg.pollMs, () => accounts.provision());
        launch('business', cfg.pollMs, () => accounts.settleRequests());
        launch('business', cfg.pollMs, () => accounts.sweepPending());
        launch('business', cfg.pollMs, () => accounts.settleWithdrawals());
        const walletServer = new stellarRpc.Server(p.rpcUrl, { allowHttp: p.rpcUrl.startsWith('http:') });
        const walletAsset = await resolveWalletAsset(walletServer, cfg.passphrase, cfg.token, p.funder.publicKey());
        if (walletAsset.sac !== cfg.underlyingAsset) throw new ConfigurationError('Wallet asset does not match the manifest');
        const faucetSecret = process.env.CONFIDENTIAL_TESTNET_FAUCET_SECRET;
        const systemAccounts = [p.funder, p.registrar, p.owner].map((k) => k.publicKey());
        if (faucetSecret && /^S[A-Z2-7]{55}$/.test(faucetSecret)) systemAccounts.push(Keypair.fromSecret(faucetSecret).publicKey());
        const wallets = new StellarWallets(db, new SorobanWalletChain(walletServer, cfg.passphrase, p.funder, p.funder.publicKey()),
          { ...WALLET_DEFAULTS, token: cfg.token, passphrase: cfg.passphrase, asset: walletAsset, now, system: systemAccounts }, submitter, p.horizonUrl ? new HorizonFeed(p.horizonUrl) : null, true);
        launch('business', cfg.pollMs * 2, () => wallets.sweep());
        launch('business', cfg.pollMs * 5, () => wallets.incoming());
        launch('business', cfg.pollMs, () => wallets.settleShields());
        if (process.env.CONFIDENTIAL_TESTNET_FAUCET_SECRET) {
          let faucet: TestFaucet;
          try {
            faucet = new TestFaucet(db, chain, Keypair.fromSecret(process.env.CONFIDENTIAL_TESTNET_FAUCET_SECRET), cfg.passphrase, now);
          } catch (error) {
            throw new ConfigurationError(error instanceof FaucetRefused ? error.message : 'Invalid CONFIDENTIAL_TESTNET_FAUCET_SECRET');
          }
          launch('business', cfg.pollMs * 2, () => faucet.drain());
        }
        if (cfg.custody) {
          const server = new stellarRpc.Server(p.rpcUrl, { allowHttp: p.rpcUrl.startsWith('http:') });
          const keystore = await TestnetKeyStore.open(db, {
            passphrase: cfg.passphrase, wrapKeyFile: cfg.custody.wrapKeyFile, token: cfg.token, toolchain: cfg.custody.toolchain, chain, now,
            rpcPassphrase: async () => (await server.getNetwork()).passphrase,
          });
          prover = new CustodyBatchProver(keystore, chain, submitter, { pollMs: 2_000, timeoutMs: 180_000 });
          const treasuries = new TreasurySetup(db, keystore, chain, submitter, { groupId: p.groupId, allowanceLedgers: PERSONAL_DEFAULTS.allowanceLedgers, maxAttempts: 5, now });
          launch('business', cfg.pollMs * 5, () => treasuries.provision());
          launch('business', cfg.pollMs * 5, () => treasuries.recordDeposits());
          const shieldAsset = process.env.CONFIDENTIAL_SHIELD_ASSET;
          if (shieldAsset) {
            const custodySecret = process.env.CONFIDENTIAL_SHIELD_CUSTODY_SECRET;
            let shieldCustody: Keypair | null = null;
            if (custodySecret) {
              if (!/^S[A-Z2-7]{55}$/.test(custodySecret)) throw new ConfigurationError('CONFIDENTIAL_SHIELD_CUSTODY_SECRET is invalid');
              shieldCustody = Keypair.fromSecret(custodySecret);
              if ([p.funder, p.owner].some((k) => k.publicKey() === shieldCustody!.publicKey())) throw new ConfigurationError('The shield custody must be its own account');
            }
            const [assetCode, assetIssuer] = shieldAsset.split(':');
            if (assetCode !== 'USDC' || !assetIssuer || !/^G[A-Z2-7]{55}$/.test(assetIssuer)) throw new ConfigurationError('CONFIDENTIAL_SHIELD_ASSET is invalid');
            if (new Asset(assetCode, assetIssuer).contractId(cfg.passphrase) !== cfg.underlyingAsset) throw new ConfigurationError('CONFIDENTIAL_SHIELD_ASSET does not match the token');
            const unlabeled = process.env.CONFIDENTIAL_SHIELD_UNLABELED_ASSET ?? null;
            if (unlabeled !== null && !/^USDC:G[A-Z2-7]{55}$/.test(unlabeled)) throw new ConfigurationError('CONFIDENTIAL_SHIELD_UNLABELED_ASSET is invalid');
            const windowSeconds = Number(process.env.CONFIDENTIAL_SHIELD_WINDOW_SECONDS ?? 0);
            if (!Number.isInteger(windowSeconds) || windowSeconds < 0 || windowSeconds > 3_600) throw new ConfigurationError('CONFIDENTIAL_SHIELD_WINDOW_SECONDS is invalid');
            const jitterSeconds = Number(process.env.CONFIDENTIAL_SHIELD_JITTER_SECONDS ?? 0);
            if (!Number.isInteger(jitterSeconds) || jitterSeconds < 0 || jitterSeconds > 3_600) throw new ConfigurationError('CONFIDENTIAL_SHIELD_JITTER_SECONDS is invalid');
            await db.query(SHIELD_SCHEMA);
            const shielding = new DepositShielding(db, live, accounts, chain, keystore, submitter, shieldCustody, {
              ...SHIELD_DEFAULTS, groupId: p.groupId, allowanceLedgers: PERSONAL_DEFAULTS.allowanceLedgers, now, windowSeconds, jitterSeconds, asset: shieldAsset, unlabeledAsset: unlabeled, record: () => treasuries.recordDeposits(),
              custodyBalance: (holder) => chain.assetBalance(cfg.underlyingAsset, holder),
            });
            launch('business', cfg.pollMs * 2, () => shielding.run());
          }
        }
      }
      const confidentialRoutes = async (request: { businessId: string; callerUid: string; recipients: Array<{ reference: string; uid: string | null }> }) => {
        const uids = request.recipients.map((r) => r.uid).filter((u): u is string => Boolean(u));
        const active = uids.length
          ? new Set(
              (await db.query<{ uid: string }>("SELECT uid FROM personal_accounts WHERE uid = ANY($1::text[]) AND state = 'active'", [uids])).rows.map((r) => r.uid),
            )
          : new Set<string>();
        const others = uids.filter((uid) => !active.has(uid));
        const reachable = new Set(others.length ? await directory.privatePayoutRecipients(others).catch(() => []) : []);
        return request.recipients.map((r) => {
          if (r.uid && reachable.has(r.uid)) return { reference: r.reference, providerId: 'starknet-strk20', ready: true, reason: null };
          if (r.uid && active.has(r.uid)) return { reference: r.reference, providerId: 'stellar-confidential', ready: true, reason: null };
          return { reference: r.reference, providerId: null, ready: false, reason: 'recipient_setup' };
        });
      };
      const payroll = new Payroll(team, submitter, prover, cfg.alerts, { now, token: cfg.token, batchSize: 8, maxUnits: 10n ** 12n, funding: payrollFunding(), confidentialRoutes });
      if (b.port !== null) {
        const port = b.port;
        const yoga = buildYoga({ verifier, team, payroll, relayer: submitter, operations: b.operations, allowArbitraryOperations: b.allowArbitrary, appOrigin: b.appOrigin, deviceReports: process.env.CONFIDENTIAL_DEVICE_REPORTS === '1' && process.env.NODE_ENV !== 'production' });
        api = createServer(yoga);
        const apiListener = api;
        await new Promise<void>((resolve, reject) => {
          apiListener.once('error', reject);
          apiListener.listen(port, '127.0.0.1', resolve);
        });
        api.on('error', shutdown);
      }
      const handoff = new EmailHandoff(db, directory, cfg.alerts, { ...HANDOFF_DEFAULTS, now });
      const bindings = new RelayBindings(db, team, now);
      launch('business', cfg.pollMs * 5, () => handoff.drain());
      launch('business', cfg.pollMs * 5, () => bindings.sweep());
      const inbound = new CommerceTreasuryInbound(db, live, now);
      const proceeds = new CommerceProceeds(db, live, now);
      const fundings = new BusinessTreasuryService(team);
      launch('business', cfg.pollMs * 5, async () => {
        await proceeds.release();
        await inbound.run();
        await proceeds.refunds();
      });
      const deposits = new DepositTreasuryInbound(db, live, now);
      launch('business', cfg.pollMs * 5, () => deposits.run());
      launch('business', cfg.pollMs * 5, () => fundings.settlePendingFundings());
      launch('business', cfg.pollMs * 5, () => fundings.settleProcessingTransfers());
      const scheduled = new ScheduledPayrolls(db, payroll, now, cfg.alerts);
      launch('business', cfg.pollMs * 30, () => scheduled.run());
      launch('business', cfg.pollMs * 5, async () => {
        await payroll.executeDue();
        await payroll.reconcile();
      });
    }
    if (cfg.enabled.has('indexer')) {
      launch('indexer', cfg.pollMs, () => indexer.catchUp(10));
      const parties = new BatchParties(db);
      launch('indexer', cfg.pollMs, () => parties.catchUp(50));
      const failures = new FailureScanner(db, primary, cfg.providers[1] ?? primary, cfg.alerts, {
        stream: cfg.stream, contract: cfg.token, passphrase: cfg.passphrase, startLedger: cfg.startLedger, batchLedgers: 50, now,
      });
      launch('indexer', cfg.pollMs, () => failures.catchUp(10));
    }
    if (cfg.enabled.has('deadman')) {
      const deadman = new DeadMan(db, cfg.alerts, {
        tokenStream: cfg.stream, maxHeartbeatAgeSeconds: cfg.deadmanMaxAge, maxRpcDownSeconds: cfg.deadmanRpcDown, now,
      });
      launch('deadman', cfg.pollMs * 5, () => deadman.check());
    }
    if (cfg.enabled.has('monitor')) {
      const monitor = new Monitor(db, rpc, cfg.alerts, {
        token: cfg.token, auditor: cfg.auditor, timelocks: cfg.timelocks, underlyingAsset: cfg.underlyingAsset, tokenStream: cfg.stream,
        relayerAccounts: cfg.source ? [cfg.source] : [], relayerFeeFloor: cfg.feeFloor, largeWithdrawal: cfg.largeWithdrawal,
        maxIndexerLag: cfg.maxIndexerLag, stallSeconds: cfg.stallSeconds, relayerQueueMaxAgeSeconds: cfg.queueMaxAge,
        proofRejectionsPerHour: cfg.proofRejections, keeperBackupDir: cfg.keeperBackupDir, keeperMaxAgeSeconds: cfg.keeperMaxAge,
        capRejectionWindowSeconds: cfg.capWindow, capRejectionPageCount: cfg.capPageCount, reserveSurplusTolerance: cfg.surplusTolerance,
        drainLedgers: cfg.drainLedgers, drainPercent: cfg.drainPercent, now,
      });
      launch('monitor', cfg.pollMs, () => monitor.evaluate());
    }
    if (cfg.mirror) {
      const archive = new Archive(db, cfg.mirror, cfg.stream);
      let failing = false;
      launch('archive', cfg.archivePollMs, async () => {
        const { rows } = await db.query('SELECT ledger FROM index_cursor WHERE stream = $1', [cfg.stream]);
        if (rows[0]) {
          const indexed = await rpc.call((provider) => (provider as SorobanRpcProvider).ledgerAt(Number(rows[0].ledger)));
          await archive.seal(indexed.closeTime, cfg.firstDay);
        }
        const problems = await archive.verify();
        if (problems.length && !failing) {
          await cfg.alerts.fire({ rule: 'archive_integrity', severity: 'page', summary: 'Archive verification found inconsistencies', metrics: { problems: problems.length }, at: now() });
        }
        failing = problems.length > 0;
      });
    }
    await Promise.all(workers);
  } finally {
    shutdown();
    if (server?.listening) await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (api?.listening) await new Promise<void>((resolve) => api?.close(() => resolve()));
    await live?.end();
    await Promise.allSettled(workers);
    lock?.release(true);
    await db.end();
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
  }
}

void main().catch((error) => {
  console.error(error instanceof ConfigurationError ? error.message : 'Confidential service failed to start or stopped unexpectedly');
  process.exitCode = 1;
});
