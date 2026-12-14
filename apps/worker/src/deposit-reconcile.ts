import type { Pool } from 'pg';
import type { Logger } from 'pino';

export type DepositFindingKind =
  | 'provider_success_without_settlement'
  | 'source_deposit_without_provider'
  | 'settlement_without_credit'
  | 'credit_without_settlement'
  | 'refund_without_evidence'
  | 'multiple_source_transfers'
  | 'source_amount_mismatch'
  | 'stuck';

export interface DepositFinding {
  kind: DepositFindingKind;
  depositId: string;
  details: Record<string, string | number | null>;
}

export interface DepositReconcileLimits {
  settlementMinutes: number;
  sourceMinutes: number;
  refundHours: number;
  stuckHours: number;
}

const DEFAULT_LIMITS: DepositReconcileLimits = { settlementMinutes: 30, sourceMinutes: 30, refundHours: 6, stuckHours: 24 };

const CHECKS: Array<{ kind: DepositFindingKind; sql: string; params: (l: DepositReconcileLimits) => unknown[] }> = [
  {
    kind: 'provider_success_without_settlement',
    sql: `select d.id, d.status, d.provider_status from ops.deposits d
           where d.provider_status = 'SUCCESS' and d.status in ('VERIFYING_SETTLEMENT', 'REVIEW_REQUIRED')
             and d.updated_at < now() - make_interval(mins => $1)
             and not exists (select 1 from ops.deposit_settlements s where s.deposit_id = d.id)`,
    params: (l) => [l.settlementMinutes],
  },
  {
    kind: 'source_deposit_without_provider',
    sql: `select d.id, d.status, sum(t.amount)::text as received from ops.deposits d
           join ops.evm_source_transfers t on t.deposit_id = d.id and t.direction = 'in' and t.status = 'final'
          where d.status in ('AWAITING_DEPOSIT', 'EXPIRED')
            and t.finalized_at < now() - make_interval(mins => $1)
          group by d.id, d.status`,
    params: (l) => [l.sourceMinutes],
  },
  {
    kind: 'settlement_without_credit',
    sql: `select d.id, d.status, s.journal_op_ref from ops.deposit_settlements s join ops.deposits d on d.id = s.deposit_id where d.status <> 'CREDITED'`,
    params: () => [],
  },
  {
    kind: 'credit_without_settlement',
    sql: `select d.id, d.status from ops.deposits d
           where d.status = 'CREDITED' and d.quote_verified_at is not null
             and not exists (select 1 from ops.deposit_settlements s where s.deposit_id = d.id)`,
    params: () => [],
  },
  {
    kind: 'refund_without_evidence',
    sql: `select r.deposit_id as id, r.status, r.provider_status from ops.deposit_refunds r
           where r.status in ('EXPECTED', 'PROVIDER_REPORTED') and r.updated_at < now() - make_interval(hours => $1)`,
    params: (l) => [l.refundHours],
  },
  {
    kind: 'multiple_source_transfers',
    sql: `select t.deposit_id as id, count(*)::int as transfers from ops.evm_source_transfers t
           where t.direction = 'in' and t.status <> 'reorged' group by t.deposit_id having count(*) > 1`,
    params: () => [],
  },
  {
    kind: 'source_amount_mismatch',
    sql: `select d.id, d.status, d.min_amount_in::text as minimum, sum(t.amount)::text as received from ops.deposits d
           join ops.evm_source_transfers t on t.deposit_id = d.id and t.direction = 'in' and t.status = 'final'
          where d.status = 'CREDITED' and d.min_amount_in is not null
          group by d.id, d.status, d.min_amount_in having sum(t.amount) < d.min_amount_in`,
    params: () => [],
  },
  {
    kind: 'stuck',
    sql: `select d.id, d.status from ops.deposits d
           where d.status in ('DETECTED', 'CONVERTING', 'INCOMPLETE', 'REFUND_PENDING', 'VERIFYING_SETTLEMENT')
             and d.updated_at < now() - make_interval(hours => $1)`,
    params: (l) => [l.stuckHours],
  },
];

function plain(row: Record<string, unknown>): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  for (const [k, v] of Object.entries(row)) if (k !== 'id') out[k] = typeof v === 'number' || typeof v === 'string' || v === null ? v : String(v);
  return out;
}

export class DepositReconciler {
  constructor(
    private readonly pool: Pool,
    private readonly log: Logger,
    private readonly limits: DepositReconcileLimits = DEFAULT_LIMITS,
  ) {}

  async findings(): Promise<DepositFinding[]> {
    const found: DepositFinding[] = [];
    for (const check of CHECKS) {
      const r = await this.pool.query<Record<string, unknown> & { id: string }>(check.sql, check.params(this.limits));
      for (const row of r.rows) found.push({ kind: check.kind, depositId: row.id, details: plain(row) });
    }
    return found;
  }

  async run(): Promise<{ findings: DepositFinding[]; reported: number }> {
    const findings = await this.findings();
    let reported = 0;
    for (const f of findings) {
      const r = await this.pool.query<{ fresh: boolean }>(
        `insert into ops.deposit_findings(deposit_id, kind, details) values ($1, $2, $3)
         on conflict (deposit_id, kind) do update set details = excluded.details, last_seen = now()
         returning (xmax = 0) as fresh`,
        [f.depositId, f.kind, JSON.stringify(f.details)],
      );
      if (r.rows[0]?.fresh) {
        reported += 1;
        this.log.warn({ deposit: f.depositId, kind: f.kind }, 'deposit needs investigation');
      }
    }
    return { findings, reported };
  }
}
