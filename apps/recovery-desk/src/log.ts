import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { verifyEd25519 } from '@obiba/domain';
import type { DeskKeys } from './keys';

const START = '0'.repeat(64);
const LOCK = 731_204;

interface Entry {
  seq: string;
  at: Date;
  account: string | null;
  kind: string;
  detail: Record<string, string>;
  prev: string;
  hash: string;
  signature: string;
}

const entryHash = (e: Pick<Entry, 'seq' | 'at' | 'account' | 'kind' | 'detail' | 'prev'>) =>
  createHash('sha256')
    .update(JSON.stringify(['obiba-desk-log/v1', e.seq, e.at.toISOString(), e.account, e.kind, Object.entries(e.detail).sort(([a], [b]) => (a < b ? -1 : 1)), e.prev]))
    .digest();

export async function record(c: PoolClient, keys: DeskKeys, now: number, kind: string, account: string | null, detail: Record<string, string> = {}): Promise<void> {
  await c.query('select pg_advisory_xact_lock($1)', [LOCK]);
  const last = (await c.query<{ seq: string; hash: string }>('select seq::text, hash from log order by log.seq desc limit 1')).rows[0];
  const entry = { seq: (BigInt(last?.seq ?? '0') + 1n).toString(), at: new Date(now), account, kind, detail, prev: last?.hash ?? START };
  const hash = entryHash(entry);
  await c.query('insert into log(seq, at, account, kind, detail, prev, hash, signature) values ($1, $2, $3, $4, $5, $6, $7, $8)', [
    entry.seq, entry.at, account, kind, JSON.stringify(detail), entry.prev, hash.toString('hex'), keys.sign(hash),
  ]);
}

export async function brokenAt(pool: Pool, publicKeys: readonly string[]): Promise<string | null> {
  let prev = START;
  let seq = 0n;
  for (;;) {
    const { rows } = await pool.query<Entry>('select seq::text, at, account, kind, detail, prev, hash, signature from log where log.seq > $1 order by log.seq limit 1000', [seq.toString()]);
    if (rows.length === 0) return null;
    for (const e of rows) {
      seq += 1n;
      const hash = entryHash(e);
      if (BigInt(e.seq) !== seq || e.prev !== prev || hash.toString('hex') !== e.hash || !publicKeys.some((k) => verifyEd25519(k, hash, Buffer.from(e.signature, 'base64')))) return seq.toString();
      prev = e.hash;
    }
  }
}
