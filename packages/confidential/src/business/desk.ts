import { randomUUID } from 'node:crypto';
import { isDate, todayIn, upcoming, type Frequency, type IntervalUnit } from './schedule';
import { ContactsService, type BusinessContactInput, type PersonalContactInput } from './contacts';
import { Recipients, type RecipientInput } from './recipients';
import { TreasuryStatements } from './statement';
import { BusinessTreasuryService, TREASURY_DECIMALS } from './treasury';
import { feeCeilingTotal, payoutFeeRules } from './payout-networks';
import type { InvocationRequest } from '../soroban';
import { parseInvocation } from '../submit';
import type { Action } from './access';
import { BusinessError } from './errors';
import { normalizeEmail, type VerifiedCaller } from './identity';
import { PAYROLL_APPROVERS, summarize, toTreasuryUnits, type PaymentPrivacy, type Payroll, type PayrollApprovalConfig, type PayrollLine, type PayrollSummary, type RelaySubmitter } from './payroll';
import type { PayrollSchedules, ScheduleInput, ScheduleView } from './schedules';
import type { BusinessContext, Team } from './team';

export interface SalaryRecord {
  payoutId: string;
  businessId: string;
  recipient: string;
  units: string;
  period: string;
  settled: boolean;
  approved: boolean;
  intact: boolean;
  ownDecision: boolean;
}

export interface MyPayrollEmployer {
  businessId: string;
  businessName: string;
  state: 'linked' | 'invited';
  department: string | null;
  payrollId: string | null;
  usualPayUnits: string | null;
  asset: string;
  decimals: number;
  privacy: 'confidential' | 'public' | null;
  scheduleFrequency: string | null;
  scheduleApproved: boolean;
  scheduleIntervalCount: number | null;
  scheduleIntervalUnit: string | null;
  scheduleMonthLast: boolean;
  scheduleFirstPayDate: string | null;
  nextPayDate: string | null;
  scheduledUnits: string | null;
  payoutReady: boolean;
}

export interface MyPayrollPayment {
  id: string;
  runId: string;
  businessName: string;
  period: string;
  payDate: string | null;
  units: string;
  asset: string;
  decimals: number;
  privacy: 'confidential' | 'public';
  state: 'pending' | 'submitted' | 'settled' | 'failed';
  runState: string;
  stage: string | null;
  txHash: string | null;
  paidAt: number | null;
  createdAt: number;
}

export interface MyPayroll {
  involved: boolean;
  today: string;
  asset: string;
  decimals: number;
  totalReceivedUnits: string;
  needsSetup: boolean;
  employers: MyPayrollEmployer[];
  payments: MyPayrollPayment[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function id(value: string): string {
  if (!UUID.test(value)) throw new BusinessError('NOT_FOUND', 'Not found');
  return value;
}

const seconds = (d: Date | null): number | null => (d ? d.getTime() / 1000 : null);

function runView(r: Record<string, any>) {
  return {
    id: r.id, period: r.period, state: r.state, privacy: Number(r.public_payees ?? 0) > 0 ? Number(r.public_payees) === r.payees ? 'public' : 'mixed' : r.privacy, instructionHash: r.instruction_hash, payees: r.payees,
    preparedBy: r.prepared_by, preparedAt: seconds(r.prepared_at)!, payDate: r.pay_day ?? null, scheduled: r.scheduled === true, decidedBy: r.decided_by, decidedAt: seconds(r.decided_at), finishedAt: seconds(r.finished_at), blockedReason: r.blocked_reason, total: null as string | null, items: null as unknown[] | null,
    paymentPrivacy: r.privacy, funding: r.funding ?? 'account', summary: null as PayrollSummary | null, maxFees: null as string | null,
    requiredApprovals: Number(r.required_approvals ?? 1),
    approverUids: Array.isArray(r.approver_uids) ? (r.approver_uids as string[]) : [],
    prepareOn: (r.prepare_day as string | null) ?? null,
    approveBy: (r.approve_day as string | null) ?? null,
    approvals: [] as Array<{ uid: string; displayName: string | null; handle: string | null; approvedAt: number }>,
  };
}

const seesAmounts = (b: BusinessContext) => b.actions.includes('payroll.prepare') || b.actions.includes('payroll.approve');

export class PayrollDesk {
  constructor(
    readonly team: Team,
    private readonly payroll: Payroll,
    private readonly schedules: PayrollSchedules,
    private readonly relayer: RelaySubmitter,
  ) {}

  private get db() {
    return this.team.db;
  }

  private async view(businessId: string, caller: VerifiedCaller, action: Action): Promise<BusinessContext> {
    const business = await this.team.provision(caller, businessId);
    if (!business.actions.includes(action)) {
      await this.team.audit(this.db, business.id, caller.uid, `denied:${action}`);
      throw new BusinessError('FORBIDDEN', 'You do not have permission to do this');
    }
    return business;
  }

  private async inside(businessId: string, caller: VerifiedCaller): Promise<string> {
    return (await this.team.provision(caller, businessId)).id;
  }

  async drafts(caller: VerifiedCaller, businessId: string) {
    const business = await this.view(businessId, caller, 'payroll.prepare');
    const { rows } = await this.db.query('SELECT id, pay_date AS "payDate", lines, version FROM payroll_drafts WHERE business_id=$1 AND author=$2 ORDER BY updated_at DESC', [business.id, caller.uid]);
    return rows;
  }

  async saveDraft(caller: VerifiedCaller, businessId: string, date: string, lines: { employeeId: string; amount: string }[], draftId?: string | null, version?: number | null) {
    if (!isDate(date) || lines.length > 500 || new Set(lines.map((line) => line.employeeId)).size !== lines.length ||
      lines.some((line) => !UUID.test(line.employeeId) || !/^\d{0,38}(?:\.\d{0,18})?$/.test(line.amount))) {
      throw new BusinessError('INVALID_INPUT', 'Check the draft date and amounts');
    }
    const businessIdInternal = await this.inside(businessId, caller);
    return this.team.tx(async (c) => {
      await this.team.require(c, businessIdInternal, caller, 'payroll.prepare');
      const belongs = await c.query("SELECT id FROM employees WHERE business_id=$1 AND state <> 'removed' AND id = ANY($2::uuid[])", [businessIdInternal, lines.map((line) => line.employeeId)]);
      if (belongs.rowCount !== lines.length) throw new BusinessError('INVALID_INPUT', 'Review the selected recipients');
      const values = [draftId ? id(draftId) : randomUUID(), businessIdInternal, caller.uid, date, JSON.stringify(lines), this.team.now()];
      const result = draftId
        ? await c.query('UPDATE payroll_drafts SET pay_date=$4, lines=$5, updated_at=to_timestamp($6), version=version+1 WHERE id=$1 AND business_id=$2 AND author=$3 AND version=$7', [...values, version])
        : await c.query('INSERT INTO payroll_drafts (id,business_id,author,pay_date,lines,updated_at) VALUES ($1,$2,$3,$4,$5,to_timestamp($6))', values);
      if (!result.rowCount) throw new BusinessError('STALE_REVIEW', 'Open the latest draft and try again');
      return values[0] as string;
    });
  }

  async confidentialPayoutTargets(
    caller: VerifiedCaller,
    businessId: string,
    employeeIds: string[],
  ): Promise<Array<{ employeeId: string; uid: string | null; name: string; payable: boolean }>> {
    if (employeeIds.length === 0 || employeeIds.length > 500 || employeeIds.some((value) => !UUID.test(value))) {
      throw new BusinessError('INVALID_INPUT', 'Review the selected recipients');
    }
    const business = await this.view(businessId, caller, 'payroll.prepare');
    const { rows } = await this.db.query(
      `SELECT id, uid, name, recipient_kind, state FROM employees
        WHERE business_id = $1 AND id = ANY($2::uuid[])`,
      [business.id, employeeIds],
    );
    return rows.map((row) => ({
      employeeId: String(row.id),
      uid: row.state === 'linked' && row.recipient_kind !== 'external_wallet' ? (row.uid as string | null) : null,
      name: String(row.name),
      payable: row.state === 'linked' && row.recipient_kind !== 'external_wallet',
    }));
  }

  async discardDraft(caller: VerifiedCaller, businessId: string, draftId: string, version: number) {
    const business = await this.view(businessId, caller, 'payroll.prepare');
    const result = await this.db.query('DELETE FROM payroll_drafts WHERE id=$1 AND business_id=$2 AND author=$3 AND version=$4', [id(draftId), business.id, caller.uid, version]);
    if (!result.rowCount) throw new BusinessError('STALE_REVIEW', 'Open the latest draft and try again');
    return true;
  }

  async editEmployee(caller: VerifiedCaller, businessId: string, employeeId: string, department: string, payrollId: string) {
    const business = await this.inside(businessId, caller);
    const dept = department.trim().normalize('NFKC');
    const pid = payrollId.trim().normalize('NFKC');
    if ([dept, pid].some((s) => s.length > 80 || /[<>\x00-\x1f]/.test(s))) throw new BusinessError('INVALID_INPUT', 'Enter valid employee details');
    const empId = id(employeeId);
    return this.team.tx(async (c) => {
      await this.team.require(c, business, caller, 'employees.invite');
      if (pid) {
        const conflict = await c.query(
          "SELECT 1 FROM employees WHERE business_id = $1 AND id <> $2 AND state <> 'removed' AND lower(payroll_id) = lower($3)",
          [business, empId, pid],
        );
        if (conflict.rowCount) throw new BusinessError('DUPLICATE_RECIPIENT', 'Payroll ID is already assigned to another recipient');
      }
      const result = await c.query(
        "UPDATE employees SET department=$3, payroll_id=$4 WHERE business_id=$1 AND id=$2 AND state <> 'removed' RETURNING uid, wallet, network",
        [business, empId, dept || null, pid || null],
      );
      if (!result.rowCount) throw new BusinessError('NOT_FOUND', 'This person is not on your team');
      const emp = result.rows[0];
      if (emp?.uid || emp?.wallet) {
        await c.query(
          `UPDATE business_contacts
              SET department = $4, payroll_id = $5, updated_at = to_timestamp($6)
            WHERE business_id = $1
              AND (($2::text IS NOT NULL AND target_uid = $2) OR ($3::text IS NOT NULL AND wallet = $3 AND lower(coalesce(network, 'stellar-testnet')) = lower(coalesce($7, 'stellar-testnet'))))`,
          [business, emp.uid ?? null, emp.wallet ?? null, dept || null, pid || null, this.team.now(), emp.network ?? null],
        );
      }
      await this.team.audit(c, business, caller.uid, 'employees.details');
      return true;
    });
  }

  async recipientPreview(caller: VerifiedCaller, businessId: string, rows: RecipientInput[]) {
    return new Recipients(this.team, this.payroll.terms().choosePrivacy).preview(caller, businessId, rows);
  }

  async saveRecipients(caller: VerifiedCaller, businessId: string, rows: RecipientInput[], publicConfirmed: boolean) {
    return new Recipients(this.team, this.payroll.terms().choosePrivacy).save(caller, businessId, rows, publicConfirmed);
  }

  async businessTreasury(caller: VerifiedCaller, businessId: string) {
    return new BusinessTreasuryService(this.team).summary(caller, businessId);
  }

  async businessStatement(caller: VerifiedCaller, businessId: string, from: Date, to: Date, limit: number, action?: string) {
    return new TreasuryStatements(this.team, TREASURY_DECIMALS).read(caller, businessId, from, to, limit, action);
  }

  async fundBusinessTreasury(caller: VerifiedCaller, businessId: string, units: string, clientId: string, note?: string | null, sourceAccountId?: string | null) {
    return new BusinessTreasuryService(this.team).fund(caller, businessId, { units, clientId, note, sourceAccountId });
  }

  async createTreasuryTransfer(
    caller: VerifiedCaller,
    businessId: string,
    kind: 'business_to_personal' | 'business_to_recipient' | 'business_to_external',
    units: string,
    clientId: string,
    recipientTag?: string | null,
    note?: string | null,
    network?: string | null,
    destinationAddress?: string | null,
  ) {
    return new BusinessTreasuryService(this.team).createTransfer(caller, businessId, {
      kind,
      units,
      clientId,
      recipientTag,
      network,
      destinationAddress,
      note,
    });
  }

  async decideTreasuryTransfer(
    caller: VerifiedCaller,
    businessId: string,
    transferId: string,
    decision: 'APPROVED' | 'REJECTED',
    instructionHash: string,
  ) {
    return new BusinessTreasuryService(this.team).decideTransfer(caller, businessId, transferId, decision, instructionHash);
  }

  async personalContacts(caller: VerifiedCaller) {
    return new ContactsService(this.team).listPersonal(caller);
  }

  async savePersonalContact(caller: VerifiedCaller, input: PersonalContactInput) {
    return new ContactsService(this.team).savePersonal(caller, input);
  }

  async deletePersonalContact(caller: VerifiedCaller, contactId: string) {
    return new ContactsService(this.team).deletePersonal(caller, contactId);
  }

  async businessContacts(caller: VerifiedCaller, businessId: string) {
    return new ContactsService(this.team).listBusiness(caller, businessId);
  }

  async saveBusinessContact(caller: VerifiedCaller, businessId: string, input: BusinessContactInput) {
    return new ContactsService(this.team).saveBusiness(caller, businessId, input);
  }

  async deleteBusinessContact(caller: VerifiedCaller, businessId: string, contactId: string) {
    return new ContactsService(this.team).deleteBusiness(caller, businessId, contactId);
  }

  async addPersonalContactToBusiness(
    caller: VerifiedCaller,
    businessId: string,
    personalContactId: string,
    opts: { category?: string | null; department?: string | null; payrollId?: string | null },
  ) {
    return new ContactsService(this.team).addPersonalToBusiness(caller, businessId, personalContactId, opts);
  }

  async members(caller: VerifiedCaller, businessId: string) {
    const business = await this.view(businessId, caller, 'employees.view');
    const seesPay = business.actions.includes('compensation.set') || business.actions.includes('payroll.approve');
    const { rows } = await this.db.query(
      `SELECT e.id, e.name, e.contact_kind, e.state, e.handle, e.recipient_kind, e.wallet, e.network, e.asset, e.email, e.contact, e.payroll_id, e.department, (SELECT count(*)::int FROM payroll_items pi WHERE pi.employee_id = e.id AND pi.state = 'settled') AS payment_count, (SELECT extract(epoch FROM max(pr.finished_at))::float FROM payroll_items pi JOIN payroll_runs pr ON pr.id = pi.run_id WHERE pi.employee_id = e.id AND pi.state = 'settled') AS last_paid_at, (p.uid IS NOT NULL) AS payout_ready, comp.units::text AS pay
         FROM employees e LEFT JOIN payout_accounts p ON p.uid = e.uid
         LEFT JOIN compensation comp ON comp.employee_id = e.id AND comp.business_id = e.business_id
        WHERE e.business_id = $1 AND e.state <> 'removed' ORDER BY e.name`,
      [business.id],
    );
    return rows.map((r) => ({ id: r.id, name: r.name, contactKind: r.contact_kind, state: r.state, handle: r.handle, payoutReady: r.recipient_kind === 'external_wallet' || this.payroll.terms().choosePrivacy || r.payout_ready, recipientKind: r.recipient_kind, wallet: r.wallet, network: r.network ?? 'stellar-testnet', asset: r.asset ?? 'USDC', email: r.email ?? (r.contact_kind === 'email' ? r.contact : null), payrollId: r.payroll_id, department: r.department, paymentCount: r.payment_count, lastPaidAt: r.last_paid_at, privacy: r.recipient_kind === 'external_wallet' ? 'public' : 'confidential', pay: seesPay ? r.pay : null }));
  }

  async terms(caller: VerifiedCaller, businessId: string) {
    const business = await this.view(businessId, caller, 'payroll.view');
    const terms = this.payroll.terms();
    const ready = terms.choosePrivacy ? 'EXISTS (SELECT 1 FROM business_treasury_accounts t WHERE t.business_id = b.id)' : 'b.treasury_account IS NOT NULL';
    const { rows } = await this.db.query(`SELECT b.privacy_mode, b.timezone, ${ready} AS treasury_ready FROM businesses b WHERE b.id = $1`, [business.id]);
    const policy = await this.payroll.approvalPolicy(this.db, business.id, caller.uid);
    const bizMembers = await this.team.membersOf(business.canonicalId);
    const eligibleApprovers = await Promise.all(
      bizMembers
        .filter((m) => PAYROLL_APPROVERS.includes(m.role))
        .map(async (m) => {
          const prof = await this.team.profile(m.uid).catch(() => null);
          return {
            uid: m.uid,
            displayName: m.displayName || prof?.displayName || m.uid,
            handle: prof?.handle ?? null,
            role: m.role,
          };
        }),
    );
    return {
      approvalsRequired: policy.approvalsRequired, selfApprove: policy.selfApprove,
      privacy: rows[0].privacy_mode, route: this.payroll.routeFor(rows[0].privacy_mode), asset: terms.asset, decimals: terms.decimals, maxUnits: terms.maxUnits.toString(),
      treasuryReady: rows[0].treasury_ready, timezone: rows[0].timezone, today: this.payroll.today(rows[0].timezone), choosePrivacy: terms.choosePrivacy,
      feeRules: terms.choosePrivacy ? payoutFeeRules() : [],
      eligibleApprovers,
    };
  }

  private async runApprovals(runIds: string[]): Promise<Map<string, Array<{ uid: string; displayName: string | null; handle: string | null; approvedAt: number }>>> {
    const out = new Map<string, Array<{ uid: string; displayName: string | null; handle: string | null; approvedAt: number }>>();
    if (!runIds.length) return out;
    const { rows } = await this.db.query(
      'SELECT run_id, approver_uid, extract(epoch FROM approved_at)::bigint AS approved_at FROM payroll_run_approvals WHERE run_id = ANY($1::uuid[]) ORDER BY approved_at',
      [runIds],
    );
    const profiles = new Map<string, { displayName: string | null; handle: string | null }>();
    for (const r of rows) {
      const uid = r.approver_uid as string;
      if (!profiles.has(uid)) {
        const prof = await this.team.profile(uid).catch(() => null);
        profiles.set(uid, { displayName: prof?.displayName ?? null, handle: prof?.handle ?? null });
      }
      const p = profiles.get(uid)!;
      const list = out.get(r.run_id as string) ?? [];
      list.push({ uid, displayName: p.displayName, handle: p.handle, approvedAt: Number(r.approved_at) });
      out.set(r.run_id as string, list);
    }
    return out;
  }

  async runs(caller: VerifiedCaller, businessId: string) {
    const business = await this.view(businessId, caller, 'payroll.view');
    const { rows } = await this.db.query(
      "SELECT r.*, (SELECT count(*) FROM payroll_items i WHERE i.run_id = r.id AND i.privacy = 'public') AS public_payees, to_char(r.pay_date, 'YYYY-MM-DD') AS pay_day, to_char(r.prepare_on, 'YYYY-MM-DD') AS prepare_day, to_char(r.approve_by, 'YYYY-MM-DD') AS approve_day, (SELECT sum(i.units)::text FROM payroll_items i WHERE i.run_id = r.id) AS total, (SELECT count(*)::int FROM payroll_items i WHERE i.run_id = r.id AND i.privacy = 'confidential') AS confidential_payees, (SELECT coalesce(sum(i.units), 0)::text FROM payroll_items i WHERE i.run_id = r.id AND i.privacy = 'confidential') AS confidential_total, (SELECT coalesce(sum(i.units), 0)::text FROM payroll_items i WHERE i.run_id = r.id AND i.privacy = 'public') AS public_total FROM payroll_runs r WHERE r.business_id = $1 ORDER BY coalesce(r.pay_date, r.prepared_at::date) DESC, r.prepared_at DESC LIMIT 50",
      [business.id],
    );
    const approvalsByRun = await this.runApprovals(rows.map((r) => r.id as string));
    const visible = seesAmounts(business);
    return rows.map((r) => ({
      ...runView(r),
      approvals: approvalsByRun.get(r.id as string) ?? [],
      total: visible ? r.total ?? '0' : null,
      summary: visible ? { confidentialPayees: r.confidential_payees, confidentialUnits: r.confidential_total, publicPayees: Number(r.public_payees), publicUnits: r.public_total } : null,
    }));
  }

  async run(caller: VerifiedCaller, businessId: string, runId: string) {
    const business = await this.view(businessId, caller, 'payroll.view');
    const { rows } = await this.db.query("SELECT *, to_char(pay_date, 'YYYY-MM-DD') AS pay_day, to_char(prepare_on, 'YYYY-MM-DD') AS prepare_day, to_char(approve_by, 'YYYY-MM-DD') AS approve_day FROM payroll_runs WHERE business_id = $1 AND id = $2", [business.id, id(runId)]);
    if (!rows[0]) return null;
    const items = await this.db.query('SELECT i.employee_id, e.name, i.units::text AS units, i.asset, i.account, i.recipient_kind, i.network, e.handle, i.state, i.privacy, i.route, i.tx_hash, i.stage, i.failure FROM payroll_items i JOIN employees e ON e.id = i.employee_id WHERE i.run_id = $1 ORDER BY e.name', [runId]);
    const approvals = (await this.runApprovals([runId])).get(runId) ?? [];
    const total = items.rows.reduce((sum, i) => sum + BigInt(i.units), 0n).toString();
    const visible = seesAmounts(business);
    return { ...runView({ ...rows[0], public_payees: items.rows.filter((i) => i.privacy === 'public').length }), approvals, total: visible ? total : null, maxFees: visible && rows[0].funding === 'treasury' ? feeCeilingTotal(items.rows) : null, summary: visible ? summarize(items.rows) : null, items: visible ? items.rows.map((i) => ({ employeeId: i.employee_id, name: i.name, account: i.account, recipientKind: i.recipient_kind, network: i.network, handle: i.handle, units: i.units, asset: i.asset, state: i.state, privacy: i.privacy, route: i.route, txHash: i.tx_hash, stage: i.stage ?? null, failure: i.failure ?? null })) : null };
  }

  private async masked(caller: VerifiedCaller, businessId: string, view: ScheduleView): Promise<ScheduleView> {
    if (seesAmounts(await this.view(businessId, caller, 'payroll.view'))) return view;
    return { ...view, total: null, scheduleHash: null, lines: view.lines.map((l) => ({ ...l, units: null })) };
  }

  async schedule(caller: VerifiedCaller, businessId: string): Promise<ScheduleView | null> {
    const view = await this.schedules.get(caller, await this.inside(businessId, caller));
    return view ? this.masked(caller, businessId, view) : null;
  }

  async ownWallets(caller: VerifiedCaller): Promise<string[]> {
    const { rows } = await this.db.query<{ account: string }>("SELECT account FROM personal_accounts WHERE uid = $1 AND state = 'active'", [caller.uid]);
    return rows.map((r) => r.account);
  }

  async salaryRecords(caller: VerifiedCaller, payoutIds: string[]): Promise<SalaryRecord[]> {
    if (payoutIds.length > 2_000 || payoutIds.some((value) => !UUID.test(value))) throw new BusinessError('INVALID_INPUT', 'Review the selected payments');
    if (payoutIds.length === 0) return [];
    const { rows } = await this.db.query(
      `SELECT i.payout_id, r.id AS run_id, b.canonical_id, coalesce(i.uid, i.account) AS recipient, i.units::text AS units, i.state, r.state AS run_state, r.period, r.decided_by,
              (r.prepared_by = $1 OR r.decided_by = $1 OR EXISTS (SELECT 1 FROM payroll_run_approvals a WHERE a.run_id = r.id AND a.approver_uid = $1)) AS own_decision
         FROM payroll_items i
         JOIN payroll_runs r ON r.id = i.run_id
         JOIN businesses b ON b.id = r.business_id
        WHERE i.payout_id = ANY($2::uuid[])`,
      [caller.uid, payoutIds],
    );
    const intact = new Map<string, boolean>();
    for (const runId of new Set(rows.map((r) => r.run_id as string))) intact.set(runId, await this.payroll.recordIntact(runId));
    return rows.map((r) => ({
      payoutId: r.payout_id as string,
      businessId: r.canonical_id as string,
      recipient: r.recipient as string,
      units: toTreasuryUnits(r.units as string).toString(),
      period: r.period as string,
      settled: r.state === 'settled',
      approved: r.decided_by !== null && ['executing', 'settled', 'partially_failed'].includes(r.run_state as string),
      intact: intact.get(r.run_id as string) === true,
      ownDecision: r.own_decision === true,
    }));
  }

  async myPayroll(caller: VerifiedCaller): Promise<MyPayroll> {
    const terms = this.payroll.terms();
    const email = caller.emailVerified && caller.email ? normalizeEmail(caller.email) : null;
    const readyRow = await this.db.query(
      "SELECT (EXISTS (SELECT 1 FROM payout_accounts WHERE uid = $1) OR EXISTS (SELECT 1 FROM personal_accounts WHERE uid = $1 AND state = 'active')) AS ready",
      [caller.uid],
    );
    const confidentialReady = readyRow.rows[0]?.ready === true;
    const { rows: empRows } = await this.db.query(
      `SELECT e.id AS employee_id, e.business_id, b.canonical_id, b.name AS business_name, b.privacy_mode, b.timezone,
              e.state, e.department, e.payroll_id,
              comp.units::text AS comp_units,
              s.frequency, to_char(s.first_pay_date, 'YYYY-MM-DD') AS first_day, s.month_last,
              s.prepare_days, s.approve_days, to_char(s.ends_on, 'YYYY-MM-DD') AS end_day,
              s.max_payments, s.interval_count, s.interval_unit,
              s.privacy AS schedule_privacy, s.timezone AS schedule_tz,
              (s.schedule_hash IS NOT NULL AND s.approved_hash = s.schedule_hash) AS schedule_approved,
              sl.units::text AS schedule_units,
              (s.business_id IS NOT NULL AND EXISTS (SELECT 1 FROM payroll_schedule_lines al WHERE al.business_id = s.business_id)) AS schedule_has_lines
         FROM employees e
         JOIN businesses b ON b.id = e.business_id
         LEFT JOIN compensation comp ON comp.business_id = e.business_id AND comp.employee_id = e.id
         LEFT JOIN payroll_schedules s ON s.business_id = e.business_id AND s.state = 'active'
         LEFT JOIN payroll_schedule_lines sl ON sl.business_id = e.business_id AND sl.employee_id = e.id
        WHERE (e.uid = $1 AND e.state = 'linked')
           OR ($2::text IS NOT NULL AND e.state = 'invited' AND e.contact_kind = 'email' AND lower(e.contact) = $2)
        ORDER BY b.name`,
      [caller.uid, email],
    );
    const nowDate = new Date(this.team.now() * 1000);
    const employers: MyPayrollEmployer[] = empRows.map((r) => {
      const onSchedule = Boolean(r.frequency) && (r.schedule_units !== null || !r.schedule_has_lines);
      const tz = (r.schedule_tz as string | null) ?? (r.timezone as string | null) ?? 'UTC';
      let nextPayDate: string | null = null;
      if (onSchedule && r.first_day) {
        const today = todayIn(tz, nowDate);
        const next = upcoming(
          {
            frequency: r.frequency as Frequency,
            firstPayDate: r.first_day as string,
            monthLast: r.month_last === true,
            prepareDays: Number(r.prepare_days ?? 0),
            approveDays: Number(r.approve_days ?? 0),
            endsOn: (r.end_day as string | null) ?? null,
            maxPayments: r.max_payments !== null && r.max_payments !== undefined ? Number(r.max_payments) : null,
            intervalCount: r.interval_count !== null && r.interval_count !== undefined ? Number(r.interval_count) : null,
            intervalUnit: (r.interval_unit as IntervalUnit | null) ?? null,
          },
          today > (r.first_day as string) ? today : (r.first_day as string),
          1,
        );
        nextPayDate = next[0]?.payDate ?? null;
      }
      const privacy = ((onSchedule ? r.schedule_privacy : null) ?? r.privacy_mode ?? null) as 'confidential' | 'public' | null;
      return {
        businessId: (r.canonical_id as string | null) ?? (r.business_id as string),
        businessName: r.business_name as string,
        state: r.state as 'linked' | 'invited',
        department: (r.department as string | null) ?? null,
        payrollId: (r.payroll_id as string | null) ?? null,
        usualPayUnits: (r.schedule_units as string | null) ?? (r.comp_units as string | null) ?? null,
        asset: terms.asset,
        decimals: terms.decimals,
        privacy,
        scheduleFrequency: onSchedule ? (r.frequency as string) : null,
        scheduleApproved: onSchedule && r.schedule_approved === true,
        scheduleIntervalCount: onSchedule && r.interval_count !== null && r.interval_count !== undefined ? Number(r.interval_count) : null,
        scheduleIntervalUnit: onSchedule ? ((r.interval_unit as string | null) ?? null) : null,
        scheduleMonthLast: onSchedule && r.month_last === true,
        scheduleFirstPayDate: onSchedule ? ((r.first_day as string | null) ?? null) : null,
        nextPayDate,
        scheduledUnits: onSchedule ? ((r.schedule_units as string | null) ?? null) : null,
        payoutReady: privacy === 'public' || confidentialReady,
      };
    });

    const { rows: payRows } = await this.db.query(
      `SELECT r.id AS run_id, i.employee_id, b.name AS business_name, r.period,
              to_char(r.pay_date, 'YYYY-MM-DD') AS pay_day,
              i.units::text AS units, i.asset, i.privacy, i.state, r.state AS run_state,
              i.stage, i.tx_hash,
              extract(epoch FROM coalesce(r.finished_at, r.decided_at, r.prepared_at))::float AS paid_at,
              extract(epoch FROM r.prepared_at)::float AS created_at
         FROM payroll_items i
         JOIN payroll_runs r ON r.id = i.run_id
         JOIN businesses b ON b.id = r.business_id
        WHERE i.uid = $1
          AND r.state IN ('approved', 'executing', 'settled', 'partially_failed', 'failed', 'blocked')
          AND i.state <> 'cancelled'
        ORDER BY coalesce(r.pay_date, r.prepared_at::date) DESC, r.prepared_at DESC
        LIMIT 100`,
      [caller.uid],
    );
    const payments: MyPayrollPayment[] = payRows.map((r) => ({
      id: `${r.run_id}:${r.employee_id}`,
      runId: r.run_id as string,
      businessName: r.business_name as string,
      period: r.period as string,
      payDate: (r.pay_day as string | null) ?? null,
      units: r.units as string,
      asset: (r.asset as string) ?? terms.asset,
      decimals: terms.decimals,
      privacy: (r.privacy as 'confidential' | 'public') ?? 'confidential',
      state: r.state as 'pending' | 'submitted' | 'settled' | 'failed',
      runState: r.run_state as string,
      stage: (r.stage as string | null) ?? null,
      txHash: r.privacy === 'public' ? ((r.tx_hash as string | null) ?? null) : null,
      paidAt: r.paid_at !== null && r.paid_at !== undefined ? Number(r.paid_at) : null,
      createdAt: Number(r.created_at),
    }));

    const totalReceivedUnits = payments.reduce((sum, item) => (item.state === 'settled' ? sum + BigInt(item.units) : sum), 0n).toString();
    const needsSetup = payments.some((item) => item.stage === 'awaiting_authorization')
      || employers.some((e) => e.state === 'linked' && e.privacy !== 'public' && !e.payoutReady);

    return {
      involved: employers.length > 0 || payments.length > 0,
      today: todayIn('UTC', nowDate),
      asset: terms.asset,
      decimals: terms.decimals,
      totalReceivedUnits,
      needsSetup,
      employers,
      payments,
    };
  }

  async auditLog(caller: VerifiedCaller, businessId: string, before: string | null) {
    const business = await this.view(businessId, caller, 'audit.view');
    const { rows } = await this.db.query(
      'SELECT id, actor_uid, action, subject, extract(epoch FROM at)::float AS at FROM business_audit WHERE business_id = $1 AND ($2::bigint IS NULL OR id < $2) ORDER BY id DESC LIMIT 100',
      [business.id, before && /^\d{1,18}$/.test(before) ? before : null],
    );
    return rows.map((r) => ({ id: String(r.id), actor: r.actor_uid, action: r.action, subject: r.subject, at: r.at }));
  }

  async provision(
    caller: VerifiedCaller,
    businessId: string,
    preferredMode: 'confidential' | 'public' = 'confidential',
    opts?: { autoTreasury?: boolean },
  ): Promise<boolean> {
    await this.team.provision(caller, businessId, preferredMode, opts);
    return true;
  }

  async ensureTreasury(caller: VerifiedCaller, businessId: string): Promise<boolean> {
    const business = await this.view(businessId, caller, 'payroll.view');
    await this.team.ensureTreasuryAccount(business.id, business.canonicalId);
    return true;
  }

  async inspectBusinessPrivacy(businessId: string) {
    return this.team.inspectPrivacyState(businessId);
  }

  async syncBusinessPrivacyMode(caller: VerifiedCaller, businessId: string, targetMode: 'confidential' | 'public') {
    return this.team.syncPrivacyMode(caller, businessId, targetMode);
  }

  async invite(caller: VerifiedCaller, a: { businessId: string; name: string; email: string }) {
    return this.team.invite(caller, await this.inside(a.businessId, caller), a);
  }

  async resend(caller: VerifiedCaller, businessId: string, employeeId: string) {
    return this.team.resend(caller, await this.inside(businessId, caller), id(employeeId));
  }

  async withdraw(caller: VerifiedCaller, businessId: string, employeeId: string, reason: 'CANCELLED' | 'REVOKED'): Promise<boolean> {
    await this.team.withdraw(caller, await this.inside(businessId, caller), id(employeeId), reason);
    return true;
  }

  async accept(caller: VerifiedCaller, token: string) {
    return this.team.accept(caller, token);
  }

  async remove(caller: VerifiedCaller, businessId: string, employeeId: string): Promise<boolean> {
    await this.team.remove(caller, await this.inside(businessId, caller), id(employeeId));
    return true;
  }

  async setTreasury(caller: VerifiedCaller, businessId: string, account: string): Promise<boolean> {
    await this.payroll.setTreasury(caller, await this.inside(businessId, caller), account);
    return true;
  }

  async setCompensation(caller: VerifiedCaller, businessId: string, employeeId: string, units: string): Promise<boolean> {
    await this.payroll.setCompensation(caller, await this.inside(businessId, caller), id(employeeId), units);
    return true;
  }

  async prepare(
    caller: VerifiedCaller,
    businessId: string,
    period: string,
    lines: PayrollLine[] | null,
    publicConfirmed = false,
    draft?: { id: string; version: number },
    privacy: PaymentPrivacy | null = null,
    approvalConfig?: PayrollApprovalConfig,
  ) {
    return this.payroll.prepare(caller, await this.inside(businessId, caller), period, lines, publicConfirmed, draft, privacy, approvalConfig);
  }

  async cancel(caller: VerifiedCaller, businessId: string, runId: string): Promise<number> {
    return this.payroll.cancel(caller, await this.inside(businessId, caller), id(runId));
  }

  async saveSchedule(caller: VerifiedCaller, businessId: string, input: ScheduleInput, version: number | null): Promise<ScheduleView> {
    const view = await this.schedules.save(caller, await this.inside(businessId, caller), { ...input, endsOn: input.endsOn ?? null, maxPayments: input.maxPayments ?? null, intervalCount: input.intervalCount ?? null, intervalUnit: input.intervalUnit ?? null }, version);
    return this.masked(caller, businessId, view);
  }

  async setPayrollApprovals(caller: VerifiedCaller, businessId: string, approvals: number) {
    await this.payroll.setApprovals(caller, await this.inside(businessId, caller), approvals);
    return this.terms(caller, businessId);
  }

  async setScheduleState(caller: VerifiedCaller, businessId: string, state: 'ACTIVE' | 'PAUSED', version: number): Promise<ScheduleView> {
    return this.masked(caller, businessId, await this.schedules.setState(caller, await this.inside(businessId, caller), state === 'ACTIVE' ? 'active' : 'paused', version));
  }

  async approveSchedule(caller: VerifiedCaller, businessId: string, version: number, hash: string, publicConfirmed = false): Promise<ScheduleView> {
    return this.masked(caller, businessId, await this.schedules.approve(caller, await this.inside(businessId, caller), version, hash, publicConfirmed));
  }

  async removeSchedule(caller: VerifiedCaller, businessId: string, version: number): Promise<boolean> {
    await this.schedules.remove(caller, await this.inside(businessId, caller), version);
    return true;
  }

  async draftNearOrder(caller: VerifiedCaller, businessId: string, runId: string, instructionHash: string): Promise<void> {
    await this.payroll.draftNearOrder(caller, await this.inside(businessId, caller), id(runId), instructionHash);
  }

  async decide(caller: VerifiedCaller, businessId: string, runId: string, decision: 'APPROVED' | 'REJECTED', instructionHash: string, publicConfirmed = false): Promise<boolean> {
    await this.payroll.decide(caller, await this.inside(businessId, caller), id(runId), decision, instructionHash, publicConfirmed);
    return true;
  }

  async relay(caller: VerifiedCaller, a: InvocationRequest & { operationId: string }) {
    if (a.fn === 'confidential_transfer_batch') throw new BusinessError('FORBIDDEN', 'You do not have permission to do this');
    const bound = await this.db.query('SELECT coalesce((SELECT account FROM payout_accounts WHERE uid = $1), (SELECT account FROM personal_accounts WHERE uid = $1)) AS account', [caller.uid]);
    const invocation = parseInvocation({ contract: a.contract, fn: a.fn, args: a.args, auth: a.auth });
    const job = await this.relayer.submit(`u-${a.operationId}`, invocation, { kind: 'user', id: caller.uid, account: bound.rows[0]?.account ?? null });
    return { operationId: job.operationId, state: job.state };
  }
}
