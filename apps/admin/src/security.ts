import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { withTx } from '@obiba/db';
import { AdminError } from './admin';
import type { SupportGuardianResponse } from './support';

export interface SecurityGuardian {
  securityAction(actionId: string): Promise<SupportGuardianResponse>;
}

export type SecurityActionKind = 'FREEZE_ACCOUNT' | 'STOP_CHANGES' | 'FREEZE_BUSINESS';

const FREEZE_MS = 3 * 86_400_000 - 10 * 60_000;
const NOTE = /^[\x20-\x7e]{3,300}$/;
const TARGET = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,127}$/;

export class SecurityService {
  constructor(
    private readonly pool: Pool,
    private readonly guardian: SecurityGuardian | null,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async request(actor: string, kind: SecurityActionKind, target: string, rawNote: unknown) {
    const reason = typeof rawNote === 'string' ? rawNote.trim() : '';
    if (!NOTE.test(reason)) throw new AdminError(400, 'a reason of 3-300 plain characters is required');
    if (!TARGET.test(target)) throw new AdminError(400, 'invalid target');
    const guardian = this.guardian;
    if (!guardian) throw new AdminError(503, 'the guardian is not configured');
    const known = await this.pool.query(
      kind === 'FREEZE_BUSINESS' ? "select 1 from ops.treasury_businesses where business_id = $1 and state = 'ACTIVE'" : 'select 1 from chain.accounts where account_id = $1 and contract_version = 2',
      [target],
    );
    if (!known.rowCount) throw new AdminError(404, 'not available for this account');
    const id = randomUUID();
    const until = kind === 'STOP_CHANGES' ? null : (BigInt(this.now() + FREEZE_MS) * 1_000_000n).toString();
    await withTx(this.pool, async (c) => {
      await c.query("update ops.security_actions set state = 'FAILED', note = 'not_answered', updated_at = now() where kind = $1 and target = $2 and state = 'REQUESTED' and created_at < now() - interval '2 minutes'", [kind, target]);
      const made = await c.query("insert into ops.security_actions(id, kind, target, reason, requested_by, until_ns) values ($1, $2, $3, $4, $5, $6) on conflict (kind, target) where state in ('REQUESTED', 'SIGNED') do nothing", [id, kind, target, reason, actor, until]);
      if (!made.rowCount) throw new AdminError(409, 'this is already in progress');
      await c.query('insert into audit.log(actor, action, target, outcome, details) values ($1, $2, $3, $4, $5)', [actor, 'security.request', target, 'ALLOWED', JSON.stringify({ kind, id, note: reason })]);
    });
    const answer = await guardian.securityAction(id).catch((): SupportGuardianResponse => ({ ok: false, reason: 'guardian_unavailable' }));
    if (answer.ok) {
      await this.pool.query("update ops.security_actions set state = 'SIGNED', nonce = $2, signature = $3, updated_at = now() where id = $1 and state = 'REQUESTED'", [id, answer.guardianNonce, answer.signature]);
      return { id, state: 'SIGNED' as const, note: null };
    }
    const note = answer.reason.slice(0, 200);
    await this.pool.query("update ops.security_actions set state = 'FAILED', note = $2, updated_at = now() where id = $1 and state = 'REQUESTED'", [id, note]);
    return { id, state: 'FAILED' as const, note };
  }

  async freezeOnChain(actor: string, accountId: string, note: unknown): Promise<{ state: 'SIGNED' | 'FAILED' | 'UNAVAILABLE'; note: string | null }> {
    try {
      return await this.request(actor, 'FREEZE_ACCOUNT', accountId, note);
    } catch (err) {
      if (err instanceof AdminError) return { state: 'UNAVAILABLE', note: err.message };
      throw err;
    }
  }

  async overview() {
    const [state, actions, businesses] = await Promise.all([
      this.pool.query<{ value: unknown; observed_at: Date }>("select value, observed_at from ops.chain_state where key = 'contracts'"),
      this.recent(),
      this.pool.query<{ business_id: string; name: string | null }>(
        "select t.business_id, b.name from ops.treasury_businesses t left join ops.businesses b on b.business_id = t.business_id where t.state = 'ACTIVE' order by t.created_at desc limit 200",
      ),
    ]);
    const row = state.rows[0];
    return {
      contracts: row?.value ?? null,
      observedAt: row ? new Date(row.observed_at).toISOString() : null,
      actions,
      businesses: businesses.rows.map((b) => ({ id: b.business_id, name: b.name ?? b.business_id })),
    };
  }

  async recent(target?: string) {
    const { rows } = await this.pool.query<{ id: string; kind: string; target: string; reason: string; requested_by: string; state: string; note: string | null; until_ns: string | null; tx_hash: string | null; created_at: Date }>(
      'select id, kind, target, reason, requested_by, state, note, until_ns::text, tx_hash, created_at from ops.security_actions where $1::text is null or target = $1 order by created_at desc limit 20',
      [target ?? null],
    );
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      target: r.target,
      reason: r.reason,
      requestedBy: r.requested_by,
      state: r.state,
      note: r.note,
      until: r.until_ns === null ? null : new Date(Number(BigInt(r.until_ns) / 1_000_000n)).toISOString(),
      txHash: r.tx_hash,
      at: new Date(r.created_at).toISOString(),
    }));
  }
}
