import type { Pool } from 'pg';
import { MAX_FEE_BPS, isChargedKind } from '@obiba/domain';
import { AdminError } from './admin';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class FeesService {
  constructor(private readonly pool: Pool) {}

  async overview() {
    const [policies, changes, revenue, checks, recent] = await Promise.all([
      this.pool.query<{ kind: string; bps: number; since: Date; approved_by: string }>('select distinct on (kind) kind, bps, created_at as since, approved_by from ops.fee_policies order by kind, policy_id desc'),
      this.pool.query('select change_id as id, kind, from_bps as "fromBps", to_bps as "toBps", reason, state, proposed_by as "proposedBy", decided_by as "decidedBy", created_at as "createdAt", decided_at as "decidedAt" from ops.fee_policy_changes order by created_at desc limit 20'),
      this.pool.query(`select kind, rail, asset, state, count(*)::integer as count, sum(fee_units)::text as units, sum(base_units)::text as "baseUnits" from ops.fee_charges group by 1, 2, 3, 4 order by 1, 2, 3, 4`),
      this.pool.query('select distinct on (rail, asset, holder) rail, asset, holder, balance_units::text as "balanceUnits", collected_units::text as "collectedUnits", recorded_units::text as "recordedUnits", state, checked_at as "checkedAt" from ops.fee_checks order by rail, asset, holder, check_id desc'),
      this.pool.query('select source, source_id as "sourceId", kind, asset, bps, base_units::text as "baseUnits", fee_units::text as "feeUnits", state, created_at as "createdAt", settled_at as "settledAt" from ops.fee_charges order by created_at desc limit 50'),
    ]);
    return {
      observedAt: new Date().toISOString(),
      policies: policies.rows.map((p) => ({ kind: p.kind, bps: p.bps, since: p.since.toISOString(), approvedBy: p.approved_by, maxBps: isChargedKind(p.kind) ? MAX_FEE_BPS[p.kind] : 0 })),
      changes: changes.rows,
      revenue: revenue.rows,
      checks: checks.rows,
      recent: recent.rows,
    };
  }

  async propose(actor: string, body: Record<string, unknown>) {
    const { kind, bps, reason } = body;
    if (typeof kind !== 'string' || !isChargedKind(kind)) throw new AdminError(400, 'choose a fee to change');
    if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > MAX_FEE_BPS[kind]) throw new AdminError(400, `enter a fee from 0% to ${MAX_FEE_BPS[kind] / 100}%`);
    const why = typeof reason === 'string' ? reason.trim() : '';
    if (why.length < 3 || why.length > 300 || /[^\x20-\x7e]/.test(why)) throw new AdminError(400, 'give a short reason in plain characters');
    try {
      const r = await this.pool.query<{ id: string }>('select ops.propose_fee_change($1, $2, $3, $4) as id', [kind, bps, why, actor]);
      return { id: r.rows[0]!.id };
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new AdminError(409, 'a change to this fee is already waiting');
      if ((err as Error).message === 'FEE_UNCHANGED') throw new AdminError(409, 'that is already the fee');
      throw err;
    }
  }

  async decide(actor: string, id: string, approve: boolean) {
    if (!UUID.test(id)) throw new AdminError(404, 'change not found');
    const r = (await this.pool.query<{ s: string }>('select ops.decide_fee_change($1, $2, $3) as s', [id, approve, actor])).rows[0]!.s;
    if (r === 'NOT_FOUND') throw new AdminError(404, 'change not found');
    if (r === 'SAME_PERSON') throw new AdminError(403, 'another admin must approve your change');
    if (r !== 'OK') throw new AdminError(409, 'this change was already decided');
    return { id, state: approve ? 'APPROVED' : 'REJECTED' };
  }
}
