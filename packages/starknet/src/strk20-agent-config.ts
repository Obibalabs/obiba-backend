import type { Strk20SponsorLimits } from './strk20-sponsor';
import type { Pool } from 'pg';
import { normalizeHex } from './assets';
import { STRK20_PINS } from './strk20-compat';
import { strk20Felt, type Strk20GasBounds } from './strk20-invoke';
import { strk20KmsKeyName } from './strk20-kms';
import { isOfficialStrk20PoolAddress, strk20Pool, type Strk20Pool } from './strk20-pool';
import type { Strk20ScreeningBackend } from './strk20-screener';

const loopbackHosts = new Set(['127.0.0.1', '::1', 'localhost']);
const FELT_LIMIT = (1n << 251n) + (17n << 192n) + 1n;
const ADDRESS_LIMIT = (1n << 251n) - 256n;

export type Strk20AgentEnvironment = Record<string, string | undefined>;

export type Strk20AgentConfig = {
  host: string;
  port: number;
  token: string;
  keyTtlMs: number;
  approvalTimeoutMs: number;
  viewingKeyStoreSecret: string | null;
  viewingKeyKmsKey: string | null;
  viewingKeyKmsCredentials: string | null;
  keyStoreDatabaseUrl: string | null;
  role: 'full' | 'discovery';
  databaseUrl: string;
  network: 'starknet-sepolia';
  rpcUrls: [string, string];
  proverEndpoint: string;
  proverToken: string;
  compilerEndpoint: string;
  compilerToken: string;
  compilerTrustedHosts: string[];
  sdkDirectory: string;
  accountClassHash: string;
  sessionClassHash: string | null;
  pool: Strk20Pool;
  poolStartBlock: number;
  screeningKey: string;
  screeningMaxAgeSeconds: number;
  prover: { release: string; gitSha: string; circuitRevision: string };
  bounds: Strk20GasBounds;
  gasPriceFactor: number;
  gasPriceRefreshMs: number;
  proofBlockWaitMs: number;
  proofBlockPollMs: number;
  gasSponsor: { address: string; keyFile: string; limits: Strk20SponsorLimits } | null;
  payroll: { address: string; classHash: string; keyFile: string; viewingKeyFile: string } | null;
};

function invalid(name: string): never {
  throw new Error(`Invalid STRK20 agent configuration (${name})`);
}

function text(env: Strk20AgentEnvironment, name: string): string {
  const value = env[name];
  if (typeof value !== 'string' || value.trim() === '') invalid(name);
  return value.trim();
}

function integer(env: Strk20AgentEnvironment, name: string, min: number, max: number, fallback?: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    if (fallback === undefined) invalid(name);
    return fallback;
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(name);
  return value;
}

function felt(env: Strk20AgentEnvironment, name: string, limit: bigint): string {
  const value = text(env, name);
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(value) || BigInt(value) === 0n || BigInt(value) >= limit) invalid(name);
  return normalizeHex(value);
}

function agentRole(env: Strk20AgentEnvironment): 'full' | 'discovery' {
  const value = env.STRK20_AGENT_ROLE?.trim() || 'full';
  if (value !== 'full' && value !== 'discovery') invalid('STRK20_AGENT_ROLE');
  return value;
}

function kek(env: Strk20AgentEnvironment, name: string): string {
  const value = text(env, name);
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value) || Buffer.from(value, 'base64').length !== 32) invalid(name);
  return value;
}

function kmsKey(env: Strk20AgentEnvironment, name: string): string | null {
  const value = env[name];
  if (value === undefined || value === null || value.trim() === '') return null;
  try {
    return strk20KmsKeyName(value);
  } catch {
    return invalid(name);
  }
}

function credentialsPath(env: Strk20AgentEnvironment, name: string): string | null {
  const value = env[name];
  if (value === undefined || value === null || value.trim() === '') return null;
  const path = value.trim();
  if (!/^\/[A-Za-z0-9._\-/]{1,255}$/.test(path) || path.includes('..')) return invalid(name);
  return path;
}

function strk(env: Strk20AgentEnvironment, name: string, fallback: number): bigint {
  return BigInt(integer(env, name, 0, 1_000_000, fallback)) * 10n ** 18n;
}

function gasSponsor(env: Strk20AgentEnvironment): Strk20AgentConfig['gasSponsor'] {
  const keyFile = credentialsPath(env, 'STRK20_GAS_SPONSOR_KEY_FILE');
  if (keyFile === null) {
    if (env.STRK20_GAS_SPONSOR_ADDRESS?.trim()) invalid('STRK20_GAS_SPONSOR_KEY_FILE');
    return null;
  }
  return {
    address: felt(env, 'STRK20_GAS_SPONSOR_ADDRESS', ADDRESS_LIMIT),
    keyFile,
    limits: {
      perOperationFri: strk(env, 'STRK20_GAS_SPONSOR_PER_OPERATION_STRK', 14),
      perAccountDailyFri: strk(env, 'STRK20_GAS_SPONSOR_PER_ACCOUNT_DAILY_STRK', 28),
      totalDailyFri: strk(env, 'STRK20_GAS_SPONSOR_DAILY_STRK', 280),
      reserveFri: strk(env, 'STRK20_GAS_SPONSOR_RESERVE_STRK', 20),
    },
  };
}

function payrollPayer(env: Strk20AgentEnvironment): Strk20AgentConfig['payroll'] {
  const names = ['STRK20_PAYROLL_ADDRESS', 'STRK20_PAYROLL_CLASS_HASH', 'STRK20_PAYROLL_KEY_FILE', 'STRK20_PAYROLL_VIEWING_KEY_FILE'];
  if (names.every((name) => !env[name]?.trim())) return null;
  const keyFile = credentialsPath(env, names[2]!) ?? invalid(names[2]!);
  const viewingKeyFile = credentialsPath(env, names[3]!) ?? invalid(names[3]!);
  if (keyFile === viewingKeyFile) invalid(names[3]!);
  return { address: felt(env, names[0]!, ADDRESS_LIMIT), classHash: felt(env, names[1]!, FELT_LIMIT), keyFile, viewingKeyFile };
}

function endpoint(env: Strk20AgentEnvironment, name: string, value = text(env, name)): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalid(name);
  }
  const onLoopback = loopbackHosts.has(url.hostname) || url.hostname === '[::1]';
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && onLoopback)) ||
      url.username || url.password || url.search || url.hash) invalid(name);
  return url.toString();
}

function gasBound(env: Strk20AgentEnvironment, resource: string, amountFallback: string): { max_amount: string; max_price_per_unit: string } {
  const amount = env[`STRK20_${resource}_MAX_AMOUNT`]?.trim() || amountFallback;
  const price = text(env, `STRK20_${resource}_MAX_PRICE`);
  for (const value of [amount, price]) {
    if (!/^0x[0-9a-fA-F]{1,16}$/.test(value) || BigInt(value) === 0n) invalid(`STRK20_${resource}_MAX_PRICE`);
  }
  return { max_amount: strk20Felt(amount, 1n << 64n), max_price_per_unit: strk20Felt(price, 1n << 128n) };
}

export function readStrk20AgentConfig(env: Strk20AgentEnvironment = process.env): Strk20AgentConfig {
  const host = env.STRK20_AGENT_HOST?.trim() || '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '::1') invalid('STRK20_AGENT_HOST');
  const token = text(env, 'STRK20_AGENT_TOKEN');
  if (token.length < 32 || token.length > 256) invalid('STRK20_AGENT_TOKEN');
  const pool = strk20Pool(felt(env, 'STRK20_POOL_CONTRACT', ADDRESS_LIMIT), felt(env, 'STRK20_POOL_CLASS_HASH', FELT_LIMIT));
  if (isOfficialStrk20PoolAddress(pool.address)) invalid('STRK20_POOL_CONTRACT');
  const primary = endpoint(env, 'STARKNET_RPC_URL');
  const witness = endpoint(env, 'STRK20_WITNESS_RPC_URL');
  if (new URL(primary).origin === new URL(witness).origin) invalid('STRK20_WITNESS_RPC_URL');
  const compiler = endpoint(env, 'STRK20_COMPILER_URL', env.STRK20_COMPILER_URL?.trim() || primary);
  const trusted = (env.STRK20_COMPILER_TRUSTED_HOSTS?.trim() || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
  const compilerHost = new URL(compiler).hostname;
  if (!loopbackHosts.has(compilerHost) && !trusted.includes(compilerHost.toLowerCase())) invalid('STRK20_COMPILER_TRUSTED_HOSTS');
  const proverRelease = text(env, 'STRK20_PROVER_RELEASE');
  const proverGitSha = text(env, 'STRK20_PROVER_GIT_SHA');
  const proverCircuitRevision = text(env, 'STRK20_PROVER_CIRCUIT_REVISION');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(proverRelease)) invalid('STRK20_PROVER_RELEASE');
  if (!/^[0-9a-f]{8,40}$/.test(proverGitSha)) invalid('STRK20_PROVER_GIT_SHA');
  if (!/^[0-9a-f]{40}$/.test(proverCircuitRevision)) invalid('STRK20_PROVER_CIRCUIT_REVISION');
  const bounds: Strk20GasBounds = {
    l1_gas: gasBound(env, 'L1_GAS', '0x800'),
    l1_data_gas: gasBound(env, 'L1_DATA_GAS', '0x2000'),
    l2_gas: gasBound(env, 'L2_GAS', '0x9896800'),
  };
  if (BigInt(bounds.l2_gas.max_amount) < 100_000_000n) invalid('STRK20_L2_GAS_MAX_AMOUNT');
  const viewingKeyKmsKey = kmsKey(env, 'STRK20_VIEWING_KEY_KMS_KEY');
  const viewingKeyKmsCredentials = credentialsPath(env, 'STRK20_VIEWING_KEY_KMS_CREDENTIALS');
  const keyStoreDatabaseUrl = env.STRK20_KEY_STORE_DATABASE_URL?.trim() || null;
  if (viewingKeyKmsKey === null && viewingKeyKmsCredentials !== null) invalid('STRK20_VIEWING_KEY_KMS_KEY');
  return {
    host,
    port: integer(env, 'STRK20_AGENT_PORT', 1_024, 65_535),
    token,
    keyTtlMs: integer(env, 'STRK20_AGENT_KEY_TTL_MS', 60_000, 3_600_000, 300_000),
    approvalTimeoutMs: integer(env, 'STRK20_AGENT_APPROVAL_TIMEOUT_MS', 30_000, 600_000, 120_000),
    viewingKeyStoreSecret: viewingKeyKmsKey === null ? kek(env, 'STRK20_VIEWING_KEY_KEK') : null,
    viewingKeyKmsKey,
    viewingKeyKmsCredentials,
    keyStoreDatabaseUrl,
    role: agentRole(env),
    databaseUrl: text(env, 'DATABASE_URL'),
    network: 'starknet-sepolia',
    rpcUrls: [primary, witness],
    proverEndpoint: endpoint(env, 'STRK20_PROVER_URL'),
    proverToken: text(env, 'STRK20_PROVER_TOKEN'),
    compilerEndpoint: compiler,
    compilerToken: text(env, 'STRK20_COMPILER_TOKEN'),
    compilerTrustedHosts: trusted,
    sdkDirectory: text(env, 'STRK20_SDK_DIR'),
    accountClassHash: felt(env, 'STARKNET_PERSONAL_CLASS_HASH', FELT_LIMIT),
    sessionClassHash: env.STARKNET_PERSONAL_SESSION_CLASS_HASH
      ? felt(env, 'STARKNET_PERSONAL_SESSION_CLASS_HASH', FELT_LIMIT) : null,
    pool,
    poolStartBlock: integer(env, 'STRK20_POOL_START_BLOCK', 1, Number.MAX_SAFE_INTEGER),
    screeningKey: felt(env, 'STRK20_SCREENER_KEY', FELT_LIMIT),
    screeningMaxAgeSeconds: integer(env, 'STRK20_SCREENING_MAX_AGE_SECONDS', 60, 3_600, 300),
    prover: { release: proverRelease, gitSha: proverGitSha, circuitRevision: proverCircuitRevision },
    bounds,
    gasPriceFactor: integer(env, 'STRK20_GAS_PRICE_FACTOR', 1, 20, 3),
    gasPriceRefreshMs: integer(env, 'STRK20_GAS_PRICE_REFRESH_MS', 15_000, 600_000, 60_000),
    proofBlockWaitMs: integer(env, 'STRK20_PROOF_BLOCK_WAIT_MS', 30_000, 900_000, 180_000),
    proofBlockPollMs: integer(env, 'STRK20_PROOF_BLOCK_POLL_MS', 5_000, 60_000, 15_000),
    gasSponsor: gasSponsor(env),
    payroll: agentRole(env) === 'full' ? payrollPayer(env) : null,
  };
}

export function strk20AgentPinMismatches(config: Strk20AgentConfig): string[] {
  const mismatches: string[] = [];
  if (config.prover.release !== STRK20_PINS.proverRelease) mismatches.push('prover.release');
  if (!STRK20_PINS.proverGitSha.startsWith(config.prover.gitSha) &&
      !config.prover.gitSha.startsWith(STRK20_PINS.proverGitSha)) mismatches.push('prover.gitSha');
  if (config.prover.circuitRevision !== STRK20_PINS.proverCircuitRevision) mismatches.push('prover.circuitRevision');
  return mismatches;
}

export function createStrk20ScreeningBackend(db: Pool): Strk20ScreeningBackend {
  return {
    async review(request) {
      const { rows } = await db.query<{ ok: boolean }>(
        `select (gateway_admitted and can_shielded_fund and not frozen) as ok
           from starknet.accounts
          where smart_account_address = $1 and account_class in ('PERSONAL', 'PAYROLL') and asset_contract = $2`,
        [normalizeHex(request.depositor), normalizeHex(request.asset)],
      );
      return rows.length === 1 && rows[0].ok === true;
    },
  };
}
