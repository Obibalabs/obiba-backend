import { Pool } from 'pg';
import { auditRecovery, RECOVERY_GAPS, type RecoveryGap } from './recovery-audit';

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const readOnly = { options: '-c default_transaction_read_only=on' };
  const pool = new Pool({ connectionString: url, ...readOnly });
  const confidential = process.env.CONFIDENTIAL_DATABASE_URL ? new Pool({ connectionString: process.env.CONFIDENTIAL_DATABASE_URL, ...readOnly }) : null;
  try {
    const accounts = await auditRecovery(pool, process.env.STARKNET_RECOVERY_COUNCIL ?? null, confidential);
    const counts = new Map<RecoveryGap, number>();
    for (const a of accounts) for (const gap of a.gaps) counts.set(gap, (counts.get(gap) ?? 0) + 1);
    const lines = [`${accounts.length} accounts, ${accounts.filter((a) => a.gaps.length === 0).length} fully recoverable`];
    for (const [gap, n] of counts) lines.push(`${n} ${gap}: ${RECOVERY_GAPS[gap]}`);
    if (!confidential) lines.push('Confidential was not checked: set CONFIDENTIAL_DATABASE_URL');
    if (process.argv.includes('--accounts')) lines.push(...accounts.filter((a) => a.gaps.length > 0).map((a) => `${a.account} ${a.gaps.join(' ')}`));
    process.stdout.write(`${lines.join('\n')}\n`);
  } finally {
    await pool.end();
    await confidential?.end();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : 'failed'}\n`);
  process.exitCode = 1;
});
