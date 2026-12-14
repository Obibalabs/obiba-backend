import type { Pool } from 'pg';
import { CONFIDENTIAL_EMAIL_KINDS, type TypedEmailJob } from '@obiba/domain';
import type { AlertSink } from '../alerts';
import type { LiveDirectory } from './identity';

export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rowCount: number | null; rows: any[] }>;
}

const KINDS = new Set<string>(CONFIDENTIAL_EMAIL_KINDS);
const DEDUPE = /^confidential:[A-Za-z0-9:_-]{8,160}$/;
const PERMANENT = new Set(['23514', '23503', '22P02']);

export async function queueEmail(c: Queryable, job: TypedEmailJob, now: number): Promise<boolean> {
  if (!KINDS.has(job.kind) || !DEDUPE.test(job.dedupe) || !!job.uid === !!job.email) throw new Error('invalid confidential email job');
  const r = await c.query(
    `INSERT INTO email_handoffs (dedupe_key, kind, job, state, next_attempt_at, created_at)
     VALUES ($1, $2, $3, 'pending', to_timestamp($4), to_timestamp($4)) ON CONFLICT (dedupe_key) DO NOTHING`,
    [job.dedupe, job.kind, JSON.stringify(job), now],
  );
  return (r.rowCount ?? 0) > 0;
}

export interface HandoffOptions {
  now: () => number;
  maxAttempts: number;
  baseSeconds: number;
  maxSeconds: number;
}

export const HANDOFF_DEFAULTS: Omit<HandoffOptions, 'now'> = { maxAttempts: 10, baseSeconds: 30, maxSeconds: 3600 };

export class EmailHandoff {
  constructor(
    private readonly db: Pool,
    private readonly live: LiveDirectory,
    private readonly alerts: AlertSink,
    private readonly opts: HandoffOptions,
  ) {}

  async drain(limit = 50): Promise<{ handedOff: number; retrying: number; dead: number }> {
    const out = { handedOff: 0, retrying: 0, dead: 0 };
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT dedupe_key, kind, job, attempts FROM email_handoffs
         WHERE state = 'pending' AND next_attempt_at <= to_timestamp($1)
         ORDER BY next_attempt_at, created_at FOR UPDATE SKIP LOCKED LIMIT $2`,
        [this.opts.now(), limit],
      );
      for (const row of rows) {
        try {
          await this.live.enqueueEmail(row.job as TypedEmailJob);
          await client.query("UPDATE email_handoffs SET state = 'handed_off', handed_off_at = to_timestamp($2), last_error = NULL WHERE dedupe_key = $1", [row.dedupe_key, this.opts.now()]);
          out.handedOff++;
        } catch (error) {
          const code = String((error as { code?: string }).code ?? 'unavailable').slice(0, 32);
          const attempts = row.attempts + 1;
          if (PERMANENT.has(code) || attempts >= this.opts.maxAttempts) {
            await client.query("UPDATE email_handoffs SET state = 'dead', attempts = $2, last_error = $3 WHERE dedupe_key = $1", [row.dedupe_key, attempts, code]);
            await this.alerts.fire({ rule: 'email_handoff_dead', severity: 'page', summary: 'A business email could not be handed to the email service', metrics: { kind: row.kind, attempts }, at: this.opts.now() });
            out.dead++;
          } else {
            const delay = Math.min(this.opts.baseSeconds * 2 ** (attempts - 1), this.opts.maxSeconds);
            await client.query('UPDATE email_handoffs SET attempts = $2, last_error = $3, next_attempt_at = to_timestamp($4) WHERE dedupe_key = $1', [row.dedupe_key, attempts, code, this.opts.now() + delay]);
            out.retrying++;
          }
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    if (out.retrying > 0) {
      await this.alerts.fire({ rule: 'email_handoff_retrying', severity: 'warn', summary: 'Business emails are waiting for the email service', metrics: { retrying: out.retrying }, at: this.opts.now() });
    }
    return out;
  }

  async backlog(): Promise<{ pending: number; oldestSeconds: number; dead: number }> {
    const { rows } = await this.db.query(
      `SELECT count(*) FILTER (WHERE state = 'pending')::int AS pending,
              count(*) FILTER (WHERE state = 'dead')::int AS dead,
              coalesce(extract(epoch FROM to_timestamp($1) - min(created_at) FILTER (WHERE state = 'pending')), 0)::int AS oldest
         FROM email_handoffs`,
      [this.opts.now()],
    );
    return { pending: rows[0].pending, dead: rows[0].dead, oldestSeconds: rows[0].oldest };
  }
}
