import { Pool } from 'pg';
import { OneClickClient } from '@obiba/intents';
import { NearRpc } from '@obiba/near';
import { LiveSignerChain } from './chain';
import { loadSignerConfig, readSeed } from './config';
import { SignerKeys } from './keys';
import { signerServer } from './server';
import { TreasurySignerService } from './signer';
import { LiveQuoteStatusReader } from './status';
import { prepare } from './store';

async function main() {
  const cfg = loadSignerConfig();
  const pool = new Pool({ connectionString: cfg.DATABASE_URL, max: 10 });
  pool.on('error', (err) => process.stderr.write(`${JSON.stringify({ level: 'error', name: err.name })}\n`));
  await prepare(pool);
  const service = new TreasurySignerService(
    pool,
    new SignerKeys(readSeed(cfg.SIGNER_SEED_FILE), cfg.NEAR_NETWORK, cfg.TREASURY_CONTRACT),
    new LiveSignerChain(new NearRpc(cfg.NEAR_RPC_URLS), cfg.TREASURY_CONTRACT),
    new LiveQuoteStatusReader(new OneClickClient(cfg.ONECLICK_BASE_URL, cfg.ONECLICK_API_KEY)),
    {
      networkId: cfg.NEAR_NETWORK,
      treasury: cfg.TREASURY_CONTRACT,
      quoteKey: cfg.ONECLICK_QUOTE_KEY,
      allowedTokens: new Set(cfg.ALLOWED_TOKENS),
      maxLineFeeUnits: BigInt(cfg.MAX_LINE_FEE_UNITS),
      maxReturnFeeUnits: BigInt(cfg.MAX_RETURN_FEE_UNITS),
      maxShieldFeeUnits: BigInt(cfg.MAX_SHIELD_FEE_UNITS),
      maxConfidentialLossUnits: BigInt(cfg.MAX_CONFIDENTIAL_LOSS_UNITS),
      maxSlippageBps: cfg.MAX_SLIPPAGE_BPS,
      maxQuoteDeadlineMs: cfg.MAX_QUOTE_DEADLINE_MS,
    },
  );
  const server = signerServer(service, { token: cfg.SIGNER_TOKEN, readToken: cfg.SIGNER_READ_TOKEN });
  server.listen(cfg.PORT, '127.0.0.1', () => process.stdout.write(`${JSON.stringify(service.identity())}\n`));
  for (const s of ['SIGTERM', 'SIGINT'] as const) {
    process.once(s, () => server.close(() => void pool.end().then(() => process.exit(0))));
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : 'startup failed'}\n`);
  process.exit(1);
});
