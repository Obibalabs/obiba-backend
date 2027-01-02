import { readFileSync, statSync } from 'node:fs';
import { DESKS, parseRecoveryStaff } from '@obiba/domain';
import { z } from 'zod';

const csv = z.string().transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean));
const host = z.string().regex(/^[a-z0-9.-]{3,190}$/);
const felt = z.string().regex(/^0x[0-9a-fA-F]{1,64}$/);

const Schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    PORT: z.coerce.number().int().min(1).max(65535).default(8095),
    DESK: z.enum(DESKS),
    RECOVERY_STAFF: z.string().transform(parseRecoveryStaff),
    SUPPORT_HOST: host,
    SECURITY_HOST: host,
    STOP_URL: z.string().url(),
    DESK_SEED_FILE: z.string().min(1),
    DESK_RETIRED_SEED_FILES: csv.default([]),
    DATABASE_URL: z.string().min(1),
    NEAR_NETWORK: z.enum(['mainnet', 'testnet', 'sandbox']),
    NEAR_RPC_URLS: csv.pipe(z.array(z.string().url()).min(1)),
    APP_ORIGINS: csv.pipe(z.array(z.string().url()).min(1)),
    STARKNET_RPC_URL: z.string().url().optional(),
    STARKNET_CHAIN_ID: felt.optional(),
    STARKNET_RECOVERY_COUNCIL: felt.optional(),
    TREASURY_CONTRACT: z.string().regex(/^[a-z0-9._-]{2,64}$/).optional(),
    CONSOLE_TOKEN: z.string().min(32),
    RESEND_API_KEY: z.string().min(8).optional(),
    MAIL_FROM: z.string().min(3).optional(),
    TRUST_PROXY: z.enum(['on', 'off']).default('off'),
  })
  .superRefine((c, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (c.SUPPORT_HOST === c.SECURITY_HOST) fail('each desk needs its own host');
    const savings = [c.STARKNET_RPC_URL, c.STARKNET_CHAIN_ID, c.STARKNET_RECOVERY_COUNCIL];
    if (savings.some(Boolean) && !savings.every(Boolean)) fail('the Starknet settings go together');
    if (c.NODE_ENV === 'production' && !c.STOP_URL.startsWith('https://')) fail('STOP_URL must be https');
    if (c.NODE_ENV === 'production' && (!c.RESEND_API_KEY || !c.MAIL_FROM)) fail('production needs its own mail sender');
    if (c.NEAR_NETWORK === 'mainnet' && c.NODE_ENV !== 'production') fail('mainnet runs in production mode only');
  });

export type DeskConfig = z.infer<typeof Schema>;

export function loadDeskConfig(env: NodeJS.ProcessEnv = process.env): DeskConfig {
  const r = Schema.safeParse(env);
  if (!r.success) throw new Error(`invalid configuration:\n- ${r.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('\n- ')}`);
  return r.data;
}

export function readSeed(file: string): Buffer {
  if ((statSync(file).mode & 0o077) !== 0) throw new Error('the seed file must be readable by its owner only');
  const text = readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(text)) throw new Error('the seed file must hold 32 bytes in hex');
  return Buffer.from(text, 'hex');
}
