import { BusinessError, forbidden } from './errors';
import type { VerifiedCaller } from './identity';
import { periodLabel } from './payroll';
import type { Team } from './team';

export interface TreasuryStatementRow {
  id: string;
  kind: string;
  units: string;
  label: string | null;
  at: string;
}

export interface TreasuryStatement {
  name: string;
  decimals: number;
  openingUnits: string | null;
  closingUnits: string | null;
  rows: TreasuryStatementRow[];
}

interface Move {
  id: string;
  kind: string;
  label: string | null;
  units: bigint;
  fee: bigint;
  uncertain: bigint;
  at: Date;
}

const VIEWERS = ['treasury.manage', 'payroll.view', 'payments.view'];
const PAY_VIEWERS = ['compensation.set', 'payroll.approve'];
const sum = (list: bigint[]) => list.reduce((a, b) => a + b, 0n);

const MOVES = `
  SELECT t.id::text AS id, t.kind, CASE WHEN t.direction = 'in' THEN t.source_label ELSE coalesce(t.recipient_name, t.destination_label) END AS label,
         CASE WHEN t.state = 'failed' THEN 0 WHEN t.direction = 'in' THEN t.units ELSE -t.units END AS units,
         coalesce(t.fee_units, 0) AS fee,
         CASE WHEN t.state = 'failed' AND t.closed_at IS NULL THEN t.max_fee_units ELSE 0 END AS uncertain,
         coalesce(t.closed_at, t.completed_at, (SELECT max(x.at) FROM business_audit x WHERE x.business_id = t.business_id AND x.action = 'treasury.transfer.failed' AND x.subject = t.id::text), 'infinity') AS at
    FROM business_treasury_transfers t
   WHERE t.business_id = $1 AND (t.state = 'completed' OR (t.state = 'failed' AND t.kind = 'business_to_external' AND (t.closed_at IS NULL OR t.fee_units > 0)))
  UNION ALL
  SELECT r.id::text, 'payroll', r.period,
         CASE WHEN i.state = 'settled' THEN -div(i.units, 10) ELSE 0 END,
         coalesce(i.fee_units, 0),
         CASE WHEN i.closed_at IS NULL THEN coalesce(i.fee_ceiling_units, CASE WHEN i.recipient_kind = 'external_wallet' THEN div(i.units, 10) ELSE 0 END) ELSE 0 END,
         coalesce(i.closed_at, r.finished_at, 'infinity')
    FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id
   WHERE r.business_id = $1 AND r.funding = 'treasury'
     AND (i.state = 'settled' OR i.fee_units > 0 OR (i.state = 'failed' AND i.closed_at IS NULL AND i.recipient_kind = 'external_wallet'))
  UNION ALL
  SELECT r.id::text, 'payroll', r.period, 0, r.return_fee_units, 0, r.return_fee_at
    FROM payroll_runs r WHERE r.business_id = $1 AND r.return_fee_units > 0`;

export class TreasuryStatements {
  constructor(private readonly team: Team, private readonly decimals: number) {}

  async read(caller: VerifiedCaller, businessId: string, from: Date, to: Date, limit: number, action = 'treasury.statement'): Promise<TreasuryStatement> {
    const ctx = await this.team.provision(caller, businessId);
    const can = (list: string[]) => list.some((a) => (ctx.actions as string[]).includes(a));
    if (!can(VIEWERS) || !can(PAY_VIEWERS)) {
      await this.team.audit(this.team.db, ctx.id, caller.uid, 'denied:treasury.statement');
      throw forbidden();
    }
    const { rows } = await this.team.db.query(
      `WITH moves AS (${MOVES})
       SELECT coalesce((SELECT available_units + reserved_units FROM business_treasury_accounts WHERE business_id = $1), 0)::text AS total,
              (SELECT coalesce(json_agg(json_build_object('id', id, 'kind', kind, 'label', label, 'units', units::text, 'fee', fee::text,
                                                          'uncertain', uncertain::text, 'at', CASE WHEN at = 'infinity' THEN NULL ELSE at END)), '[]'::json) FROM moves) AS moves`,
      [ctx.id],
    );
    const now = new Date(this.team.now() * 1000);
    const moves: Move[] = (rows[0].moves as Array<Record<string, string | null>>).map((m) => ({
      id: m.id!, kind: m.kind!, label: m.label ?? null, units: BigInt(m.units!), fee: BigInt(m.fee!), uncertain: BigInt(m.uncertain!), at: m.at ? new Date(m.at) : now,
    }));
    const total = BigInt(rows[0].total);
    const missing = sum(moves.map((m) => m.units - m.fee)) - total;
    const doubtful = moves.filter((m) => m.uncertain > 0n);
    const complete = missing >= 0n && missing <= sum(doubtful.map((m) => m.uncertain)) && doubtful.every((m) => missing === 0n || m.at < from);
    const after = (when: Date) => sum(moves.filter((m) => m.at >= when).map((m) => m.units - m.fee));
    const listed = this.rows(moves.filter((m) => m.at >= from && m.at < to));
    if (listed.length > limit) throw new BusinessError('LIMIT_EXCEEDED', 'Choose a shorter period');
    await this.team.audit(this.team.db, ctx.id, caller.uid, action);
    return {
      name: ctx.name,
      decimals: this.decimals,
      openingUnits: complete ? (total - after(from)).toString() : null,
      closingUnits: complete ? (total - after(to)).toString() : null,
      rows: listed,
    };
  }

  private rows(moves: Move[]): TreasuryStatementRow[] {
    const merged = new Map<string, Move>();
    for (const m of moves) {
      const seen = merged.get(m.id);
      if (!seen) merged.set(m.id, { ...m, label: m.kind === 'payroll' && m.label ? periodLabel(m.label) : m.label });
      else merged.set(m.id, { ...seen, units: seen.units + m.units, fee: seen.fee + m.fee, at: m.at > seen.at ? m.at : seen.at });
    }
    return [...merged.values()]
      .sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id))
      .flatMap((m) => {
        const row = (id: string, kind: string, units: bigint) => ({ id, kind, units: units.toString(), label: m.label, at: m.at.toISOString() });
        return [...(m.units !== 0n ? [row(m.id, m.kind, m.units)] : []), ...(m.fee > 0n ? [row(`${m.id}:fee`, 'fee', -m.fee)] : [])];
      });
  }
}
