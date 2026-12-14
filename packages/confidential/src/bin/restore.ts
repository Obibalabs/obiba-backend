import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { Archive, FileMirror, GcsMirror, metadataToken, type ArchiveMirror } from '../archive';
import { SCHEMA } from '../schema';

class UsageError extends Error {}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new UsageError(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const [firstDay, expected] = process.argv.slice(2);
  if (!firstDay || !/^\d{4}-\d{2}-\d{2}$/.test(firstDay) || (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected))) {
    throw new UsageError('usage: restore <first-day YYYY-MM-DD> [expected-chain-hash]');
  }
  const manifest = JSON.parse(readFileSync(required('CONFIDENTIAL_MANIFEST'), 'utf8'));
  if (manifest.network !== 'local' && manifest.network !== 'testnet') throw new UsageError('Manifest network must be local or testnet');
  const stream = `${manifest.network}-${manifest.contracts.token}`;
  const bucket = process.env.CONFIDENTIAL_ARCHIVE_GCS_BUCKET;
  const token = process.env.CONFIDENTIAL_GCS_ACCESS_TOKEN;
  const mirror: ArchiveMirror = bucket
    ? new GcsMirror(bucket, token ? async () => token : metadataToken(), process.env.CONFIDENTIAL_ARCHIVE_GCS_PREFIX ?? `${manifest.network}/`)
    : new FileMirror(required('CONFIDENTIAL_ARCHIVE_DIR'));
  const db = new Pool({ connectionString: required('DATABASE_URL'), connectionTimeoutMillis: 5_000 });
  try {
    await db.query(SCHEMA);
    const archive = new Archive(db, mirror, stream);
    const restored = await archive.restore(firstDay, expected);
    const problems = await archive.verify();
    console.log(JSON.stringify({ ...restored, verifyProblems: problems.length }));
    if (problems.length) process.exitCode = 1;
  } finally {
    await db.end();
  }
}

void main().catch((error) => {
  console.error(error instanceof UsageError ? error.message : `restore failed: ${(error as Error).message}`);
  process.exitCode = 1;
});
