import { Pool } from 'pg';
import { linkLegacyBusinesses } from '../business/link';
import { BUSINESS_SCHEMA } from '../business/schema';

class UsageError extends Error {}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new UsageError(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== '--apply')) throw new UsageError('usage: link-businesses [--apply]');
  const confidential = new Pool({ connectionString: required('DATABASE_URL'), connectionTimeoutMillis: 5_000 });
  const live = new Pool({ connectionString: required('LIVE_ADMIN_DATABASE_URL'), connectionTimeoutMillis: 5_000 });
  try {
    await confidential.query(BUSINESS_SCHEMA);
    const report = await linkLegacyBusinesses(confidential, live, args.includes('--apply'));
    console.log(JSON.stringify(report, null, 2));
    if (report.unresolved.length) process.exitCode = 2;
  } finally {
    await Promise.all([confidential.end(), live.end()]);
  }
}

void main().catch((error) => {
  console.error(error instanceof UsageError ? error.message : 'link-businesses failed');
  process.exitCode = 1;
});
