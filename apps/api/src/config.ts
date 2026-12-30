import { z } from 'zod';
import { insecureDesk, parseRecoveryDesks, testRailProblem } from '@obiba/domain';
import { defaultNetworkSet, depositNetworkProblem, originProblem, type OriginAsset } from '@obiba/intents';

export const CANONICAL_MAINNET_USDC = '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const csv = z.string().transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean));

const Schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    NEAR_NETWORK: z.enum(['mainnet', 'testnet', 'sandbox']),
    NEAR_RPC_URLS: csv.pipe(z.array(z.string().url()).min(1)),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    IDP_PROJECT_ID: z.string().regex(/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/),
    CORS_ORIGINS: csv.pipe(z.array(z.string().url()).min(1)),
    TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(3).default(2),
    GRAPHQL_ALLOW_ARBITRARY: bool.default(false),
    PERSISTED_OPERATIONS_FILE: z.string().optional(),
    USDC_CONTRACT: z.string().min(2).max(64),
    USDC_LEGACY_CONTRACTS: csv.pipe(z.array(z.string().min(2).max(64)).max(3)).default([]),
    PAY_CONTRACT: z.string().min(2).max(64),
    PASSKEY_ACCOUNTS: z.enum(['off', 'on']).default('off'),
    RECOVERY_DESKS: z.string().transform(parseRecoveryDesks).optional(),
    GUARDIAN_BOX_KEY: z.string().regex(/^[A-Za-z0-9+/]{43}=$/).optional(),
    ACCOUNT_SUFFIX: z.string().regex(/^\.[a-z0-9.-]+$/),
    INVOICE_FEE_BPS: z.coerce.number().int().min(0).max(100),
    INVOICE_SIGNER: z.enum(['kms', 'local']),
    INVOICE_KMS_KEY: z.string().optional(),
    INVOICE_LOCAL_SEED_HEX: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    INVOICE_PUBLIC_KEY: z.string().regex(/^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/),
    FINANCIAL_PROOF_SIGNER: z.enum(['off', 'kms', 'local']).default('off'),
    FINANCIAL_PROOF_KMS_KEY: z.string().optional(),
    FINANCIAL_PROOF_LOCAL_SEED_HEX: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    FINANCIAL_PROOF_PUBLIC_KEY: z.string().regex(/^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/).optional(),
    FINANCIAL_PROOF_RETIRED_KEYS: csv.pipe(z.array(z.string().regex(/^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/)).max(5)).default([]),
    ONECLICK_BASE_URL: z.string().url().default('https://1click.chaindefuser.com'),
    ONECLICK_API_KEY: z.string().min(10).optional(),
    ONECLICK_QUOTE_PUBLIC_KEY: z.string().regex(/^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/).default('ed25519:reYaWhvwu8Jzo3WUM3zhn6VrhuMEF4eADL17qtRVifc'),
    ONECLICK_APP_FEE_BPS: z.coerce.number().int().min(0).max(300).default(0),
    ONECLICK_FEE_RECIPIENT: z.string().optional(),
    NEAR_CONFIDENTIAL_EARN_ENABLED: bool.default(false),
    NEAR_CONFIDENTIAL_SENDS_ENABLED: bool.default(false),
    BASE_RPC_PRIMARY_URL: z.string().url().default('https://mainnet.base.org'),
    BASE_RPC_SECONDARY_URL: z.string().url().default('https://base-rpc.publicnode.com'),
    BSC_RPC_URL: z.string().url().default('https://bsc-dataseed.binance.org'),
    DEPOSIT_ORIGINS: z.string().optional(),
    DEPOSIT_NETWORKS: z.enum(['mainnet', 'tidepool', 'none']).optional(),
    WITHDRAW_DESTINATIONS: z.string().optional(),
    INVOICE_CROSSCHAIN: bool.default(false),
    COMMERCE_WALLET_PAYMENTS: bool.default(false),
    APP_ORIGIN: z.string().url().optional(),
    BUSINESS_DATABASE_URL: z.string().min(1).optional(),
    BUSINESS_BRIDGE_DATABASE_URL: z.string().min(1).optional(),
    TREASURY_CONTRACT: z.string().regex(/^[a-z0-9._-]{2,64}$/).optional(),
    TREASURY_TOKEN: z.string().regex(/^[a-z0-9._-]{2,64}$/).optional(),
    TREASURY_SIGNER_URL: z.string().url().optional(),
    TREASURY_SIGNER_READ_TOKEN: z.string().min(32).optional(),
    NEAR_EXPLORER_URL: z.string().url().optional(),
    EXTRA_DISPOSABLE_DOMAINS: csv.default([]),
    SIGN_IN_PROVIDERS: csv.pipe(z.array(z.enum(['password', 'google.com'])).min(1)).default(['password', 'google.com']),
    RESERVED_EMAIL_DOMAINS: csv.default(['obibajk.com', 'obiba.app', 'obiba.near', 'obiba.com']),
    FX_PROVIDER: z.enum(['off', 'frankfurter']).default('off'),
    FX_URL: z.string().url().default('https://api.frankfurter.dev/v2/rates?base=USD&quotes=GHS,KES,NGN,ZAR,GBP,EUR,CAD,AUD,SGD,AED,UGX,RWF,TZS,XOF,EGP'),
    INTERNAL_TEST_BILLERS: z
      .string()
      .default('{}')
      .transform((v, ctx) => {
        try {
          const parsed = JSON.parse(v) as Record<string, unknown>;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object');
          for (const h of Object.values(parsed)) if (typeof h !== 'string' || !/^[a-z0-9_]{3,24}$/.test(h)) throw new Error('handle');
          return parsed as Record<string, string>;
        } catch {
          ctx.addIssue({ code: 'custom', message: 'INTERNAL_TEST_BILLERS must map a sandbox kind to a merchant @handle' });
          return z.NEVER;
        }
      }),
    INTERNAL_TEST_MAX_UNITS: z.string().regex(/^[1-9]\d{0,12}$/).transform(BigInt).default(2_000_000n),
    SANDBOX_GHS_PER_USD: z.string().regex(/^[1-9]\d{0,3}(\.\d{1,4})?$/).default('15.00'),
    SANDBOX_SETTLE_SECONDS: z.coerce.number().int().min(0).max(300).default(3),
    GUARDIAN_URL: z.string().url().optional(),
    GUARDIAN_AUDIENCE: z.string().url().optional(),
    GUARDIAN_LOCAL_SEED_HEX: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    GUARDIAN_DEV_TOKEN: z.string().min(24).optional(),
    STEP_UP_MAX_AGE_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
    RESEND_WEBHOOK_SECRET: z.string().regex(/^whsec_[A-Za-z0-9+/=]{16,}$/).optional(),
    SMS_WEBHOOK_SECRET: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/).optional(),
    SASUSYNC_BASE_URL: z.string().url().refine((u) => u.startsWith('https://')).default('https://sms.sasusync.com'),
    SASUSYNC_API_KEY: z.string().regex(/^[A-Za-z0-9_]{16,128}$/).optional(),
    SASUSYNC_SENDER_ID: z.string().regex(/^[A-Za-z0-9 ]{3,11}$/).optional(),
    TURNSTILE_SECRET_KEY: z.string().min(1).optional(),
    SKIP_OTP: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug']).default('info'),
    PRIVATE_BALANCE_DATABASE_URL: z.string().min(1).optional(),
    PRIVATE_BALANCE_BRIDGE_DATABASE_URL: z.string().min(1).optional(),
    PRIVATE_BALANCE_NETWORK: z.enum(['testnet', 'local']).optional(),
    PRIVATE_BALANCE_RPC_URL: z.string().url().optional(),
    PRIVATE_BALANCE_TOKEN: z.string().regex(/^C[A-Z2-7]{55}$/).optional(),
    PRIVATE_BALANCE_AUDITOR: z.string().regex(/^C[A-Z2-7]{55}$/).optional(),
    PRIVATE_BALANCE_GROUP: z.coerce.number().int().min(0).optional(),
    PRIVATE_BALANCE_VIEW_ACCOUNT: z.string().regex(/^G[A-Z2-7]{55}$/).optional(),
    STELLAR_HORIZON_URL: z.string().url().optional(),
    STELLAR_DEPOSIT_ROUTES: z.enum(['off', 'testnet', 'mainnet']).default('off'),
    STELLAR_USDC_ISSUER: z.string().regex(/^G[A-Z2-7]{55}$/).optional(),
    STELLAR_USDC_SAC: z.string().regex(/^C[A-Z2-7]{55}$/).optional(),
    STELLAR_ROUTING_USDC_ASSET: z.string().min(4).max(200).optional(),
    STELLAR_SETTLEMENT_CUSTODY_ADDRESS: z.string().regex(/^G[A-Z2-7]{55}$/).optional(),
    PRIVATE_MOVES_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    STARKNET_RPC_URL: z.string().url().optional(),
    STARKNET_CHAIN_ID: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_USDC_CONTRACT: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_ASSET_DECIMALS: z.coerce.number().int().min(6).max(18).optional(),
    STARKNET_TONGO_RATE: z.string().regex(/^[1-9]\d{0,30}$/).transform(BigInt).optional(),
    STARKNET_GATEWAY_CONTRACT: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_LEDGER_CONTRACT: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_VAULT_CONTRACT: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_PRIVACY_POOL_CONTRACT: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_COMPLIANCE_REGISTRY_CONTRACT: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_PERSONAL_CLASS_HASH: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_PERSONAL_SESSION_CLASS_HASH: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_BUSINESS_CLASS_HASH: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_REQUIRE_LOCKED_LEDGER: bool.optional(),
    STARKNET_FUNDER_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_ROUTING_USDC_ASSET: z.string().min(4).max(200).optional(),
    STRK20_AGENT_URL: z.string().url().optional(),
    STRK20_AGENT_TOKEN: z.string().min(32).max(256).optional(),
    STRK20_POOL_CONTRACT: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
  })
  .superRefine((c, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (Boolean(c.RECOVERY_DESKS) !== Boolean(c.GUARDIAN_BOX_KEY)) fail('RECOVERY_DESKS and GUARDIAN_BOX_KEY must be set together');
    if (c.NODE_ENV === 'production' && c.PASSKEY_ACCOUNTS === 'on' && !c.RECOVERY_DESKS) fail('passkey accounts need RECOVERY_DESKS in production');
    if (c.NEAR_NETWORK === 'mainnet' && c.NODE_ENV === 'production') {
      if (c.PASSKEY_ACCOUNTS !== 'on' || !c.RECOVERY_DESKS) fail('mainnet accounts must be recoverable: set PASSKEY_ACCOUNTS and RECOVERY_DESKS');
      if (c.RECOVERY_DESKS && insecureDesk(c.RECOVERY_DESKS)) fail('the recovery desks must use https');
    }
    if (c.STRK20_AGENT_URL && (!c.STRK20_AGENT_TOKEN || !c.STRK20_POOL_CONTRACT)) fail('STRK20 Private Savings needs its agent token and pool');
    if (c.STRK20_AGENT_URL && !/^https:|^http:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(c.STRK20_AGENT_URL)) fail('STRK20_AGENT_URL must be loopback or https');
    const priv = [c.PRIVATE_BALANCE_DATABASE_URL, c.PRIVATE_BALANCE_BRIDGE_DATABASE_URL, c.PRIVATE_BALANCE_NETWORK, c.PRIVATE_BALANCE_RPC_URL,
      c.PRIVATE_BALANCE_TOKEN, c.PRIVATE_BALANCE_AUDITOR, c.PRIVATE_BALANCE_GROUP, c.PRIVATE_BALANCE_VIEW_ACCOUNT];
    const treasury = [c.BUSINESS_DATABASE_URL, c.BUSINESS_BRIDGE_DATABASE_URL, c.TREASURY_CONTRACT, c.TREASURY_TOKEN, c.TREASURY_SIGNER_URL, c.TREASURY_SIGNER_READ_TOKEN];
    if (treasury.some(Boolean) && !treasury.every(Boolean)) fail('the business Treasury needs every BUSINESS_* and TREASURY_* setting');
    if (c.TREASURY_CONTRACT && c.PRIVATE_BALANCE_DATABASE_URL) fail('one database serves one business Treasury: choose TREASURY_* or PRIVATE_BALANCE_*');
    if (c.TREASURY_CONTRACT && c.PASSKEY_ACCOUNTS !== 'on') fail('the business Treasury needs PASSKEY_ACCOUNTS');
    if (c.TREASURY_TOKEN && c.TREASURY_TOKEN !== c.USDC_CONTRACT) fail('TREASURY_TOKEN must be the USDC contract');
    if (priv.some((v) => v !== undefined) && priv.some((v) => v === undefined)) fail('private balances need every PRIVATE_BALANCE_* setting');
    if (c.PRIVATE_BALANCE_NETWORK === 'testnet' && !c.PRIVATE_BALANCE_RPC_URL?.startsWith('https://')) fail('PRIVATE_BALANCE_RPC_URL must be https on testnet');
    if (c.NODE_ENV === 'production') {
      if (c.GRAPHQL_ALLOW_ARBITRARY) fail('production must only accept persisted GraphQL operations');
      if (!c.PERSISTED_OPERATIONS_FILE) fail('production requires PERSISTED_OPERATIONS_FILE');
      if (c.INVOICE_SIGNER !== 'kms') fail('production must sign invoices with Cloud KMS');
      if (c.FINANCIAL_PROOF_SIGNER === 'local') fail('production must sign financial proofs with Cloud KMS');
      if (c.CORS_ORIGINS.some((o) => !o.startsWith('https://'))) fail('production CORS origins must be https');
      if (c.NEAR_NETWORK === 'sandbox') fail('production cannot run against the sandbox network');
      if (c.LOG_LEVEL === 'debug') fail('debug logging is not allowed in production');
      if (!c.GUARDIAN_URL || !c.GUARDIAN_AUDIENCE) fail('production requires the guardian service');
      if (c.GUARDIAN_LOCAL_SEED_HEX) fail('production must not hold a guardian key');
      if ((c.DEPOSIT_NETWORKS ?? defaultNetworkSet(c.NEAR_NETWORK)) !== 'tidepool' && c.ONECLICK_QUOTE_PUBLIC_KEY !== 'ed25519:reYaWhvwu8Jzo3WUM3zhn6VrhuMEF4eADL17qtRVifc') fail('production must verify quotes against the real 1Click key');
      if (!c.ONECLICK_BASE_URL.startsWith('https://')) fail('1Click must be reached over https');
      if (!c.APP_ORIGIN?.startsWith('https://')) fail('production requires an https APP_ORIGIN for payment links');
      if (!c.FX_URL.startsWith('https://')) fail('FX_URL must be https');
    }
    if (c.SKIP_OTP && c.NEAR_NETWORK === 'mainnet') fail('SKIP_OTP is not allowed on mainnet');
    if (c.NEAR_NETWORK === 'mainnet' && c.USDC_CONTRACT !== CANONICAL_MAINNET_USDC) fail('mainnet must use canonical USDC');
    if (c.NEAR_NETWORK !== 'mainnet' && c.USDC_CONTRACT === CANONICAL_MAINNET_USDC) fail('non-mainnet must not use mainnet USDC');
    if (c.NEAR_NETWORK === 'mainnet' && c.USDC_LEGACY_CONTRACTS.length > 0) fail('mainnet accepts canonical USDC only');
    if (c.USDC_LEGACY_CONTRACTS.includes(c.USDC_CONTRACT) || c.USDC_LEGACY_CONTRACTS.includes(CANONICAL_MAINNET_USDC)) fail('USDC_LEGACY_CONTRACTS must not repeat the primary or mainnet USDC');
    if (c.GUARDIAN_LOCAL_SEED_HEX && c.NEAR_NETWORK === 'mainnet') fail('mainnet must not hold a guardian key');
    if (c.GUARDIAN_DEV_TOKEN && (c.NODE_ENV === 'production' || c.NEAR_NETWORK === 'mainnet')) fail('GUARDIAN_DEV_TOKEN is for local development only');
    if (c.ONECLICK_APP_FEE_BPS > 0 && !c.ONECLICK_FEE_RECIPIENT) fail('ONECLICK_FEE_RECIPIENT is required when charging an app fee');
    if (c.INVOICE_SIGNER === 'kms' && !c.INVOICE_KMS_KEY) fail('INVOICE_KMS_KEY is required for kms signer');
    if (c.INVOICE_SIGNER === 'local' && !c.INVOICE_LOCAL_SEED_HEX) fail('INVOICE_LOCAL_SEED_HEX is required for local signer');
    if (c.FINANCIAL_PROOF_SIGNER !== 'off') {
      if (!c.FINANCIAL_PROOF_PUBLIC_KEY) fail('FINANCIAL_PROOF_PUBLIC_KEY is required to sign financial proofs');
      if (c.FINANCIAL_PROOF_PUBLIC_KEY === c.INVOICE_PUBLIC_KEY) fail('financial proofs need their own signing key');
      if (c.FINANCIAL_PROOF_SIGNER === 'kms' && !c.FINANCIAL_PROOF_KMS_KEY) fail('FINANCIAL_PROOF_KMS_KEY is required for the kms signer');
      if (c.FINANCIAL_PROOF_SIGNER === 'local' && !c.FINANCIAL_PROOF_LOCAL_SEED_HEX) fail('FINANCIAL_PROOF_LOCAL_SEED_HEX is required for the local signer');
    }
    const set = c.DEPOSIT_NETWORKS ?? defaultNetworkSet(c.NEAR_NETWORK);
    const depositProblem = depositNetworkProblem(set, {
      production: c.NODE_ENV === 'production',
      nearNetwork: c.NEAR_NETWORK,
      oneclickUrl: c.ONECLICK_BASE_URL,
      quoteKey: c.ONECLICK_QUOTE_PUBLIC_KEY,
      usdcContract: c.USDC_CONTRACT,
      stellarSettlementConfigured: Boolean(c.STELLAR_SETTLEMENT_CUSTODY_ADDRESS ?? c.PRIVATE_BALANCE_VIEW_ACCOUNT),
    });
    if (depositProblem) fail(depositProblem);
    if (c.DEPOSIT_ORIGINS) {
      if (c.NODE_ENV === 'production') fail('DEPOSIT_ORIGINS overrides are for local testing only');
      try {
        const custom = JSON.parse(c.DEPOSIT_ORIGINS) as OriginAsset[];
        if (!Array.isArray(custom)) throw new Error('not a list');
        for (const o of custom) if (originProblem(o)) fail(`DEPOSIT_ORIGINS entry ${String(o?.key)} is invalid (${originProblem(o)})`);
      } catch {
        fail('DEPOSIT_ORIGINS must be a JSON list of deposit origins');
      }
    }
  })
  .transform((c) => ({ ...c, DEPOSIT_NETWORKS: c.DEPOSIT_NETWORKS ?? defaultNetworkSet(c.NEAR_NETWORK) }));

export type AppConfig = z.infer<typeof Schema>;

export function appOrigin(config: AppConfig): string {
  return (config.APP_ORIGIN ?? config.CORS_ORIGINS[0]!).replace(/\/$/, '');
}

export function explorerAccountUrl(config: AppConfig, accountId: string): string | null {
  const base = config.NEAR_EXPLORER_URL ?? (config.NEAR_NETWORK === 'mainnet' ? 'https://nearblocks.io' : config.NEAR_NETWORK === 'testnet' ? 'https://testnet.nearblocks.io' : null);
  return base ? `${base.replace(/\/$/, '')}/address/${accountId}` : null;
}

export function explorerTxUrl(config: AppConfig, txHash: string | null): string | null {
  if (!txHash) return null;
  const base = config.NEAR_EXPLORER_URL ?? (config.NEAR_NETWORK === 'mainnet' ? 'https://nearblocks.io' : config.NEAR_NETWORK === 'testnet' ? 'https://testnet.nearblocks.io' : null);
  return base ? `${base.replace(/\/$/, '')}/txns/${txHash}` : null;
}

const CHAIN_TX_EXPLORERS: Record<string, string> = {
  ethereum: 'https://etherscan.io/tx/',
  'ethereum-sepolia': 'https://sepolia.etherscan.io/tx/',
  base: 'https://basescan.org/tx/',
  'base-sepolia': 'https://sepolia.basescan.org/tx/',
  arbitrum: 'https://arbiscan.io/tx/',
  'arbitrum-sepolia': 'https://sepolia.arbiscan.io/tx/',
  bsc: 'https://bscscan.com/tx/',
  'bsc-testnet': 'https://testnet.bscscan.com/tx/',
  'aurora-testnet': 'https://explorer.testnet.aurora.dev/tx/',
  stellar: 'https://stellar.expert/explorer/public/tx/',
  'stellar-testnet': 'https://stellar.expert/explorer/testnet/tx/',
  solana: 'https://explorer.solana.com/tx/',
  tron: 'https://tronscan.org/#/transaction/',
  'bitcoin-testnet': 'https://mempool.space/testnet4/tx/',
  'sui-testnet': 'https://suiscan.xyz/testnet/tx/',
  'xrp-testnet': 'https://testnet.xrpl.org/transactions/',
};

export function chainTxUrl(config: AppConfig, network: string | null | undefined, txHash: string | null | undefined): string | null {
  if (!txHash || !/^[0-9A-Za-z]{16,128}$/.test(txHash)) return null;
  const n = (network ?? '').toLowerCase();
  if (!n || n === 'near' || n === 'near-testnet' || n === 'near-mainnet') return explorerTxUrl(config, txHash);
  if (n === 'solana-devnet') return `https://explorer.solana.com/tx/${txHash}?cluster=devnet`;
  const base = CHAIN_TX_EXPLORERS[n];
  return base ? `${base}${txHash}` : null;
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const mixed = testRailProblem(env);
  if (mixed) throw new ConfigError(`invalid configuration:\n- ${mixed}`);
  const parsed = Schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`);
    throw new ConfigError(`invalid configuration:\n- ${problems.join('\n- ')}`);
  }
  return parsed.data;
}

export const APP_CONFIG = Symbol('APP_CONFIG');
