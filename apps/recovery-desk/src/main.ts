import { Pool } from 'pg';
import { NearRpc } from '@obiba/near';
import { LiveChain } from './chain';
import { loadDeskConfig, readSeed } from './config';
import { RecoveryDeskService } from './desk';
import { DeskKeys, Keyring } from './keys';
import { ResendSender, type MailSender } from './sender';
import { deskServer } from './server';
import { prepare } from './store';

const terminal: MailSender = {
  send: async (_to, m) => {
    process.stdout.write(`${m.subject}\n${m.text}\n`);
  },
};

async function main() {
  const cfg = loadDeskConfig();
  const pool = new Pool({ connectionString: cfg.DATABASE_URL, max: 10 });
  await prepare(pool);
  const sender = cfg.RESEND_API_KEY && cfg.MAIL_FROM ? new ResendSender(cfg.RESEND_API_KEY, cfg.MAIL_FROM) : terminal;
  const service = new RecoveryDeskService(pool, new Keyring(new DeskKeys(readSeed(cfg.DESK_SEED_FILE)), cfg.DESK_RETIRED_SEED_FILES.map((f) => new DeskKeys(readSeed(f)))), new LiveChain(new NearRpc(cfg.NEAR_RPC_URLS), cfg.STARKNET_RPC_URL ?? null), sender, {
    desk: cfg.DESK,
    network: cfg.NEAR_NETWORK,
    staff: cfg.RECOVERY_STAFF,
    hosts: { support: cfg.SUPPORT_HOST, security: cfg.SECURITY_HOST },
    stopUrl: cfg.STOP_URL,
    savings: cfg.STARKNET_RECOVERY_COUNCIL ? { chainId: cfg.STARKNET_CHAIN_ID!, council: cfg.STARKNET_RECOVERY_COUNCIL } : null,
    treasury: cfg.TREASURY_CONTRACT ?? null,
  });
  const server = deskServer(service, { origins: cfg.APP_ORIGINS, consoleToken: cfg.CONSOLE_TOKEN, trustProxy: cfg.TRUST_PROXY === 'on' });
  server.listen(cfg.PORT, '0.0.0.0', () => process.stdout.write(`${JSON.stringify(service.identity())}\n`));
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, () => server.close(() => void pool.end().then(() => process.exit(0))));
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : 'startup failed'}\n`);
  process.exit(1);
});
