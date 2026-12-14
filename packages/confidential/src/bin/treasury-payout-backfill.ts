import { Pool } from 'pg';
import { PgLiveDirectory } from '../business/identity';
import { backfillTreasuryPayouts } from '../business/treasury';

class UsageError extends Error {}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new UsageError(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== '--apply')) throw new UsageError('usage: treasury-payout-backfill [--apply]');
  const confidential = new Pool({ connectionString: required('DATABASE_URL'), connectionTimeoutMillis: 5_000 });
  const live = new Pool({ connectionString: required('CONFIDENTIAL_LIVE_DATABASE_URL'), connectionTimeoutMillis: 5_000 });
  try {
    const report = await backfillTreasuryPayouts(confidential, new PgLiveDirectory(live), args.includes('--apply'));
    console.log(JSON.stringify(report, null, 2));
    if (report.unresolved.length) process.exitCode = 2;
  } finally {
    await Promise.all([confidential.end(), live.end()]);
  }
}

void main().catch((error) => {
  console.error(error instanceof UsageError ? error.message : 'treasury-payout-backfill failed');
  process.exitCode = 1;
});
