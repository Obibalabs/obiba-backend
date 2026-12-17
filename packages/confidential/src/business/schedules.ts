import { createHash } from 'node:crypto';
import { emailJob } from '@obiba/domain';
import type { Pool, PoolClient } from 'pg';
import type { AlertSink } from '../alerts';
import { BusinessError } from './errors';
import { queueEmail, type Queryable } from './handoff';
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
  lines?: ScheduleLineInput[] | null;
  privacy?: string | null;
  publicConfirmed?: boolean | null;
}

export interface ScheduleLineInput {
  employeeId: string;
  units: string;
  expectedAccount?: string | null;
}

export interface ScheduleLine {
  employeeId: string;
  name: string;
  handle: string | null;
  recipientKind: string;
  units: string | null;
}

export interface UpcomingPayroll {
  payDate: string;
  prepareOn: string;
  approveBy: string;
  adjusted: boolean;
  runId: string | null;
  runState: string | null;
  outcome: string | null;
}

export interface ScheduleView extends ScheduleRule {
  timezone: string;
  state: 'active' | 'paused';
  version: number;
  updatedBy: string;
  updatedAt: number;
  today: string;
  upcoming: UpcomingPayroll[];
  privacy: 'confidential' | 'public' | null;
  publicConfirmed: boolean;
  lines: ScheduleLine[];
  total: string | null;
  scheduleHash: string | null;
  approved: boolean;
  approvedBy: string | null;
  approvedByName: string | null;
  approvedAt: number | null;
}

export interface ApprovalPolicyChecker {
  approvalPolicy(c: Queryable, businessId: string, uid: string): Promise<{ approvalsRequired: number; selfApprove: boolean }>;
  cancelUnpaidScheduledLocked?(c: PoolClient, businessId: string, actorUid: string): Promise<number>;
}

export function scheduleHash(input: {
  businessId: string;
  rule: ScheduleRule;
  lines: Array<{ employeeId: string; units: string; expectedAccount: string | null }>;
  privacy: string | null;
  publicConfirmed: boolean;
  token: string;
}): string {
  const sorted = [...input.lines]
    .sort((a, b) => (a.employeeId < b.employeeId ? -1 : a.employeeId > b.employeeId ? 1 : 0))
    .map((l) => [l.employeeId, String(l.units), l.expectedAccount ?? null]);
  const canonical = JSON.stringify({
    v: 1,
    business: input.businessId,
    token: input.token,
    rule: {
      frequency: input.rule.frequency,
      firstPayDate: input.rule.firstPayDate,
      monthLast: input.rule.monthLast,
      prepareDays: input.rule.prepareDays,
      approveDays: input.rule.approveDays,
      endsOn: input.rule.endsOn ?? null,
      maxPayments: input.rule.maxPayments ?? null,
      intervalCount: input.rule.intervalCount ?? null,
      intervalUnit: input.rule.intervalUnit ?? null,
    },
    privacy: input.privacy ?? null,
    publicConfirmed: input.publicConfirmed,
    lines: sorted,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

const UNITS = /^[1-9]\d{0,38}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
  private readonly token: string;
  private readonly policy?: ApprovalPolicyChecker;

  constructor(
    private readonly team: Team,
    private readonly now: () => number,
    opts?: { token?: string; policy?: ApprovalPolicyChecker },
  ) {
    this.token = opts?.token ?? '';
    this.policy = opts?.policy;
  }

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
    const outcomes = next.length
      ? (
          await c.query(
            "SELECT to_char(pay_date, 'YYYY-MM-DD') AS pay_date, outcome FROM payroll_schedule_runs WHERE business_id = $1 AND pay_date = ANY($2::date[])",
            [businessId, next.map((o) => o.payDate)],
          )
        ).rows
      : [];
    const byOutcome = new Map(outcomes.map((x) => [x.pay_date as string, x.outcome as string]));
    const lines = (
      await c.query(
        'SELECT l.employee_id, l.units::text AS units, e.name, e.handle, e.recipient_kind FROM payroll_schedule_lines l JOIN employees e ON e.id = l.employee_id WHERE l.business_id = $1 ORDER BY e.name',
        [businessId],
      )
    ).rows;
    const approved = Boolean(row.schedule_hash && row.approved_hash === row.schedule_hash);
    const approverName = approved && row.approved_by ? (await this.team.profile(row.approved_by as string))?.displayName ?? null : null;
    return {
      ...r,
      timezone: row.timezone,
      state: row.state,
      version: row.version,
      updatedBy: row.updated_by,
      updatedAt: Math.floor(new Date(row.updated_at).getTime() / 1000),
      today,
      upcoming: next.map((o) => ({ payDate: o.payDate, prepareOn: o.prepareOn, approveBy: o.approveBy, adjusted: o.adjusted, runId: byDate.get(o.payDate)?.id ?? null, runState: byDate.get(o.payDate)?.state ?? null, outcome: byOutcome.get(o.payDate) ?? null })),
      privacy: row.privacy ?? null,
      publicConfirmed: row.public_confirmed === true,
      lines: lines.map((l) => ({ employeeId: l.employee_id, name: l.name, handle: l.handle ?? null, recipientKind: l.recipient_kind ?? 'obiba_account', units: l.units })),
      total: lines.length ? lines.reduce((sum, l) => sum + BigInt(l.units), 0n).toString() : null,
      scheduleHash: (row.schedule_hash as string | null) ?? null,
      approved,
      approvedBy: approved ? (row.approved_by as string | null) ?? null : null,
      approvedByName: approverName,
      approvedAt: approved && row.approved_at ? Math.floor(new Date(row.approved_at).getTime() / 1000) : null,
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
      const lines = await this.checkLines(c, businessId, input);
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
      const prev = version === null ? null : (await c.query('SELECT schedule_hash FROM payroll_schedules WHERE business_id = $1 FOR UPDATE', [businessId])).rows[0]?.schedule_hash as string | null | undefined;
      const hash = lines.rows.length
        ? scheduleHash({ businessId, rule: r, lines: lines.rows, privacy: lines.privacy, publicConfirmed: lines.publicConfirmed, token: this.token })
        : null;
      await c.query(
        `UPDATE payroll_schedules
            SET privacy = $2, public_confirmed = $3, schedule_hash = $4,
                approved_hash = CASE WHEN approved_hash = $4 AND $4 IS NOT NULL THEN approved_hash ELSE NULL END,
                approved_by = CASE WHEN approved_hash = $4 AND $4 IS NOT NULL THEN approved_by ELSE NULL END,
                approved_at = CASE WHEN approved_hash = $4 AND $4 IS NOT NULL THEN approved_at ELSE NULL END,
                approved_public = CASE WHEN approved_hash = $4 AND $4 IS NOT NULL THEN approved_public ELSE false END
          WHERE business_id = $1`,
        [businessId, lines.privacy, lines.publicConfirmed, hash],
      );
      if (version !== null && prev !== hash) {
        await this.policy?.cancelUnpaidScheduledLocked?.(c, businessId, caller.uid);
        await c.query('DELETE FROM payroll_schedule_runs WHERE business_id = $1 AND run_id IS NULL AND pay_date >= $2::date', [businessId, this.today(timezone)]);
      }
      await c.query('DELETE FROM payroll_schedule_lines WHERE business_id = $1', [businessId]);
      for (const line of lines.rows) {
        await c.query('INSERT INTO payroll_schedule_lines (business_id, employee_id, units, expected_account) VALUES ($1, $2, $3, $4)', [businessId, line.employeeId, line.units, line.expectedAccount]);
      }
      return (await this.view(c, businessId))!;
    });
  }

  private async checkLines(c: PoolClient, businessId: string, input: ScheduleInput): Promise<{ rows: Array<{ employeeId: string; units: string; expectedAccount: string | null }>; privacy: string | null; publicConfirmed: boolean }> {
    const given = input.lines ?? [];
    const privacy = input.privacy ?? null;
    if (privacy !== null && privacy !== 'confidential' && privacy !== 'public') throw new BusinessError('INVALID_INPUT', 'Choose public or confidential payroll');
    if (given.length > 500) throw new BusinessError('INVALID_INPUT', 'Too many people on one schedule');
    const ids = new Set<string>();
    for (const line of given) {
      if (!UUID.test(line.employeeId) || ids.has(line.employeeId)) throw new BusinessError('INVALID_INPUT', 'Choose each person once');
      if (!UNITS.test(line.units) || BigInt(line.units) % 10n !== 0n) throw new BusinessError('INVALID_INPUT', 'Enter a valid amount');
      ids.add(line.employeeId);
    }
    if (!given.length) return { rows: [], privacy, publicConfirmed: false };
    const { rows } = await c.query("SELECT id, recipient_kind, wallet FROM employees WHERE business_id = $1 AND id = ANY($2::uuid[]) AND state <> 'removed'", [businessId, [...ids]]);
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    if (byId.size !== ids.size) throw new BusinessError('RECIPIENT_NOT_READY', 'Someone on this schedule is no longer on the team');
    const external = given.filter((l) => byId.get(l.employeeId)!.recipient_kind === 'external_wallet');
    if (external.some((l) => !l.expectedAccount || l.expectedAccount !== byId.get(l.employeeId)!.wallet)) throw new BusinessError('STALE_REVIEW', 'A recipient changed. Review the schedule again');
    if (external.length && input.publicConfirmed !== true) throw new BusinessError('INVALID_INPUT', 'Confirm the public payroll payouts');
    return {
      rows: given.map((l) => ({ employeeId: l.employeeId, units: l.units, expectedAccount: byId.get(l.employeeId)!.recipient_kind === 'external_wallet' ? l.expectedAccount ?? null : null })),
      privacy,
      publicConfirmed: external.length > 0,
    };
  }

  async approve(caller: VerifiedCaller, businessId: string, version: number, reviewedHash: string, publicConfirmed = false): Promise<ScheduleView> {
    return this.team.tx(async (c) => {
      const { name } = await this.team.require(c, businessId, caller, 'payroll.approve');
      const { rows } = await c.query(`SELECT ${COLUMNS} FROM payroll_schedules WHERE business_id = $1 FOR UPDATE`, [businessId]);
      const row = rows[0];
      if (!row) throw new BusinessError('NOT_FOUND', 'Set up a payroll schedule first');
      if (row.version !== version) throw new BusinessError('STALE_SCHEDULE', 'This schedule changed. Review it again');
      const lines = (
        await c.query(
          'SELECT l.employee_id, l.units::text AS units, l.expected_account, e.recipient_kind, e.wallet, e.state FROM payroll_schedule_lines l JOIN employees e ON e.id = l.employee_id WHERE l.business_id = $1 ORDER BY l.employee_id',
          [businessId],
        )
      ).rows;
      if (!lines.length) throw new BusinessError('NO_PAYEES', 'Add people to the schedule before approving it');
      if (lines.some((l) => l.state === 'removed')) throw new BusinessError('RECIPIENT_NOT_READY', 'Someone on this schedule is no longer on the team');
      if (lines.some((l) => l.recipient_kind === 'external_wallet' && (!l.expected_account || l.expected_account !== l.wallet))) {
        throw new BusinessError('STALE_REVIEW', 'A recipient changed. Review the schedule again');
      }
      const recomputed = scheduleHash({
        businessId,
        rule: rule(row),
        lines: lines.map((l) => ({ employeeId: l.employee_id as string, units: l.units as string, expectedAccount: (l.expected_account as string | null) ?? null })),
        privacy: (row.privacy as string | null) ?? null,
        publicConfirmed: row.public_confirmed === true,
        token: this.token,
      });
      if (!row.schedule_hash || recomputed !== row.schedule_hash || reviewedHash !== row.schedule_hash) {
        throw new BusinessError('STALE_SCHEDULE', 'This schedule changed. Review it again');
      }
      const own = row.updated_by === caller.uid;
      if (own) {
        const selfApprove = this.policy
          ? (await this.policy.approvalPolicy(c, businessId, row.updated_by)).selfApprove
          : (await c.query('SELECT payroll_approvals FROM businesses WHERE id = $1', [businessId])).rows[0]?.payroll_approvals < 2
            || (await this.team.recipients(c, businessId, ['admin', 'payroll_checker'], [row.updated_by])).length === 0;
        if (!selfApprove) throw new BusinessError('SAME_PERSON', 'Someone else must approve a schedule you saved');
      }
      const hasExternal = lines.some((l) => l.recipient_kind === 'external_wallet');
      if (hasExternal && (!row.public_confirmed || !publicConfirmed)) throw new BusinessError('INVALID_INPUT', 'Confirm the public payroll payouts');
      await c.query(
        'UPDATE payroll_schedules SET approved_hash = $2, approved_by = $3, approved_at = to_timestamp($4), approved_public = $5, version = version + 1 WHERE business_id = $1 AND version = $6',
        [businessId, reviewedHash, caller.uid, this.now(), hasExternal && publicConfirmed, version],
      );
      const auditId = await this.team.audit(c, businessId, caller.uid, 'schedule.approved', reviewedHash);
      for (const uid of await this.team.recipients(c, businessId, ['admin'])) {
        await queueEmail(c, emailJob('PAYROLL_DECIDED', { uid }, `confidential:schedule:${auditId}:approved:${uid}`, { businessName: name, runId: businessId, period: 'Standing payroll', decision: 'APPROVED' }), this.now());
      }
      return (await this.view(c, businessId))!;
    });
  }

  async setState(caller: VerifiedCaller, businessId: string, state: 'active' | 'paused', version: number): Promise<ScheduleView> {
    return this.team.tx(async (c) => {
      await this.team.require(c, businessId, caller, 'payroll.prepare');
      const updated = await c.query(
        'UPDATE payroll_schedules SET state = $2, version = version + 1, updated_at = to_timestamp($3) WHERE business_id = $1 AND version = $4',
        [businessId, state, this.now(), version],
      );
      if (!updated.rowCount) throw new BusinessError('STALE_SCHEDULE', 'This schedule changed. Review it again');
      if (state === 'paused') await this.policy?.cancelUnpaidScheduledLocked?.(c, businessId, caller.uid);
      await this.team.audit(c, businessId, caller.uid, `schedule.${state === 'active' ? 'resumed' : 'paused'}`);
      return (await this.view(c, businessId))!;
    });
  }

  async remove(caller: VerifiedCaller, businessId: string, version: number): Promise<void> {
    await this.team.tx(async (c) => {
      await this.team.require(c, businessId, caller, 'payroll.prepare');
      const found = await c.query('SELECT 1 FROM payroll_schedules WHERE business_id = $1 AND version = $2 FOR UPDATE', [businessId, version]);
      if (!found.rowCount) throw new BusinessError('STALE_SCHEDULE', 'This schedule changed. Review it again');
      await this.policy?.cancelUnpaidScheduledLocked?.(c, businessId, caller.uid);
      await c.query('DELETE FROM payroll_schedules WHERE business_id = $1 AND version = $2', [businessId, version]);
      await this.team.audit(c, businessId, caller.uid, 'schedule.removed');
    });
  }

}

export async function activeRule(c: PoolClient, businessId: string): Promise<ScheduleRule | null> {
  const { rows } = await c.query(`SELECT ${COLUMNS} FROM payroll_schedules WHERE business_id = $1 AND state = 'active'`, [businessId]);
  return rows[0] ? rule(rows[0]) : null;
}

export interface SchedulePreparer {
  readonly token: string;
  prepareScheduled(
    preparedByUid: string,
    approverUid: string,
    businessId: string,
    payDate: string,
    lines: Array<{ employeeId: string; units: string; expectedAccount: string | null }>,
    publicConfirmed: boolean,
    approvedPublic: boolean,
    privacy: 'confidential' | 'public' | null,
  ): Promise<{ runId: string }>;
  notifyScheduledFailure?(businessId: string, payDate: string): Promise<void>;
}

export class ScheduledPayrolls {
  constructor(
    private readonly db: Pool,
    private readonly payroll: SchedulePreparer,
    private readonly now: () => number,
    private readonly alerts: AlertSink = { fire: async () => undefined },
  ) {}

  async run(): Promise<number> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM payroll_schedules s WHERE state = 'active' AND schedule_hash IS NOT NULL AND approved_hash = schedule_hash AND approved_by IS NOT NULL AND EXISTS (SELECT 1 FROM payroll_schedule_lines l WHERE l.business_id = s.business_id)`,
    );
    let prepared = 0;
    for (const row of rows) {
      const r = rule(row);
      const today = todayIn(row.timezone, new Date(this.now() * 1000));
      const due = upcoming(r, today > r.firstPayDate ? today : r.firstPayDate, 2).filter((o) => o.prepareOn <= today);
      for (const o of due) {
        const otherOpen = await this.db.query(
          "SELECT 1 FROM payroll_runs WHERE business_id = $1 AND scheduled = true AND state IN ('pending_approval', 'approved') AND pay_date >= $2::date AND pay_date < $3::date LIMIT 1",
          [row.business_id, today, o.payDate],
        );
        if (otherOpen.rowCount) break;
        let retryShortfall = false;
        const claimed = await this.db.query(
          "INSERT INTO payroll_schedule_runs (business_id, pay_date, outcome, at) VALUES ($1, $2, 'preparing', to_timestamp($3)) ON CONFLICT DO NOTHING",
          [row.business_id, o.payDate, this.now()],
        );
        if (!claimed.rowCount) {
          const prior = await this.db.query(
            'SELECT sr.outcome, r.state AS run_state FROM payroll_schedule_runs sr LEFT JOIN payroll_runs r ON r.id = sr.run_id WHERE sr.business_id = $1 AND sr.pay_date = $2',
            [row.business_id, o.payDate],
          );
          const prev = prior.rows[0];
          if (prev?.outcome === 'INSUFFICIENT_FUNDS' && o.payDate >= today) {
            const retried = await this.db.query(
              `UPDATE payroll_schedule_runs sr
                  SET outcome = 'preparing', at = to_timestamp($3)
                WHERE sr.business_id = $1 AND sr.pay_date = $2 AND sr.outcome = 'INSUFFICIENT_FUNDS'
                  AND EXISTS (SELECT 1 FROM business_treasury_accounts t WHERE t.business_id = $1 AND t.updated_at >= sr.at)`,
              [row.business_id, o.payDate, this.now()],
            );
            if (!retried.rowCount) break;
            retryShortfall = true;
          } else {
            const terminalToday = o.payDate === today && prev?.run_state && ['settled', 'failed', 'partially_failed', 'cancelled', 'rejected'].includes(prev.run_state);
            if (terminalToday) continue;
            break;
          }
        }
        const settle = (outcome: string, runId: string | null) =>
          this.db.query('UPDATE payroll_schedule_runs SET outcome = $3, run_id = $4, at = to_timestamp($5) WHERE business_id = $1 AND pay_date = $2', [row.business_id, o.payDate, outcome, runId, this.now()]);
        const existing = await this.db.query(
          "SELECT id FROM payroll_runs WHERE business_id = $1 AND pay_date = $2 AND state NOT IN ('rejected', 'cancelled') ORDER BY prepared_at DESC LIMIT 1",
          [row.business_id, o.payDate],
        );
        if (existing.rows[0]) {
          await settle('manual', existing.rows[0].id);
          break;
        }
        const stored = (
          await this.db.query(
            'SELECT l.employee_id, l.units::text AS units, l.expected_account, e.state FROM payroll_schedule_lines l JOIN employees e ON e.id = l.employee_id WHERE l.business_id = $1 ORDER BY l.employee_id',
            [row.business_id],
          )
        ).rows;
        const recomputed = scheduleHash({
          businessId: row.business_id,
          rule: r,
          lines: stored.map((l) => ({ employeeId: l.employee_id as string, units: l.units as string, expectedAccount: (l.expected_account as string | null) ?? null })),
          privacy: (row.privacy as string | null) ?? null,
          publicConfirmed: row.public_confirmed === true,
          token: this.payroll.token,
        });
        if (recomputed !== row.approved_hash) {
          await settle('HASH_MISMATCH', null);
          await this.alerts.fire({ rule: 'scheduled_payroll_hash_mismatch', severity: 'page', summary: 'Stored payroll schedule does not match the approved hash', metrics: {}, at: this.now() });
          break;
        }
        const lines = stored
          .filter((l) => l.state === 'linked')
          .map((l) => ({ employeeId: l.employee_id as string, units: l.units as string, expectedAccount: (l.expected_account as string | null) ?? null }));
        if (!lines.length) {
          await settle('NO_PAYEES', null);
          break;
        }
        try {
          const run = await this.payroll.prepareScheduled(
            row.updated_by,
            row.approved_by,
            row.business_id,
            o.payDate,
            lines,
            row.public_confirmed === true,
            row.approved_public === true,
            row.privacy ?? null,
          );
          await settle('approved', run.runId);
          prepared += 1;
        } catch (error) {
          const code = error instanceof BusinessError ? error.code : 'FAILED';
          await settle(code, null);
          if (!retryShortfall) {
            await this.payroll.notifyScheduledFailure?.(row.business_id, o.payDate);
            await this.alerts.fire({ rule: 'scheduled_payroll_failed', severity: 'warn', summary: 'A scheduled payroll could not be paid automatically', metrics: { code }, at: this.now() });
          }
        }
        break;
      }
    }
    return prepared;
  }
}
