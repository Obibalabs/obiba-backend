import type { PoolClient } from 'pg';
import { BusinessError } from './errors';
import type { VerifiedCaller } from './identity';
import { checkRule, todayIn, upcoming, type Frequency, type IntervalUnit, type ScheduleRule } from './schedule';
import type { Team } from './team';

export interface ScheduleInput {
  frequency: string;
  firstPayDate: string;
  monthLast: boolean;
  prepareDays: number;
  approveDays: number;
  endsOn: string | null;
  maxPayments: number | null;
  intervalCount?: number | null;
  intervalUnit?: string | null;
}

export interface UpcomingPayroll {
  payDate: string;
  prepareOn: string;
  approveBy: string;
  adjusted: boolean;
  runId: string | null;
  runState: string | null;
}

export interface ScheduleView extends ScheduleRule {
  timezone: string;
  state: 'active' | 'paused';
  version: number;
  updatedBy: string;
  updatedAt: number;
  today: string;
  upcoming: UpcomingPayroll[];
}

const FREQUENCIES = new Set<Frequency>(['daily', 'weekly', 'biweekly', 'monthly', 'quarterly', 'custom']);
const PROBLEMS: Record<string, string> = {
  INVALID_DATE: 'Choose a real date',
  INVALID_LEAD: 'Choose valid preparation and approval days',
  TOO_SOON: 'The first payment is too soon to prepare in time',
  NOT_LAST_DAY: 'Choose the last day of the month',
  INVALID_END: 'Choose either an end date or a number of payments',
  ENDS_BEFORE_START: 'The end date is before the first payment',
  INVALID_INTERVAL: 'Choose how often payroll repeats',
};

const COLUMNS = "*, to_char(first_pay_date, 'YYYY-MM-DD') AS first_day, to_char(ends_on, 'YYYY-MM-DD') AS end_day";

function rule(row: Record<string, any>): ScheduleRule {
  return {
    frequency: row.frequency,
    firstPayDate: row.first_day,
    monthLast: row.month_last,
    prepareDays: row.prepare_days,
    approveDays: row.approve_days,
    endsOn: row.end_day,
    maxPayments: row.max_payments,
    intervalCount: row.interval_count ?? null,
    intervalUnit: row.interval_unit ?? null,
  };
}

export class PayrollSchedules {
  constructor(
    private readonly team: Team,
    private readonly now: () => number,
  ) {}

  private today(timezone: string): string {
    return todayIn(timezone, new Date(this.now() * 1000));
  }

  private async timezone(c: PoolClient, businessId: string): Promise<string> {
    const { rows } = await c.query('SELECT timezone FROM businesses WHERE id = $1', [businessId]);
    return rows[0].timezone as string;
  }

  private async view(c: PoolClient, businessId: string): Promise<ScheduleView | null> {
    const { rows } = await c.query(`SELECT ${COLUMNS} FROM payroll_schedules WHERE business_id = $1`, [businessId]);
    const row = rows[0];
    if (!row) return null;
    const r = rule(row);
    const today = this.today(row.timezone);
    const next = upcoming(r, today > r.firstPayDate ? today : r.firstPayDate, 6);
    const runs = next.length
      ? (
          await c.query(
            "SELECT DISTINCT ON (pay_date) id, state, to_char(pay_date, 'YYYY-MM-DD') AS pay_date FROM payroll_runs WHERE business_id = $1 AND pay_date = ANY($2::date[]) AND state NOT IN ('rejected') ORDER BY pay_date, prepared_at DESC",
            [businessId, next.map((o) => o.payDate)],
          )
        ).rows
      : [];
    const byDate = new Map(runs.map((x) => [x.pay_date as string, x]));
    return {
      ...r,
      timezone: row.timezone,
      state: row.state,
      version: row.version,
      updatedBy: row.updated_by,
      updatedAt: Math.floor(new Date(row.updated_at).getTime() / 1000),
      today,
      upcoming: next.map((o) => ({ payDate: o.payDate, prepareOn: o.prepareOn, approveBy: o.approveBy, adjusted: o.adjusted, runId: byDate.get(o.payDate)?.id ?? null, runState: byDate.get(o.payDate)?.state ?? null })),
    };
  }

  async get(caller: VerifiedCaller, businessId: string): Promise<ScheduleView | null> {
    return this.team.tx(async (c) => {
      await this.team.require(c, businessId, caller, 'payroll.view');
      return this.view(c, businessId);
    });
  }

  async save(caller: VerifiedCaller, businessId: string, input: ScheduleInput, version: number | null): Promise<ScheduleView> {
    if (!FREQUENCIES.has(input.frequency as Frequency)) throw new BusinessError('INVALID_INPUT', 'Choose how often payroll runs');
    const r: ScheduleRule = { ...input, frequency: input.frequency as Frequency, intervalCount: input.intervalCount ?? null, intervalUnit: (input.intervalUnit ?? null) as IntervalUnit | null };
    return this.team.tx(async (c) => {
      await this.team.require(c, businessId, caller, 'payroll.prepare');
      await c.query('SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE', [businessId]);
      const timezone = await this.timezone(c, businessId);
      const problem = checkRule(r, this.today(timezone));
      if (problem) throw new BusinessError('INVALID_SCHEDULE', PROBLEMS[problem]!, problem);
      const values = [businessId, r.frequency, r.firstPayDate, r.monthLast, timezone, r.prepareDays, r.approveDays, r.endsOn, r.maxPayments, caller.uid, this.now(), r.intervalCount, r.intervalUnit];
      if (version === null) {
        const inserted = await c.query(
          `INSERT INTO payroll_schedules (business_id, frequency, first_pay_date, month_last, timezone, prepare_days, approve_days, ends_on, max_payments, state, version, updated_by, updated_at, interval_count, interval_unit)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', 1, $10, to_timestamp($11), $12, $13) ON CONFLICT (business_id) DO NOTHING`,
          values,
        );
        if (!inserted.rowCount) throw new BusinessError('SCHEDULE_EXISTS', 'This business already has a payroll schedule');
        await this.team.audit(c, businessId, caller.uid, 'schedule.created');
      } else {
        const updated = await c.query(
          `UPDATE payroll_schedules SET frequency = $2, first_pay_date = $3, month_last = $4, timezone = $5, prepare_days = $6, approve_days = $7, ends_on = $8, max_payments = $9,
                  updated_by = $10, updated_at = to_timestamp($11), interval_count = $12, interval_unit = $13, version = version + 1
            WHERE business_id = $1 AND version = $14`,
          [...values, version],
        );
        if (!updated.rowCount) throw new BusinessError('STALE_SCHEDULE', 'This schedule changed. Review it again');
        await this.team.audit(c, businessId, caller.uid, 'schedule.updated');
      }
      return (await this.view(c, businessId))!;
    });
  }

  async setState(caller: VerifiedCaller, businessId: string, state: 'active' | 'paused', version: number): Promise<ScheduleView> {
    return this.team.tx(async (c) => {
      await this.team.require(c, businessId, caller, 'payroll.prepare');
      const updated = await c.query(
        'UPDATE payroll_schedules SET state = $2, version = version + 1, updated_by = $3, updated_at = to_timestamp($4) WHERE business_id = $1 AND version = $5',
        [businessId, state, caller.uid, this.now(), version],
      );
      if (!updated.rowCount) throw new BusinessError('STALE_SCHEDULE', 'This schedule changed. Review it again');
      await this.team.audit(c, businessId, caller.uid, `schedule.${state === 'active' ? 'resumed' : 'paused'}`);
      return (await this.view(c, businessId))!;
    });
  }

  async remove(caller: VerifiedCaller, businessId: string, version: number): Promise<void> {
    await this.team.tx(async (c) => {
      await this.team.require(c, businessId, caller, 'payroll.prepare');
      const deleted = await c.query('DELETE FROM payroll_schedules WHERE business_id = $1 AND version = $2', [businessId, version]);
      if (!deleted.rowCount) throw new BusinessError('STALE_SCHEDULE', 'This schedule changed. Review it again');
      await this.team.audit(c, businessId, caller.uid, 'schedule.removed');
    });
  }

}

export async function activeRule(c: PoolClient, businessId: string): Promise<ScheduleRule | null> {
  const { rows } = await c.query(`SELECT ${COLUMNS} FROM payroll_schedules WHERE business_id = $1 AND state = 'active'`, [businessId]);
  return rows[0] ? rule(rows[0]) : null;
}
