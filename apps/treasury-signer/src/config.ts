import { readFileSync, statSync } from 'node:fs';
import { ONECLICK_OFFICIAL_URL, ONECLICK_QUOTE_KEY, TIDEPOOL_QUOTE_KEY, TIDEPOOL_URL } from '@obiba/intents';
import { z } from 'zod';

const csv = z.string().transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean));
const nearAccount = z.string().regex(/^(?:[a-z0-9_-]+\.)*[a-z0-9_-]+$/).min(2).max(64);
const ed25519Key = z.string().regex(/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,64}$/);
const uint = z.string().regex(/^(0|[1-9]\d{0,38})$/);

const Schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    PORT: z.coerce.number().int().min(1).max(65535).default(8096),
    HOST: z.enum(['127.0.0.1', '0.0.0.0']).default('127.0.0.1'),
    SIGNER_TOKEN: z.string().min(32),
    SIGNER_READ_TOKEN: z.string().min(32).optional(),
    SIGNER_SEED_FILE: z.string().min(1),
    DATABASE_URL: z.string().min(1),
    NEAR_NETWORK: z.enum(['mainnet', 'testnet', 'sandbox']),
    NEAR_RPC_URLS: csv.pipe(z.array(z.string().url()).min(1)),
    TREASURY_CONTRACT: nearAccount,
    ALLOWED_TOKENS: csv.pipe(z.array(nearAccount).min(1)),
    ONECLICK_BASE_URL: z.string().url().default(ONECLICK_OFFICIAL_URL),
    ONECLICK_API_KEY: z.string().min(1).optional(),
    ONECLICK_QUOTE_KEY: ed25519Key.default(ONECLICK_QUOTE_KEY),
    MAX_LINE_FEE_UNITS: uint.default('500000'),
    MAX_RETURN_FEE_UNITS: uint.default('500000'),
    MAX_SHIELD_FEE_UNITS: uint.default('0'),
    MAX_CONFIDENTIAL_LOSS_UNITS: uint.default('0'),
    MAX_SLIPPAGE_BPS: z.coerce.number().int().min(0).max(500).default(100),
    MAX_QUOTE_DEADLINE_MS: z.coerce.number().int().min(60_000).max(24 * 60 * 60_000).default(60 * 60_000),
    TRUST_PROXY: z.enum(['on', 'off']).default('off'),
  })
  .superRefine((c, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    const url = c.ONECLICK_BASE_URL.replace(/\/+$/, '');
    if (!/^https:\/\//.test(url) && !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) {
      fail('ONECLICK_BASE_URL must be https or local loopback');
    }
    if (c.SIGNER_READ_TOKEN === c.SIGNER_TOKEN) fail('SIGNER_READ_TOKEN must differ from SIGNER_TOKEN');
    if (c.NEAR_NETWORK === 'mainnet') {
      if (c.NODE_ENV !== 'production') fail('mainnet runs in production mode only');
      if (url !== ONECLICK_OFFICIAL_URL) fail('mainnet requires the official 1Click endpoint');
      if (c.ONECLICK_QUOTE_KEY !== ONECLICK_QUOTE_KEY) fail('mainnet requires the official 1Click quote key');
      if (c.TREASURY_CONTRACT.endsWith('.testnet') || c.TREASURY_CONTRACT.endsWith('.sandbox')) fail('treasury contract does not match mainnet');
      for (const token of c.ALLOWED_TOKENS) {
        if (token.endsWith('.testnet') || token.endsWith('.sandbox')) fail('allowed token does not match mainnet');
      }
    }
    if (c.NEAR_NETWORK === 'testnet') {
      if (url === TIDEPOOL_URL && c.ONECLICK_QUOTE_KEY !== TIDEPOOL_QUOTE_KEY) fail('Tidepool requires the Tidepool quote key');
      if (c.TREASURY_CONTRACT.endsWith('.near')) fail('treasury contract does not match testnet');
    }
    if (url === TIDEPOOL_URL && c.NEAR_NETWORK === 'mainnet') fail('Tidepool cannot serve mainnet');
  });

export type SignerConfig = z.infer<typeof Schema>;

export function loadSignerConfig(env: NodeJS.ProcessEnv = process.env): SignerConfig {
  const r = Schema.safeParse(env);
  if (!r.success) {
    throw new Error(`invalid configuration:\n- ${r.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('\n- ')}`);
  }
  return r.data;
}

export function readSeed(file: string): Buffer {
  if ((statSync(file).mode & 0o077) !== 0) throw new Error('the seed file must be readable by its owner only');
  const text = readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(text)) throw new Error('the seed file must hold 32 bytes in hex');
  return Buffer.from(text, 'hex');
}
