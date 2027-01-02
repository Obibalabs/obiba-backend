import { z } from 'zod';
import { insecureDesk, parseRecoveryDesks, parseTokenSpecs, testRailProblem } from '@obiba/domain';
import { isOfficialStrk20PoolAddress } from '@obiba/starknet-service';
import { defaultNetworkSet, depositNetworkProblem, originsFor, walletOrigins } from '@obiba/intents';

const csv = z.string().transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean));
const yocto = z.string().regex(/^[1-9]\d{0,30}$/).transform(BigInt);
const account = z.string().regex(/^[a-z0-9._-]{2,64}$/);
const pk = z.string().regex(/^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/);
const MAX_ACCOUNT_FLOAT_YOCTO = 10n ** 21n;

function rpcMap(name: string) {
  return z
    .string()
    .default('{}')
    .transform((v, ctx) => {
      try {
        const parsed = JSON.parse(v) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        return Object.fromEntries(Object.entries(parsed).map(([k, u]) => [k, z.string().url().parse(u)]));
      } catch {
        ctx.addIssue({ code: 'custom', message: `${name} must be a JSON object of network to https URL` });
        return z.NEVER;
      }
    });
}

const recoveryDesks = z.string().transform(parseRecoveryDesks);

const Schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    NEAR_NETWORK: z.enum(['mainnet', 'testnet', 'sandbox']),
    NEAR_RPC_URLS: csv.pipe(z.array(z.string().url()).min(1)),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    FACTORY_ACCOUNT: account,
    RELAYER_ACCOUNT: account,
    PAY_CONTRACT: account,
    TOKENS: z.string().transform(parseTokenSpecs),
    GUARDIAN_PUBLIC_KEY: pk,
    ACCOUNT_FUNDING_YOCTO: yocto,
    DEVICE_ALLOWANCE_YOCTO: yocto,
    STORAGE_DEPOSIT_YOCTO: yocto,
    PASSKEY_ACCOUNTS: z.enum(['off', 'on']).default('off'),
    PASSKEY_RP_ID: z.string().regex(/^[a-z0-9.-]{4,253}$/).optional(),
    RECOVERY_DESKS: recoveryDesks.optional(),
    GOVERNANCE_CONTRACT: account.optional(),
    TREASURY_CONTRACT: account.optional(),
    TREASURY_TOKEN: account.optional(),
    TREASURY_SIGNER_URL: z.string().url().optional(),
    TREASURY_SIGNER_TOKEN: z.string().min(32).optional(),
    TREASURY_SIGNER_AUDIENCE: z.string().url().optional(),
    SECURITY_ALERT_EMAILS: z
      .string()
      .default('')
      .transform((v) => v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
      .pipe(z.array(z.string().email()).max(10)),
    SECURITY_MIN_NEAR: z.coerce.number().min(0.05).max(1000).default(0.5),
    SECURITY_CONTRACT_MIN_NEAR: z.coerce.number().min(0.005).max(1000).default(0.03),
    SECURITY_ALERT_PHONES: z
      .string()
      .default('')
      .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
      .pipe(z.array(z.string().regex(/^\+[1-9]\d{7,14}$/)).max(5)),
    SASUSYNC_BASE_URL: z.string().url().refine((u) => u.startsWith('https://')).default('https://sms.sasusync.com'),
    SASUSYNC_API_KEY: z.string().regex(/^[A-Za-z0-9_]{16,128}$/).optional(),
    SASUSYNC_SENDER_ID: z.string().regex(/^[A-Za-z0-9 ]{3,11}$/).optional(),
    TREASURY_RUNS_INTERVAL_MS: z.coerce.number().int().min(1_000).max(60_000).default(3_000),
    ACCOUNT_DAILY_LIMIT_USD: z.coerce.number().int().min(0).max(100_000).default(0),
    ACCOUNT_CODE_HASH: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{43,44}$/).optional(),
    ACCOUNT_WASM_PATH: z.string().optional(),
    DAILY_PROVISION_CAP: z.coerce.number().int().min(1).max(10_000).default(50),
    MAX_RELAYS_PER_USER_PER_DAY: z.coerce.number().int().min(1).max(1_000).default(100),
    MAX_RELAY_GAS_TGAS: z.coerce.number().int().min(10).max(300).default(200),
    ONECLICK_BASE_URL: z.string().url().default('https://1click.chaindefuser.com'),
    ONECLICK_API_KEY: z.string().min(10).optional(),
    INTENTS_TX_SENDER: account.default('intents.near'),
    WITHDRAW_DESTINATIONS: z.string().optional(),
    SANDBOX_SETTLE_SECONDS: z.coerce.number().int().min(0).max(300).default(3),
    MAIL_MODE: z.enum(['log', 'gmail', 'resend']).default('log'),
    RESEND_API_KEY: z.string().regex(/^re_[A-Za-z0-9_]{10,}$/).optional(),
    MAIL_FROM: z.string().regex(/^[^<>\r\n]{1,60} <[^@\s<>]+@[^@\s<>]+>$/).default('Obiba <no-reply@auth.obibajk.finance>'),
    MAIL_REPLY_TO: z.string().email().default('hello@obibajk.com'),
    MAIL_ASSET_ORIGIN: z.string().url().optional(),
    MAIL_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(2),
    MAIL_RATE_PER_SECOND: z.coerce.number().int().min(1).max(100).default(2),
    IDP_PROJECT_ID: z.string().regex(/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/).optional(),
    MAIL_LOG_BODY: z.enum(['on', 'off']).default('off'),
    MAIL_SENDER: z.string().email().optional(),
    MAIL_SERVICE_ACCOUNT: z.string().email().optional(),
    APP_ORIGIN: z.string().url().default('https://app.obiba.example'),
    EVM_RPC_URLS: rpcMap('EVM_RPC_URLS'),
    EVM_VERIFY_RPC_URLS: rpcMap('EVM_VERIFY_RPC_URLS'),
    SOLANA_RPC_URL: z.string().url().optional(),
    STELLAR_HORIZON_URL: z.string().url().optional(),
    STELLAR_DEPOSIT_ROUTES: z.enum(['off', 'testnet', 'mainnet']).default('off'),
    STELLAR_DEPOSIT_ROUTES_INTERVAL_MS: z.coerce.number().int().min(3_000).max(300_000).default(4_000),
    STELLAR_SETTLEMENT_CUSTODY_ADDRESS: z.string().regex(/^G[A-Z2-7]{55}$/).optional(),
    STELLAR_USDC_ISSUER: z.string().regex(/^G[A-Z2-7]{55}$/).optional(),
    STELLAR_WITHDRAW_RPC_URL: z.string().url().optional(),
    STELLAR_WITHDRAW_NETWORK: z.enum(['testnet', 'mainnet']).optional(),
    STELLAR_WITHDRAW_ASSET: z.string().regex(/^USDC:G[A-Z2-7]{55}$/).optional(),
    STELLAR_WITHDRAW_ROUTE_ASSET: z.string().regex(/^USDC:G[A-Z2-7]{55}$/).optional(),
    STELLAR_WITHDRAW_SIGNER_SECRET: z.string().regex(/^S[A-Z2-7]{55}$/).optional(),
    STELLAR_WITHDRAW_SOURCE_SECRET: z.string().regex(/^S[A-Z2-7]{55}$/).optional(),
    WITHDRAWAL_CONSOLIDATION: z.enum(['off', 'on']).default('off'),
    STELLAR_WITHDRAW_INTERVAL_MS: z.coerce.number().int().min(2_000).max(300_000).default(2_000),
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
    STARKNET_FUNDER_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_RELAYER_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_RELAYER_KEY_FILE: z.string().min(1).optional(),
    STARKNET_RELAYER_CREDENTIAL_NAME: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/).default('starknet_relayer_key'),
    STARKNET_RELAYER_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_DEPOSIT_SCAN_FROM_BLOCK: z.coerce.number().int().nonnegative().optional(),
    STARKNET_PROVISIONING_CLASS_HASH: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_RECOVERY_COUNCIL: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    GUARDIAN_URL: z.string().url().optional(),
    GUARDIAN_AUDIENCE: z.string().url().optional(),
    GUARDIAN_DEV_TOKEN: z.string().min(24).optional(),
    GUARDIAN_STARK_KEY: z.string().regex(/^0x[0-9a-f]{1,64}$/).optional(),
    STARKNET_ADMISSION_CONTRACT: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_ADMISSION_SPONSOR_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STARKNET_ADMISSION_SPONSOR_KEY_FILE: z.string().min(1).optional(),
    STARKNET_INTERVAL_MS: z.coerce.number().int().min(2_000).max(300_000).default(8_000),
    STRK20_AGENT_URL: z.string().url().optional(),
    STRK20_AGENT_TOKEN: z.string().min(32).max(256).optional(),
    STRK20_DISCOVERY_AGENT_URL: z.string().url().optional(),
    STRK20_DISCOVERY_AGENT_TOKEN: z.string().min(32).max(256).optional(),
    STRK20_POOL_CONTRACT: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STRK20_POOL_CLASS_HASH: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STRK20_POOL_START_BLOCK: z.coerce.number().int().min(1).optional(),
    STRK20_WITNESS_RPC_URL: z.string().url().optional(),
    STRK20_PROVER_URL: z.string().url().optional(),
    STRK20_PROVER_RELEASE: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
    STRK20_PROVER_GIT_SHA: z.string().regex(/^[0-9a-f]{8,40}$/).optional(),
    STRK20_PROVER_CIRCUIT_REVISION: z.string().regex(/^[0-9a-f]{40}$/).optional(),
    STRK20_PAYROLL_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STRK20_PAYROLL_PUBLIC_KEY: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).optional(),
    STRK20_INTERVAL_MS: z.coerce.number().int().min(5_000).max(300_000).default(30_000),
    STELLAR_ROUTING_USDC_ASSET: z.string().min(4).max(200).optional(),
    ONECLICK_QUOTE_PUBLIC_KEY: z.string().min(10).optional(),
    DEPOSIT_NETWORKS: z.enum(['mainnet', 'tidepool', 'none']).optional(),
    SIGNER: z.enum(['kms', 'local']),
    FACTORY_KMS_KEY: z.string().optional(),
    RELAYER_KMS_KEY: z.string().optional(),
    FACTORY_SEED_HEX: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    RELAYER_SEED_HEX: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug']).default('info'),
    ACCOUNT_WATCH: z.enum(['on', 'off']).default('on'),
    TX_INDEX_URL: z.string().url().optional(),
    WATCH_INTERVAL_MS: z.coerce.number().int().min(1_000).max(300_000).default(5_000),
    WATCH_BATCH: z.coerce.number().int().min(1).max(100).default(10),
    WATCH_MAX_CALLS_PER_MINUTE: z.coerce.number().int().min(1).max(1_000).default(60),
  })
  .superRefine((c, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (c.NODE_ENV === 'production' && c.SIGNER !== 'kms') fail('production must sign with Cloud KMS');
    if (c.SIGNER === 'kms' && (!c.FACTORY_KMS_KEY || !c.RELAYER_KMS_KEY)) fail('KMS key names are required');
    if (c.SIGNER === 'local' && (!c.FACTORY_SEED_HEX || !c.RELAYER_SEED_HEX)) fail('local seeds are required');
    if (c.FACTORY_SEED_HEX && c.FACTORY_SEED_HEX === c.RELAYER_SEED_HEX) fail('factory and relayer keys must differ');
    if (c.PASSKEY_ACCOUNTS === 'on' && (!c.PASSKEY_RP_ID || !c.RECOVERY_DESKS || !c.GOVERNANCE_CONTRACT)) fail('PASSKEY_RP_ID, RECOVERY_DESKS and GOVERNANCE_CONTRACT are required for passkey accounts');
    if (c.NEAR_NETWORK === 'mainnet' && c.NODE_ENV === 'production') {
      if (c.PASSKEY_ACCOUNTS !== 'on') fail('mainnet accounts must be recoverable: set PASSKEY_ACCOUNTS');
      if (c.RECOVERY_DESKS && insecureDesk(c.RECOVERY_DESKS)) fail('the recovery desks must use https');
    }
    if (c.RECOVERY_DESKS?.some((v) => v.publicKey === c.GUARDIAN_PUBLIC_KEY)) fail('the recovery desks cannot share a key with the guardian');
    const treasury = [c.TREASURY_CONTRACT, c.TREASURY_TOKEN, c.TREASURY_SIGNER_URL, c.TREASURY_SIGNER_TOKEN];
    if (treasury.some(Boolean) && !treasury.every(Boolean)) fail('TREASURY_CONTRACT, TREASURY_TOKEN, TREASURY_SIGNER_URL and TREASURY_SIGNER_TOKEN go together');
    if (c.SECURITY_ALERT_PHONES.length > 0 && (!c.SASUSYNC_API_KEY || !c.SASUSYNC_SENDER_ID)) fail('SECURITY_ALERT_PHONES needs SASUSYNC_API_KEY and SASUSYNC_SENDER_ID');
    if (c.TREASURY_SIGNER_URL && new URL(c.TREASURY_SIGNER_URL).hostname.endsWith('.run.app') && !c.TREASURY_SIGNER_AUDIENCE) fail('TREASURY_SIGNER_AUDIENCE is required for a signer on Cloud Run');
    if (c.NEAR_NETWORK === 'mainnet' && (!c.GOVERNANCE_CONTRACT || c.SECURITY_ALERT_EMAILS.length === 0)) fail('GOVERNANCE_CONTRACT and SECURITY_ALERT_EMAILS are required on mainnet');
    if (c.NEAR_NETWORK === 'mainnet' && c.TREASURY_CONTRACT && (!c.RECOVERY_DESKS || !c.GUARDIAN_URL || !c.GUARDIAN_AUDIENCE)) fail('the Treasury needs RECOVERY_DESKS, GUARDIAN_URL and GUARDIAN_AUDIENCE on mainnet');
    if (c.TREASURY_CONTRACT && !c.ONECLICK_QUOTE_PUBLIC_KEY) fail('ONECLICK_QUOTE_PUBLIC_KEY is required for the Treasury');
    if (c.TREASURY_SIGNER_URL && !/^https:\/\//.test(c.TREASURY_SIGNER_URL) && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(c.TREASURY_SIGNER_URL)) fail('TREASURY_SIGNER_URL must be https or local');
    if (c.NEAR_NETWORK === 'mainnet' && [c.TREASURY_CONTRACT, c.TREASURY_TOKEN].some((v) => v && /\.(testnet|sandbox)$/.test(v))) fail('the Treasury contract does not match mainnet');
    if (!c.ACCOUNT_CODE_HASH && !c.ACCOUNT_WASM_PATH) fail('ACCOUNT_CODE_HASH or ACCOUNT_WASM_PATH is required');
    if (c.NEAR_NETWORK === 'mainnet' && !c.ACCOUNT_CODE_HASH) fail('mainnet accounts must reference the immutable global contract hash');
    if (c.ACCOUNT_FUNDING_YOCTO > MAX_ACCOUNT_FLOAT_YOCTO) fail('accounts are zero-balance; ACCOUNT_FUNDING_YOCTO is only the 1-yocto float for token calls');
    if (c.FACTORY_ACCOUNT === c.RELAYER_ACCOUNT) fail('factory and relayer must be different accounts');
    if (c.NODE_ENV === 'production' && c.MAIL_MODE === 'log') fail('production must send recovery notifications by email');
    if (c.MAIL_MODE === 'resend' && !c.RESEND_API_KEY) fail('RESEND_API_KEY is required for resend');
    if (c.MAIL_MODE === 'resend' && !c.IDP_PROJECT_ID) fail('IDP_PROJECT_ID is required for resend so password reset links can be issued');
    if (c.NODE_ENV === 'production' && c.MAIL_MODE === 'resend' && (!c.APP_ORIGIN.startsWith('https://') || c.APP_ORIGIN.includes('.example'))) fail('APP_ORIGIN must be the live https origin when sending customer email');
    if (c.MAIL_MODE === 'gmail' && (!c.MAIL_SENDER || !c.MAIL_SERVICE_ACCOUNT)) fail('MAIL_SENDER and MAIL_SERVICE_ACCOUNT are required for gmail');
    if (c.NODE_ENV === 'production' && c.TX_INDEX_URL && !c.TX_INDEX_URL.startsWith('https://')) fail('TX_INDEX_URL must be https');
    if (c.NODE_ENV === 'production' && [...Object.values(c.EVM_RPC_URLS), ...Object.values(c.EVM_VERIFY_RPC_URLS)].some((u) => !u.startsWith('https://'))) fail('EVM RPC URLs must be https in production');
    const set = c.DEPOSIT_NETWORKS ?? defaultNetworkSet(c.NEAR_NETWORK);
    if (c.SOLANA_RPC_URL && c.NODE_ENV === 'production' && !c.SOLANA_RPC_URL.startsWith('https://')) fail('SOLANA_RPC_URL must be https');
    const problem = depositNetworkProblem(set, { production: c.NODE_ENV === 'production', nearNetwork: c.NEAR_NETWORK, oneclickUrl: c.ONECLICK_BASE_URL });
    if (problem) fail(problem);
    for (const o of walletOrigins(originsFor(set))) if (!c.EVM_RPC_URLS[o.network]) fail(`EVM_RPC_URLS needs a ${o.network} RPC to watch deposits`);
    const withdraw = [c.STELLAR_WITHDRAW_RPC_URL, c.STELLAR_WITHDRAW_NETWORK, c.STELLAR_WITHDRAW_ASSET, c.STELLAR_WITHDRAW_SIGNER_SECRET, c.STELLAR_WITHDRAW_SOURCE_SECRET];
    if (withdraw.some(Boolean) && !withdraw.every(Boolean)) fail('Stellar withdrawals need RPC URL, network, asset, signer and source together');
    if (c.STELLAR_WITHDRAW_SIGNER_SECRET && c.STELLAR_WITHDRAW_SIGNER_SECRET === c.STELLAR_WITHDRAW_SOURCE_SECRET) fail('Stellar withdrawals need a separate source account so they never share a sequence with shielding');
    if (c.WITHDRAWAL_CONSOLIDATION === 'on' && (!c.STELLAR_WITHDRAW_NETWORK || !c.STARKNET_FUNDER_ADDRESS || !c.ONECLICK_QUOTE_PUBLIC_KEY)) fail('Withdrawal consolidation needs Stellar and Starknet payouts and a quote key');
    if (c.STELLAR_WITHDRAW_NETWORK === 'mainnet' && c.NEAR_NETWORK !== 'mainnet') fail('Stellar mainnet withdrawals need a mainnet deployment');
    if (c.STELLAR_WITHDRAW_RPC_URL && c.NODE_ENV === 'production' && !c.STELLAR_WITHDRAW_RPC_URL.startsWith('https://')) fail('STELLAR_WITHDRAW_RPC_URL must be https');
    if (c.STELLAR_DEPOSIT_ROUTES !== 'off' && (!c.STELLAR_HORIZON_URL || !c.STELLAR_SETTLEMENT_CUSTODY_ADDRESS || !c.STELLAR_USDC_ISSUER)) fail('Stellar deposit routes need STELLAR_HORIZON_URL, STELLAR_SETTLEMENT_CUSTODY_ADDRESS and STELLAR_USDC_ISSUER');
    if (c.STELLAR_DEPOSIT_ROUTES === 'mainnet' && c.NEAR_NETWORK !== 'mainnet') fail('Stellar mainnet deposit routes need a mainnet deployment');
    if (c.STELLAR_DEPOSIT_ROUTES !== 'off' && c.NODE_ENV === 'production' && !c.STELLAR_HORIZON_URL!.startsWith('https://')) fail('STELLAR_HORIZON_URL must be https');
    if (c.NODE_ENV === 'production' && c.STARKNET_RELAYER_PRIVATE_KEY && !c.STARKNET_RELAYER_KEY_FILE) fail('production Starknet relayer must load its key from a credential or key file');
    if (c.STARKNET_RPC_URL && c.NODE_ENV === 'production' && !c.STARKNET_RPC_URL.startsWith('https://')) fail('STARKNET_RPC_URL must be https');
    if (c.STARKNET_CHAIN_ID && c.STARKNET_CHAIN_ID.toLowerCase() === '0x534e5f4d41494e' && c.NEAR_NETWORK !== 'mainnet') fail('Starknet mainnet chain ID needs a mainnet deployment');
    if (c.STARKNET_PROVISIONING_CLASS_HASH && (
      c.NEAR_NETWORK !== 'testnet' || (c.STARKNET_CHAIN_ID && c.STARKNET_CHAIN_ID.toLowerCase() !== '0x534e5f5345504f4c4941') ||
      !c.APP_ORIGIN.startsWith('https://') || new URL(c.APP_ORIGIN).hostname.endsWith('.example')
    )) fail('Starknet provisioning requires testnet and the passkey origin');
    if (c.STARKNET_RECOVERY_COUNCIL && (!c.RECOVERY_DESKS || !c.STARKNET_PROVISIONING_CLASS_HASH || !c.GUARDIAN_URL || !c.GUARDIAN_STARK_KEY || (!c.GUARDIAN_AUDIENCE && !c.GUARDIAN_DEV_TOKEN))) {
      fail('Savings recovery needs the recovery desks, account provisioning and the guardian');
    }
    if (c.GUARDIAN_DEV_TOKEN && c.NODE_ENV === 'production') fail('GUARDIAN_DEV_TOKEN is for local development only');
    if (c.PASSKEY_ACCOUNTS === 'on' && c.STARKNET_PROVISIONING_CLASS_HASH && !c.STARKNET_RECOVERY_COUNCIL) fail('passkey accounts need recoverable Savings: set STARKNET_RECOVERY_COUNCIL');
    if (c.STARKNET_ADMISSION_CONTRACT && (!c.STARKNET_PROVISIONING_CLASS_HASH ||
      !c.STARKNET_ADMISSION_SPONSOR_ADDRESS || !c.STARKNET_ADMISSION_SPONSOR_KEY_FILE)) {
      fail('Starknet admission requires account provisioning and a dedicated sponsor');
    }
    if (c.STRK20_AGENT_URL && (!c.STRK20_AGENT_TOKEN || !c.STRK20_POOL_CONTRACT || !c.STRK20_POOL_CLASS_HASH ||
      !c.STRK20_WITNESS_RPC_URL || !c.STRK20_PROVER_URL || !c.STRK20_PROVER_RELEASE || !c.STRK20_PROVER_GIT_SHA ||
      !c.STRK20_PROVER_CIRCUIT_REVISION || !c.STARKNET_RPC_URL)) {
      fail('STRK20 Private Savings needs its agent token, pool, witness RPC and pinned prover identity');
    }
    if (Boolean(c.STRK20_PAYROLL_ADDRESS) !== Boolean(c.STRK20_PAYROLL_PUBLIC_KEY) ||
        (c.STRK20_PAYROLL_ADDRESS && (!c.STRK20_AGENT_URL || !c.STARKNET_FUNDER_ADDRESS || BigInt(c.STRK20_PAYROLL_ADDRESS) === BigInt(c.STARKNET_FUNDER_ADDRESS)))) {
      fail('STRK20_PAYROLL_ADDRESS needs its public key, the agent and a separate funder');
    }
    if (isOfficialStrk20PoolAddress(c.STRK20_POOL_CONTRACT)) {
      fail('STRK20_POOL_CONTRACT must be our own pool');
    }
    if (c.STRK20_AGENT_URL && (c.NEAR_NETWORK !== 'testnet' ||
      (c.STARKNET_CHAIN_ID && c.STARKNET_CHAIN_ID.toLowerCase() !== '0x534e5f5345504f4c4941'))) {
      fail('STRK20 Private Savings is Starknet Sepolia only');
    }
    if (c.STRK20_AGENT_URL && !/^https:|^http:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(c.STRK20_AGENT_URL)) {
      fail('STRK20_AGENT_URL must be loopback or https');
    }
  })
  .transform((c) => ({ ...c, DEPOSIT_NETWORKS: c.DEPOSIT_NETWORKS ?? defaultNetworkSet(c.NEAR_NETWORK) }));

export type WorkerConfig = z.infer<typeof Schema>;

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const mixed = testRailProblem(env);
  if (mixed) throw new Error(`invalid configuration:\n- ${mixed}`);
  const r = Schema.safeParse(env);
  if (!r.success) throw new Error(`invalid configuration:\n- ${r.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('\n- ')}`);
  return r.data;
}
