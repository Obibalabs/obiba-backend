import type { Pool } from 'pg';
import { normalizeHex } from './assets';

export type Strk20ApprovalChallengeRecord = { digest: string; [field: string]: unknown };

export type Strk20ApprovalOutcome =
  | { state: 'PENDING' }
  | { state: 'APPROVED'; signature: string[] }
  | { state: 'DENIED' }
  | { state: 'SUPERSEDED' }
  | { state: 'EXPIRED' }
  | { state: 'GONE' };

export interface Strk20ApprovalStore {
  open(userId: string, challenge: Strk20ApprovalChallengeRecord, ttlMs: number): Promise<void>;
  pending(userId: string): Promise<Strk20ApprovalChallengeRecord | null>;
  outcome(digest: string): Promise<Strk20ApprovalOutcome>;
  approve(userId: string, digest: string, signature: string[]): Promise<boolean>;
  deny(userId: string): Promise<boolean>;
  expire(): Promise<number>;
  forget(digest: string): Promise<void>;
}

const SIGNATURE_WORD = /^0x[0-9a-f]{1,64}$/;
const SIGNATURE_WORDS = 1024;

export function createStrk20ApprovalStore(db: Pool): Strk20ApprovalStore {
  const digestOf = (value: string) => {
    const digest = normalizeHex(value);
    if (digest === '0x0') throw new Error('STRK20 approval unavailable');
    return digest;
  };
  return {
    async open(userId, challenge, ttlMs) {
      if (!userId) throw new Error('STRK20 approval unavailable');
      const digest = digestOf(challenge.digest);
      const ttl = Math.max(1_000, Math.min(600_000, ttlMs));
      const client = await db.connect();
      try {
        await client.query('begin');
        await client.query(
          `update starknet.strk20_approvals set state = 'SUPERSEDED', settled_at = now()
            where user_id = $1 and state = 'PENDING' and digest <> $2`,
          [userId, digest],
        );
        await client.query(
          `insert into starknet.strk20_approvals (digest, user_id, challenge, expires_at)
           values ($1, $2, $3::jsonb, now() + make_interval(secs => $4::double precision))
           on conflict (digest) do update
             set user_id = excluded.user_id, challenge = excluded.challenge, signature = null,
                 state = 'PENDING', settled_at = null, created_at = now(), expires_at = excluded.expires_at`,
          [digest, userId, JSON.stringify(challenge), ttl / 1_000],
        );
        await client.query('commit');
      } catch (error) {
        await client.query('rollback').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async pending(userId) {
      const { rows } = await db.query<{ challenge: Strk20ApprovalChallengeRecord }>(
        `select challenge from starknet.strk20_approvals
          where user_id = $1 and state = 'PENDING' and expires_at > now()`,
        [userId],
      );
      return rows[0]?.challenge ?? null;
    },
    async outcome(digest) {
      const { rows } = await db.query<{ state: string; signature: string[] | null; expired: boolean }>(
        `select state, signature, expires_at <= now() as expired
           from starknet.strk20_approvals where digest = $1`,
        [digestOf(digest)],
      );
      const row = rows[0];
      if (!row) return { state: 'GONE' };
      if (row.state === 'APPROVED') {
        const signature = row.signature ?? [];
        if (signature.length === 0 || !signature.every((word) => SIGNATURE_WORD.test(word))) return { state: 'GONE' };
        return { state: 'APPROVED', signature };
      }
      if (row.state === 'PENDING') return row.expired ? { state: 'EXPIRED' } : { state: 'PENDING' };
      return { state: row.state as 'DENIED' | 'SUPERSEDED' | 'EXPIRED' };
    },
    async approve(userId, digest, signature) {
      if (signature.length === 0 || signature.length > SIGNATURE_WORDS || !signature.every((word) => SIGNATURE_WORD.test(word))) {
        throw new Error('STRK20 approval unavailable');
      }
      const { rowCount } = await db.query(
        `update starknet.strk20_approvals set state = 'APPROVED', signature = $3::text[], settled_at = now()
          where digest = $2 and user_id = $1 and state = 'PENDING' and expires_at > now()`,
        [userId, digestOf(digest), signature],
      );
      return (rowCount ?? 0) > 0;
    },
    async deny(userId) {
      const { rowCount } = await db.query(
        `update starknet.strk20_approvals set state = 'DENIED', settled_at = now()
          where user_id = $1 and state = 'PENDING'`,
        [userId],
      );
      return (rowCount ?? 0) > 0;
    },
    async expire() {
      const { rowCount } = await db.query(
        `update starknet.strk20_approvals set state = 'EXPIRED', settled_at = now()
          where state = 'PENDING' and expires_at <= now()`,
      );
      return rowCount ?? 0;
    },
    async forget(digest) {
      await db.query('delete from starknet.strk20_approvals where digest = $1', [digestOf(digest)]);
    },
  };
}
