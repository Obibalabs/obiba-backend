import { readFileSync } from 'node:fs';
import { Keypair, rpc as stellarRpc } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { BUSINESS_SCHEMA } from '../business/schema';
import { PERSONAL_SCHEMA } from '../personal/schema';
import { HorizonFeed, StellarWallets, WALLET_DEFAULTS } from '../personal/wallet';
import { SorobanWalletChain, resolveWalletAsset } from '../personal/wallet-chain';
import { SCHEMA } from '../schema';

class UsageError extends Error {}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new UsageError(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const rounds = Number(process.argv[2] ?? '20');
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 500) throw new UsageError('usage: wallet-backfill [rounds]');
  const manifest = JSON.parse(readFileSync(required('CONFIDENTIAL_MANIFEST'), 'utf8'));
  if (manifest.network !== 'testnet' && manifest.network !== 'local') throw new UsageError('Testnet or local only');
  const token: string = manifest.contracts.token;
  const rpcUrl = required('CONFIDENTIAL_RPC_PRIMARY');
  const server = new stellarRpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http:') });
  const passphrase = (await server.getNetwork()).passphrase;
  const funder = Keypair.fromSecret(required('CONFIDENTIAL_PERSONAL_FUNDER_SECRET'));
  const asset = await resolveWalletAsset(server, passphrase, token, funder.publicKey());
  if (manifest.config?.underlying_asset && asset.sac !== manifest.config.underlying_asset) throw new UsageError('Wallet asset does not match the manifest');
  const system = ['FUNDER', 'REGISTRAR', 'OWNER'].map((k) => process.env[`CONFIDENTIAL_PERSONAL_${k}_SECRET`]).filter((s): s is string => Boolean(s)).map((s) => Keypair.fromSecret(s).publicKey());
  const horizon = process.env.CONFIDENTIAL_HORIZON_URL ?? (manifest.network === 'testnet' ? 'https://horizon-testnet.stellar.org' : null);
  const now = () => Math.floor(Date.now() / 1000);
  const db = new Pool({ connectionString: required('DATABASE_URL'), connectionTimeoutMillis: 5_000 });
  try {
    await db.query(SCHEMA);
    await db.query(BUSINESS_SCHEMA);
    await db.query(PERSONAL_SCHEMA);
    const wallets = new StellarWallets(db, new SorobanWalletChain(server, passphrase, funder, funder.publicKey()),
      { ...WALLET_DEFAULTS, token, passphrase, asset, now, system }, null, horizon ? new HorizonFeed(horizon) : null, true);
    process.stdout.write(`asset ${asset.code}:${asset.issuer} sac ${asset.sac}\n`);
    process.stdout.write(`enrolled ${await wallets.enroll()}\n`);
    for (let i = 0; i < rounds; i++) {
      await db.query(
        "UPDATE wallet_usdc SET next_run_at = to_timestamp($1) WHERE state NOT IN ('verified', 'trustline_pending') OR (state = 'trustline_pending' AND reserve_hash IS NOT NULL)",
        [now()],
      );
      const touched = await wallets.sweep(50);
      if (touched === 0) break;
      await new Promise((r) => setTimeout(r, 3_000));
    }
    if (horizon) process.stdout.write(`incoming ${await wallets.incoming(500)}\n`);
    const { rows } = await db.query('SELECT state, coalesce(failure, \'-\') AS failure, count(*)::int AS n FROM wallet_usdc GROUP BY 1, 2 ORDER BY 1, 2');
    for (const r of rows) process.stdout.write(`${r.state} ${r.failure} ${r.n}\n`);
  } finally {
    await db.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof UsageError ? error.message : 'Backfill failed'}\n`);
  process.exitCode = 1;
});
