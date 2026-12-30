import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import type { Pool, PoolClient } from 'pg';
import { buildNearPayroll, emailJob, NEAR_PAYROLL_PROVIDER, nearPayrollOrderId, type BusinessRole } from '@obiba/domain';
import type { AlertSink } from '../alerts';
import { authorizers, type RelayCaller, type RelayJob } from '../relayer';
import type { InvocationRequest } from '../soroban';
import { BusinessError, suspicious } from './errors';
import { queueEmail, type Queryable } from './handoff';
import type { PayrollPayoutState, PayrollRail, VerifiedCaller } from './identity';
import { externalNetworkSpec, maxFeeUnits6For, moveFeeCeilingUnits6, privateFeeCeilingUnits6, validateExternalPayout } from './payout-networks';
import { addDays, isDate, isOccurrence, MAX_LEAD_DAYS, todayIn } from './schedule';
import { activeRule } from './schedules';
import type { Team } from './team';

export interface BatchInput {
  businessId: string;
  runId: string;
  batch: number;
  treasury: string;
  recipients: string[];
  units: bigint[];
}

export interface BatchProver {
  readonly requiresConfirmation?: boolean;
  prove(input: BatchInput): Promise<InvocationRequest>;
  provePublic?(input: BatchInput): Promise<InvocationRequest>;
}

export class ProverUnavailable extends Error {}

export const NO_PROVER: BatchProver = {
  async prove() {
    throw new ProverUnavailable('business prover is not configured');
  },
};

export interface RelaySubmitter {
  submit(operationId: string, request: InvocationRequest, caller: RelayCaller): Promise<RelayJob>;
  job(operationId: string): Promise<RelayJob | undefined>;
}

export interface PayrollConfidentialRouteRequest {
  businessId: string;
  callerUid: string;
  recipients: Array<{ reference: string; uid: string | null }>;
}

export interface PayrollConfidentialRoute {
  reference: string;
  providerId: string | null;
  ready: boolean;
  reason: string | null;
}

export type PayrollConfidentialRoutes = (request: PayrollConfidentialRouteRequest) => Promise<PayrollConfidentialRoute[]>;

export interface PayrollOptions {
  now: () => number;
  token: string;
  batchSize: number;
  maxUnits: bigint;
  funding?: PayrollFunding;
  confidentialRoutes?: PayrollConfidentialRoutes | null;
  near?: NearPayrollRail | null;
}

export interface NearPayrollRail {
  networkId: string;
  treasury: string;
  token: string;
  accounts(business: string, orderId: string, count: number): Promise<string[]>;
}

export type PayrollFunding = 'account' | 'treasury';

export const PAYROLL_APPROVERS: BusinessRole[] = ['admin', 'payroll_maker', 'payroll_checker'];

export interface PayrollApprovalConfig {
  requiredApprovals?: number | null;
  approverUids?: string[] | null;
  prepareDays?: number | null;
  approveDays?: number | null;
}

export const PAYROLL_SCHEMA = `
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS funding TEXT NOT NULL DEFAULT 'account' CHECK (funding IN ('account', 'treasury'));
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS reserved_units NUMERIC(39, 0) NOT NULL DEFAULT 0 CHECK (reserved_units >= 0);
ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_state_check;
ALTER TABLE payroll_runs ADD CONSTRAINT payroll_runs_state_check
  CHECK (state IN ('pending_approval', 'rejected', 'approved', 'executing', 'blocked', 'settled', 'partially_failed', 'failed', 'cancelled'));
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS payout_id UUID UNIQUE;
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS stage TEXT;
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS fee_ceiling_units NUMERIC(39, 0) CHECK (fee_ceiling_units >= 0);
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS fee_units NUMERIC(39, 0) CHECK (fee_units >= 0);
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS return_fee_units NUMERIC(39, 0) CHECK (return_fee_units > 0);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS return_fee_at TIMESTAMPTZ;
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS failure TEXT CHECK (failure IS NULL OR failure ~ '^[a-z_]{2,48}$');
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS provider_id TEXT CHECK (provider_id IS NULL OR provider_id ~ '^[a-z0-9][a-z0-9-]{2,40}$');
ALTER TABLE payroll_items DROP CONSTRAINT IF EXISTS payroll_items_state_check;
ALTER TABLE payroll_items ADD CONSTRAINT payroll_items_state_check CHECK (state IN ('pending', 'submitted', 'settled', 'failed', 'cancelled'));
CREATE OR REPLACE FUNCTION payroll_item_run_funding() RETURNS trigger AS $$
BEGIN
  IF (NEW.route IN ('shield_desk', 'treasury_public', 'stellar_withdrawal', 'starknet_withdrawal', 'intents_withdrawal')) IS DISTINCT FROM ((SELECT funding FROM payroll_runs WHERE id = NEW.run_id) = 'treasury')
     OR (NEW.route IN ('shield_desk', 'treasury_public', 'stellar_withdrawal', 'starknet_withdrawal', 'intents_withdrawal')) IS DISTINCT FROM (NEW.payout_id IS NOT NULL) THEN
    RAISE EXCEPTION 'payroll_items_run_funding';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS payroll_items_run_funding ON payroll_items;
CREATE TRIGGER payroll_items_run_funding BEFORE INSERT OR UPDATE OF run_id, route, payout_id ON payroll_items
  FOR EACH ROW EXECUTE FUNCTION payroll_item_run_funding();
`;

export type PaymentPrivacy = 'confidential' | 'public';

interface Item { employee_id: string; uid: string | null; account: string; units: string; privacy: PaymentPrivacy; route: string; asset: string; recipient_kind?: string; network?: string; provider_id?: string | null }

const ROUTES: Record<PaymentPrivacy, string | null> = { confidential: 'stellar_confidential', public: null };
const TREASURY_ROUTES: Record<string, string> = { confidential: 'shield_desk', public: 'treasury_public' };
const EXTERNAL_ROUTE = 'stellar_withdrawal';
const RAILS: Record<string, PayrollRail> = {
  shield_desk: 'CONFIDENTIAL',
  treasury_public: 'PUBLIC_ACCOUNT',
  stellar_withdrawal: 'EXTERNAL_WALLET',
  starknet_withdrawal: 'EXTERNAL_WALLET',
  intents_withdrawal: 'EXTERNAL_WALLET',
};
const FIRST_STAGE: Record<PayrollRail, string> = { CONFIDENTIAL: 'shielding', PUBLIC_ACCOUNT: 'sending', EXTERNAL_WALLET: 'sending' };
const NEAR_APPROVAL_DAYS = 5;
const treasuryRef = (businessId: string) => `treasury:${businessId}`;
export const toTreasuryUnits = (units: string | bigint) => BigInt(units) / 10n;

export const payrollFunding = (value = process.env.CONFIDENTIAL_PAYROLL_FUNDING): PayrollFunding => (value === 'account' ? 'account' : 'treasury');
export const routeFor = (privacy: string): string | null => (privacy === 'confidential' || privacy === 'public' ? ROUTES[privacy] : null);

export const PAYROLL_ASSET = 'USDC';
export const TOKEN_DECIMALS = 7;

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const periodLabel = (p: string) => (p.length === 10 ? `${Number(p.slice(8))} ${MONTHS[Number(p.slice(5, 7)) - 1]} ${p.slice(0, 4)}` : `${MONTHS[Number(p.slice(5)) - 1]} ${p.slice(0, 4)}`);
const UNITS = /^[1-9]\d{0,38}$/;

export interface PayrollLine {
  employeeId: string;
  units: string;
  expectedAccount?: string | null;
}

export interface PreparedRun {
  runId: string;
  instructionHash: string;
  privacy: PaymentPrivacy;
  payees: number;
  notReady: string[];
  alreadyPaid: string[];
  payDate: string | null;
  scheduled: boolean;
  summary?: PayrollSummary;
}

export interface PayrollSummary {
  confidentialPayees: number;
  confidentialUnits: string;
  publicPayees: number;
  publicUnits: string;
}

export function summarize(items: Array<{ privacy: string; units: string }>): PayrollSummary {
  const conf = items.filter((i) => i.privacy === 'confidential');
  const pub = items.filter((i) => i.privacy !== 'confidential');
  const sum = (list: typeof items) => list.reduce((t, i) => t + BigInt(i.units), 0n).toString();
  return { confidentialPayees: conf.length, confidentialUnits: sum(conf), publicPayees: pub.length, publicUnits: sum(pub) };
}

export function stageOf(s: PayrollPayoutState, credit: string | undefined): string {
  if (s.status === 'COMPLETED') return 'completed';
  if (s.status === 'FAILED') return 'action_required';
  if (s.status === 'CANCELLED') return 'cancelled';
  if (s.status === 'SENDING') return s.withdrawalState === 'REVIEW' ? 'action_required' : 'sending';
  if (s.status === 'SHIELDING') return credit === 'batched' ? 'settling' : 'shielding';
  if (s.waitReason === 'account_missing') return 'awaiting_authorization';
  if (s.waitReason === 'account_setup') return 'setting_up';
  return 'shielding';
}

export function instructionHash(run: { businessId: string; period: string; token: string; treasury: string; privacy: string }, items: Item[]): string {
  const sorted = [...items].sort((a, b) => (a.employee_id < b.employee_id ? -1 : 1)).map((i) => [i.employee_id, i.uid, i.account, String(i.units), i.privacy, i.route, i.asset, ...(i.recipient_kind === 'external_wallet' ? [i.recipient_kind, i.network] : [])]);
  const canonical = JSON.stringify({ v: 2, business: run.businessId, period: run.period, token: run.token, treasury: run.treasury, privacy: run.privacy, items: sorted });
  return createHash('sha256').update(canonical).digest('hex');
}

function treasuryConflict(run: Record<string, any>, items: Item[]): boolean {
  const route = TREASURY_ROUTES[run.privacy];
  return !route || items.some((i) => {
    if (i.recipient_kind === 'external_wallet') {
      const check = validateExternalPayout(i.network, i.account);
      return i.privacy !== 'public' || i.uid !== null || i.asset !== 'USDC' || !check.ok || i.route !== check.spec.route;
    }
    return i.privacy !== run.privacy || i.route !== route || !i.uid || i.account !== `personal:${run.privacy}`;
  });
}

function privacyConflict(run: { privacy: string; privacy_mode: string }, items: Item[]): boolean {
  const route = routeFor(run.privacy);
  return run.privacy !== run.privacy_mode || items.some((i) => i.recipient_kind === 'external_wallet' ? i.privacy !== 'public' || i.route !== 'stellar_public' || i.uid !== null || i.network !== 'stellar-testnet' || i.asset !== 'USDC' : i.privacy !== run.privacy || i.route !== route);
}

export class Payroll {
  constructor(
    private readonly team: Team,
    private readonly relayer: RelaySubmitter,
    private readonly prover: BatchProver,
    private readonly alerts: AlertSink,
    private readonly opts: PayrollOptions,
  ) {}

  today(timezone: string): string {
    return todayIn(timezone, new Date(this.opts.now() * 1000));
  }

  get token(): string {
    return this.opts.token;
  }

  terms(): { asset: string; decimals: number; maxUnits: bigint; choosePrivacy: boolean } {
    return { asset: PAYROLL_ASSET, decimals: TOKEN_DECIMALS, maxUnits: this.opts.maxUnits, choosePrivacy: this.opts.funding === 'treasury' };
  }

  routeFor(privacy: string): string | null {
    return this.opts.funding === 'treasury' ? TREASURY_ROUTES[privacy] ?? null : routeFor(privacy);
  }

  private get db(): Pool {
    return this.team.db;
  }

  async approvalPolicy(c: Queryable, businessId: string, _uid: string): Promise<{ approvalsRequired: number; selfApprove: boolean }> {
    const { rows } = await c.query('SELECT payroll_approvals FROM businesses WHERE id = $1', [businessId]);
    const approvalsRequired = Number(rows[0]?.payroll_approvals ?? 1);
    return { approvalsRequired, selfApprove: approvalsRequired < 2 };
  }

  async setApprovals(caller: VerifiedCaller, businessId: string, approvals: number): Promise<void> {
    if (approvals !== 1 && approvals !== 2) throw new BusinessError('INVALID_INPUT', 'Choose one or two approvals');
    await this.team.tx(async (c) => {
      await this.team.require(c, businessId, caller, 'members.manage');
      const updated = await c.query('UPDATE businesses SET payroll_approvals = $2 WHERE id = $1 AND payroll_approvals <> $2', [businessId, approvals]);
      if (updated.rowCount) await this.team.audit(c, businessId, caller.uid, approvals === 2 ? 'payroll.approvals.two' : 'payroll.approvals.one');
    });
  }

  async setTreasury(caller: VerifiedCaller, businessId: string, account: string): Promise<void> {
    if (!StrKey.isValidEd25519PublicKey(account) && !StrKey.isValidContract(account)) throw new BusinessError('INVALID_INPUT', 'Enter a valid account');
    await this.team.tx(async (c) => {
      const { name } = await this.team.require(c, businessId, caller, 'treasury.manage');
      const busy = await c.query("SELECT 1 FROM payroll_runs WHERE business_id = $1 AND state IN ('pending_approval', 'approved', 'executing')", [businessId]);
      if (busy.rowCount) throw new BusinessError('PAYROLL_OPEN', 'Finish or reject open payrolls first');
      await c.query('UPDATE businesses SET treasury_account = $2 WHERE id = $1', [businessId, account]);
      const auditId = await this.team.audit(c, businessId, caller.uid, 'treasury.set');
      for (const admin of await this.team.recipients(c, businessId, ['admin', 'treasury_operator'])) {
        await queueEmail(c, emailJob('BUSINESS_ROLE_CHANGED', { uid: admin }, `confidential:treasury:${auditId}:${admin}`, { businessName: name, memberName: 'Business account', role: null, change: 'CHANGED' }), this.opts.now());
      }
    });
  }

  async setCompensation(caller: VerifiedCaller, businessId: string, employeeId: string, units: string): Promise<void> {
    if (!/^[1-9]\d{0,38}$/.test(units) || BigInt(units) > this.opts.maxUnits) throw new BusinessError('INVALID_INPUT', 'Enter a valid amount');
    await this.team.tx(async (c) => {
      await this.team.require(c, businessId, caller, 'compensation.set');
      const e = await c.query("SELECT 1 FROM employees WHERE id = $1 AND business_id = $2 AND state <> 'removed'", [employeeId, businessId]);
      if (!e.rowCount) throw new BusinessError('NOT_FOUND', 'This person is not on your team');
      await c.query(
        `INSERT INTO compensation (business_id, employee_id, units, currency, set_by, set_at) VALUES ($1, $2, $3, 'USDC', $4, to_timestamp($5))
         ON CONFLICT (business_id, employee_id) DO UPDATE SET units = EXCLUDED.units, set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at`,
        [businessId, employeeId, units, caller.uid, this.opts.now()],
      );
      await this.team.audit(c, businessId, caller.uid, 'compensation.set', employeeId);
    });
  }

  private async items(c: PoolClient, runId: string): Promise<Item[]> {
    const { rows } = await c.query('SELECT employee_id, uid, account, units::text AS units, privacy, route, asset, recipient_kind, network, provider_id FROM payroll_items WHERE run_id = $1 ORDER BY employee_id', [runId]);
    return rows;
  }

  async recordIntact(runId: string): Promise<boolean> {
    return this.team.tx(async (c) => {
      const { rows } = await c.query('SELECT r.business_id, r.period, r.privacy, r.funding, r.instruction_hash, b.treasury_account FROM payroll_runs r JOIN businesses b ON b.id = r.business_id WHERE r.id = $1', [runId]);
      const run = rows[0];
      if (!run) return false;
      const treasury = run.funding === 'treasury' ? treasuryRef(run.business_id) : run.treasury_account;
      const recomputed = instructionHash({ businessId: run.business_id, period: run.period, token: this.opts.token, treasury, privacy: run.privacy }, await this.items(c, runId));
      return recomputed === run.instruction_hash;
    });
  }

  private checkInput(period: string, lines: PayrollLine[] | null): string | null {
    const payDate = isDate(period) ? period : null;
    if (!payDate && !PERIOD.test(period)) throw new BusinessError('INVALID_INPUT', 'Choose a valid pay date');
    if (lines !== null) {
      if (lines.length === 0 || lines.length > 500 || new Set(lines.map((l) => l.employeeId)).size !== lines.length) throw new BusinessError('INVALID_INPUT', 'Choose who to pay');
      if (lines.some((l) => !UNITS.test(l.units) || BigInt(l.units) > this.opts.maxUnits)) throw new BusinessError('INVALID_INPUT', 'Enter a valid amount');
    }
    return payDate;
  }

  async prepare(
    caller: VerifiedCaller,
    businessId: string,
    period: string,
    lines: PayrollLine[] | null = null,
    publicConfirmed = false,
    draft?: { id: string; version: number },
    privacyChoice: PaymentPrivacy | null = null,
    approvalConfig?: PayrollApprovalConfig,
  ): Promise<PreparedRun> {
    return this.prepareRun(caller, businessId, period, lines, publicConfirmed, draft, privacyChoice, null, approvalConfig);
  }

  private async checkApprovalConfig(
    c: PoolClient,
    businessId: string,
    makerUid: string,
    payDate: string | null,
    today: string,
    config?: PayrollApprovalConfig,
  ): Promise<{ requiredApprovals: number; approverUids: string[]; prepareOn: string | null; approveBy: string | null }> {
    const eligible = new Set(await this.team.recipients(c, businessId, PAYROLL_APPROVERS));
    const rawUids = (config?.approverUids ?? []).map((u) => u.trim());
    if (rawUids.some((u) => !u) || new Set(rawUids).size !== rawUids.length) {
      throw new BusinessError('INVALID_INPUT', 'Choose each approver once');
    }
    if (rawUids.some((u) => !eligible.has(u))) {
      throw new BusinessError('INVALID_INPUT', 'Only authorized approvers can be selected');
    }
    const required = config?.requiredApprovals ?? 1;
    if (!Number.isInteger(required) || required < 1 || required > 10) {
      throw new BusinessError('INVALID_INPUT', 'Choose how many approvals are required');
    }
    if (required > 1 || !(await this.approvalPolicy(c, businessId, makerUid)).selfApprove) {
      eligible.delete(makerUid);
      if (rawUids.includes(makerUid)) throw new BusinessError('SAME_PERSON', 'Someone else must approve a payroll you prepared');
    }
    if (rawUids.length > 0 && required > rawUids.length) {
      throw new BusinessError('INVALID_INPUT', 'Select at least as many approvers as required');
    }
    if (rawUids.length === 0 && required > eligible.size) {
      throw new BusinessError('INVALID_INPUT', 'Not enough authorized approvers on your team');
    }
    let prepareOn: string | null = null;
    let approveBy: string | null = null;
    if (config?.prepareDays != null || config?.approveDays != null) {
      const prepareDays = config.prepareDays ?? 0;
      const approveDays = config.approveDays ?? 0;
      if (!Number.isInteger(prepareDays) || !Number.isInteger(approveDays) || prepareDays < 0 || prepareDays > MAX_LEAD_DAYS || approveDays < 0 || approveDays > prepareDays) {
        throw new BusinessError('INVALID_INPUT', 'Choose valid preparation and approval days');
      }
      if (payDate) {
        prepareOn = addDays(payDate, -prepareDays);
        approveBy = addDays(payDate, -approveDays);
        if (prepareOn < today) prepareOn = today;
        if (approveBy < today) approveBy = today;
      }
    }
    return { requiredApprovals: required, approverUids: rawUids, prepareOn, approveBy };
  }

  private async prepareRun(
    caller: VerifiedCaller,
    businessId: string,
    period: string,
    lines: PayrollLine[] | null,
    publicConfirmed: boolean,
    draft: { id: string; version: number } | undefined,
    privacyChoice: PaymentPrivacy | null,
    autoApprove: { approverUid: string; publicConfirmed: boolean } | null,
    approvalConfig?: PayrollApprovalConfig,
  ): Promise<PreparedRun> {
    if (this.opts.funding === 'treasury') return this.prepareTreasury(caller, businessId, period, lines, publicConfirmed, draft, privacyChoice, autoApprove, approvalConfig);
    if (privacyChoice !== null) throw new BusinessError('ROUTE_UNAVAILABLE', 'Choosing payroll privacy is not available yet');
    const payDate = this.checkInput(period, lines);
    return this.team.tx(async (c) => {
      const { name } = await this.team.require(c, businessId, caller, 'payroll.prepare');
      if (autoApprove) await this.team.require(c, businessId, { uid: autoApprove.approverUid, email: null, emailVerified: false, authTime: this.opts.now() }, 'payroll.approve');
      const b = await c.query('SELECT treasury_account, privacy_mode, timezone FROM businesses WHERE id = $1 FOR UPDATE', [businessId]);
      if (draft) {
        const removed = await c.query('DELETE FROM payroll_drafts WHERE id=$1 AND business_id=$2 AND author=$3 AND version=$4', [draft.id, businessId, caller.uid, draft.version]);
        if (!removed.rowCount) throw new BusinessError('STALE_REVIEW', 'Open the latest draft and try again');
      }
      const treasury = b.rows[0]?.treasury_account as string | null;
      const privacy = b.rows[0]?.privacy_mode as PaymentPrivacy;
      const route = routeFor(privacy);
      if (!route) throw new BusinessError('ROUTE_UNAVAILABLE', 'Public payroll is not available yet');
      if (!treasury) throw new BusinessError('NO_TREASURY', 'Set up the business account first');
      const today = todayIn(b.rows[0].timezone, new Date(this.opts.now() * 1000));
      if (payDate && payDate < today && !autoApprove) throw new BusinessError('INVALID_INPUT', 'Choose a pay date from today', 'payDate');
      const approvalCfg = autoApprove ? { requiredApprovals: 1, approverUids: [] as string[], prepareOn: null, approveBy: null } : await this.checkApprovalConfig(c, businessId, caller.uid, payDate, today, approvalConfig);
      const { rows } = await c.query(
        `SELECT e.id AS employee_id, e.uid, CASE WHEN e.recipient_kind = 'external_wallet' THEN e.wallet ELSE p.account END AS account, e.recipient_kind, coalesce(e.network, 'stellar-testnet') AS network, comp.units::text AS units, coalesce(comp.currency, 'USDC') AS asset
           FROM employees e LEFT JOIN compensation comp ON comp.employee_id = e.id AND comp.business_id = e.business_id
           LEFT JOIN payout_accounts p ON p.uid = e.uid
          WHERE e.business_id = $1 AND e.state = 'linked' ORDER BY e.id`,
        [businessId],
      );
      const entitled = new Set((await c.query('SELECT employee_id FROM payroll_entitlements WHERE business_id = $1 AND period = $2', [businessId, period])).rows.map((r) => r.employee_id as string));
      const byId = new Map(rows.map((r) => [r.employee_id as string, r]));
      let candidates: Item[];
      let notReady: string[];
      if (lines) {
        if (lines.some((l) => !byId.get(l.employeeId)?.account)) throw new BusinessError('RECIPIENT_NOT_READY', 'Someone on this payroll is no longer ready');
        if (lines.some((line) => {
          const recipient = byId.get(line.employeeId)!;
          return recipient.recipient_kind === 'external_wallet' && recipient.account !== line.expectedAccount;
        })) throw new BusinessError('STALE_REVIEW', 'A recipient changed. Review the payroll again');
        candidates = lines.map((l) => ({ ...byId.get(l.employeeId)!, units: l.units, privacy: byId.get(l.employeeId)!.recipient_kind === 'external_wallet' ? 'public' : privacy, route: byId.get(l.employeeId)!.recipient_kind === 'external_wallet' ? 'stellar_public' : route }) as Item);
        notReady = [];
      } else {
        candidates = rows.filter((r) => r.account && r.units).map((r) => ({ ...r, privacy: r.recipient_kind === 'external_wallet' ? 'public' : privacy, route: r.recipient_kind === 'external_wallet' ? 'stellar_public' : route })) as Item[];
        notReady = rows.filter((r) => !r.account).map((r) => r.employee_id as string);
      }
      const alreadyPaid = candidates.filter((i) => entitled.has(i.employee_id)).map((i) => i.employee_id);
      const ready = candidates.filter((i) => !entitled.has(i.employee_id));
      if (lines && !autoApprove && alreadyPaid.length) throw new BusinessError('ALREADY_PAID', 'Someone here is already on a payroll for this date', alreadyPaid[0]!);
      if (ready.length === 0) {
        if (alreadyPaid.length) throw new BusinessError('ALREADY_PAID', 'Everyone here is already on a payroll for this date');
        throw new BusinessError('NO_PAYEES', 'Nobody on this payroll is ready to be paid');
      }
      if (ready.some((i) => i.recipient_kind === 'external_wallet') && (!publicConfirmed || !lines)) throw new BusinessError('INVALID_INPUT', 'Confirm the public payroll payouts');
      const schedule = payDate ? await activeRule(c, businessId) : null;
      const scheduled = !!schedule && isOccurrence(schedule, payDate!);
      const runId = randomUUID();
      const hash = instructionHash({ businessId, period, token: this.opts.token, treasury, privacy }, ready);
      await c.query(
        `INSERT INTO payroll_runs (id, business_id, period, state, instruction_hash, payees, prepared_by, prepared_at, privacy, pay_date, scheduled, public_confirmed, required_approvals, approver_uids, prepare_on, approve_by)
         VALUES ($1, $2, $3, 'pending_approval', $4, $5, $6, to_timestamp($7), $8, $9, $10, $11, $12, $13, $14, $15)`,
        [runId, businessId, period, hash, ready.length, caller.uid, this.opts.now(), privacy, payDate, scheduled, publicConfirmed, approvalCfg.requiredApprovals, approvalCfg.approverUids, approvalCfg.prepareOn, approvalCfg.approveBy],
      );
      for (const item of ready) {
        const claimed = await c.query(
          'INSERT INTO payroll_entitlements (business_id, employee_id, period, run_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
          [businessId, item.employee_id, period, runId],
        );
        if (!claimed.rowCount) throw new BusinessError('ALREADY_PAID', 'Someone here is already on a payroll for this date');
        await c.query(
          `INSERT INTO payroll_items (run_id, employee_id, uid, account, units, state, privacy, route, asset, verified_at, recipient_kind, network)
           VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, to_timestamp($9), $10, $11)`,
          [runId, item.employee_id, item.uid, item.account, item.units, item.privacy, item.route, item.asset, this.opts.now(), item.recipient_kind ?? 'obiba_account', item.network ?? 'stellar-testnet'],
        );
      }
      await this.team.audit(c, businessId, caller.uid, 'payroll.prepared', runId);
      await this.team.audit(c, businessId, caller.uid, `payroll.route.${route}`, runId);
      if (autoApprove) {
        await this.approveLocked(c, businessId, runId, autoApprove.approverUid, hash, autoApprove.publicConfirmed, name, true);
      } else {
        const facts = { businessName: name, runId, period: periodLabel(period) };
        const checkers = approvalCfg.approverUids.length
          ? approvalCfg.approverUids.filter((u) => u !== caller.uid)
          : approvalCfg.requiredApprovals > 1
            ? await this.team.recipients(c, businessId, PAYROLL_APPROVERS, [caller.uid])
            : (await this.approvalPolicy(c, businessId, caller.uid)).selfApprove
              ? []
              : await this.team.recipients(c, businessId, ['payroll_checker'], [caller.uid]);
        for (const checker of checkers) {
          await queueEmail(c, emailJob('PAYROLL_APPROVAL_REQUIRED', { uid: checker }, `confidential:payroll:${runId}:approval:${checker}`, { ...facts, payees: ready.length }), this.opts.now());
        }
      }
      return { runId, instructionHash: hash, privacy, payees: ready.length, notReady, alreadyPaid, payDate, scheduled };
    });
  }

  private async routeConfidential(c: PoolClient, items: Item[], canonicalId: string, callerUid: string): Promise<void> {
    const payees = items.filter((i) => i.recipient_kind !== 'external_wallet');
    if (payees.length === 0) return;
    const resolve = this.opts.confidentialRoutes;
    if (!resolve) return;
    const routes = await resolve({
      businessId: canonicalId,
      callerUid,
      recipients: payees.map((i) => ({ reference: i.employee_id, uid: i.uid })),
    }).catch(() => null);
    if (!routes) throw new BusinessError('ROUTE_UNAVAILABLE', 'Confidential payments are unavailable right now');
    const byReference = new Map(routes.map((route) => [route.reference, route]));
    const notReadyIds: string[] = [];
    for (const item of payees) {
      const route = byReference.get(item.employee_id);
      if (!route || !route.ready || !route.providerId) {
        notReadyIds.push(item.employee_id);
        continue;
      }
      item.provider_id = route.providerId;
    }
    if (notReadyIds.length > 0) {
      const { rows } = await c.query<{ name: string }>(
        'SELECT name FROM employees WHERE id = ANY($1::uuid[]) ORDER BY name',
        [notReadyIds],
      );
      const names = rows.map((r) => r.name).filter(Boolean).slice(0, 5);
      const label = names.length ? `: ${names.join(', ')}${notReadyIds.length > names.length ? '…' : ''}` : '';
      throw new BusinessError('RECIPIENT_NOT_READY', `Cannot receive confidential payroll yet${label}`);
    }
  }

  async verifyApprover(businessId: string, uid: string): Promise<boolean> {
    const { rows } = await this.db.query<{ canonical_id: string | null }>('SELECT canonical_id FROM businesses WHERE id = $1', [businessId]);
    const canonicalId = rows[0]?.canonical_id;
    if (!canonicalId) return false;
    const access = await this.team.funding.access(canonicalId, uid).catch(() => null);
    return Boolean(access && access.actions.includes('payroll.approve'));
  }

  private async prepareTreasury(
    caller: VerifiedCaller,
    businessId: string,
    period: string,
    lines: PayrollLine[] | null,
    publicConfirmed: boolean,
    draft: { id: string; version: number } | undefined,
    privacyChoice: PaymentPrivacy | null,
    autoApprove: { approverUid: string; publicConfirmed: boolean } | null,
    approvalConfig?: PayrollApprovalConfig,
  ): Promise<PreparedRun> {
    const payDate = this.checkInput(period, lines);
    if (privacyChoice !== null && !TREASURY_ROUTES[privacyChoice]) throw new BusinessError('INVALID_INPUT', 'Choose public or confidential payroll');
    return this.team.tx(async (c) => {
      const { name } = await this.team.require(c, businessId, caller, 'payroll.prepare');
      if (autoApprove) await this.team.require(c, businessId, { uid: autoApprove.approverUid, email: null, emailVerified: false, authTime: this.opts.now() }, 'payroll.approve');
      const b = await c.query('SELECT privacy_mode, timezone, canonical_id FROM businesses WHERE id = $1 FOR UPDATE', [businessId]);
      if (draft) {
        const removed = await c.query('DELETE FROM payroll_drafts WHERE id=$1 AND business_id=$2 AND author=$3 AND version=$4', [draft.id, businessId, caller.uid, draft.version]);
        if (!removed.rowCount) throw new BusinessError('STALE_REVIEW', 'Open the latest draft and try again');
      }
      const privacy = (privacyChoice ?? b.rows[0]?.privacy_mode) as PaymentPrivacy;
      const route = TREASURY_ROUTES[privacy];
      if (!route) throw new BusinessError('INVALID_INPUT', 'Choose public or confidential payroll');
      if (this.opts.near && privacy !== 'confidential') throw new BusinessError('ROUTE_UNAVAILABLE', 'Choose confidential payroll');
      const today = todayIn(b.rows[0].timezone, new Date(this.opts.now() * 1000));
      if (payDate && payDate < today && !autoApprove) throw new BusinessError('INVALID_INPUT', 'Choose a pay date from today', 'payDate');
      const approvalCfg = autoApprove ? { requiredApprovals: 1, approverUids: [] as string[], prepareOn: null, approveBy: null } : await this.checkApprovalConfig(c, businessId, caller.uid, payDate, today, approvalConfig);
      const { rows } = await c.query(
        `SELECT e.id AS employee_id, e.uid, e.wallet, e.recipient_kind, coalesce(e.network, 'stellar-testnet') AS network, comp.units::text AS units, coalesce(e.asset, comp.currency, 'USDC') AS asset
           FROM employees e LEFT JOIN compensation comp ON comp.employee_id = e.id AND comp.business_id = e.business_id
          WHERE e.business_id = $1 AND e.state = 'linked' ORDER BY e.id`,
        [businessId],
      );
      const toItem = (r: Record<string, any>, units: string): Item => {
        if (r.recipient_kind === 'external_wallet') {
          const spec = externalNetworkSpec(r.network);
          return {
            employee_id: r.employee_id,
            uid: null,
            account: r.wallet ?? '',
            units,
            privacy: 'public',
            route: spec?.route ?? EXTERNAL_ROUTE,
            asset: r.asset,
            recipient_kind: 'external_wallet',
            network: r.network,
          };
        }
        return { employee_id: r.employee_id, uid: r.uid, account: `personal:${privacy}`, units, privacy, route, asset: 'USDC', recipient_kind: 'obiba_account', network: 'stellar-testnet' };
      };
      const byId = new Map(rows.map((r) => [r.employee_id as string, r]));
      let candidates: Item[];
      if (lines) {
        if (lines.some((l) => !byId.has(l.employeeId))) throw new BusinessError('RECIPIENT_NOT_READY', 'Someone on this payroll is no longer ready');
        if (lines.some((line) => {
          const recipient = byId.get(line.employeeId)!;
          return recipient.recipient_kind === 'external_wallet' && recipient.wallet !== line.expectedAccount;
        })) throw new BusinessError('STALE_REVIEW', 'A recipient changed. Review the payroll again');
        candidates = lines.map((l) => toItem(byId.get(l.employeeId)!, l.units));
      } else {
        candidates = rows.filter((r) => r.units).map((r) => toItem(r, r.units));
      }
      if (candidates.some((i) => !UNITS.test(i.units) || BigInt(i.units) % 10n !== 0n || BigInt(i.units) > this.opts.maxUnits)) throw new BusinessError('INVALID_INPUT', 'Enter a valid amount');
      for (const item of candidates) {
        if (item.recipient_kind !== 'external_wallet') continue;
        const check = validateExternalPayout(item.network, item.account);
        if (!check.ok || item.asset !== 'USDC') {
          throw new BusinessError('RECIPIENT_NOT_READY', check.ok ? 'Unsupported payout asset' : check.error);
        }
        if (BigInt(item.units) < check.spec.minUnits7) {
          throw new BusinessError('INVALID_INPUT', `Minimum payout for ${check.spec.networkName} is $${Number(check.spec.minUnits7) / 10_000_000}`);
        }
        item.account = check.address;
        item.network = check.spec.network;
        item.route = check.spec.route;
      }
      const entitled = new Set((await c.query('SELECT employee_id FROM payroll_entitlements WHERE business_id = $1 AND period = $2', [businessId, period])).rows.map((r) => r.employee_id as string));
      const alreadyPaid = candidates.filter((i) => entitled.has(i.employee_id)).map((i) => i.employee_id);
      const ready = candidates.filter((i) => !entitled.has(i.employee_id));
      if (lines && !autoApprove && alreadyPaid.length) throw new BusinessError('ALREADY_PAID', 'Someone here is already on a payroll for this date', alreadyPaid[0]!);
      if (ready.length === 0) {
        if (alreadyPaid.length) throw new BusinessError('ALREADY_PAID', 'Everyone here is already on a payroll for this date');
        throw new BusinessError('NO_PAYEES', 'Nobody on this payroll is ready to be paid');
      }
      if (ready.some((i) => i.recipient_kind === 'external_wallet') && (!publicConfirmed || !lines)) throw new BusinessError('INVALID_INPUT', 'Confirm the public payroll payouts');
      if (this.opts.near && ready.some((i) => i.recipient_kind === 'external_wallet')) throw new BusinessError('ROUTE_UNAVAILABLE', 'Everyone on this payroll needs an Obiba account');
      if (privacy === 'confidential') await this.routeConfidential(c, ready, String(b.rows[0].canonical_id), caller.uid);
      const schedule = payDate ? await activeRule(c, businessId) : null;
      const scheduled = !!schedule && isOccurrence(schedule, payDate!);
      const runId = randomUUID();
      const hash = instructionHash({ businessId, period, token: this.opts.token, treasury: treasuryRef(businessId), privacy }, ready);
      await c.query(
        `INSERT INTO payroll_runs (id, business_id, period, state, instruction_hash, payees, prepared_by, prepared_at, privacy, pay_date, scheduled, public_confirmed, funding, required_approvals, approver_uids, prepare_on, approve_by)
         VALUES ($1, $2, $3, 'pending_approval', $4, $5, $6, to_timestamp($7), $8, $9, $10, $11, 'treasury', $12, $13, $14, $15)`,
        [runId, businessId, period, hash, ready.length, caller.uid, this.opts.now(), privacy, payDate, scheduled, publicConfirmed, approvalCfg.requiredApprovals, approvalCfg.approverUids, approvalCfg.prepareOn, approvalCfg.approveBy],
      );
      for (const item of ready) {
        const claimed = await c.query(
          'INSERT INTO payroll_entitlements (business_id, employee_id, period, run_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
          [businessId, item.employee_id, period, runId],
        );
        if (!claimed.rowCount) throw new BusinessError('ALREADY_PAID', 'Someone here is already on a payroll for this date');
        await c.query(
          `INSERT INTO payroll_items (run_id, employee_id, uid, account, units, state, privacy, route, asset, verified_at, recipient_kind, network, payout_id, stage, provider_id)
           VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, to_timestamp($9), $10, $11, $12, 'preparing', $13)`,
          [runId, item.employee_id, item.uid, item.account, item.units, item.privacy, item.route, item.asset, this.opts.now(), item.recipient_kind, item.network, randomUUID(), item.provider_id ?? null],
        );
      }
      await this.team.audit(c, businessId, caller.uid, 'payroll.prepared', runId);
      await this.team.audit(c, businessId, caller.uid, `payroll.route.treasury_${privacy}`, runId);
      if (autoApprove && this.opts.near) {
        await queueEmail(c, emailJob('PAYROLL_APPROVAL_REQUIRED', { uid: autoApprove.approverUid }, `confidential:payroll:${runId}:approval:${autoApprove.approverUid}`, { businessName: name, runId, period: periodLabel(period), payees: ready.length }), this.opts.now());
      } else if (autoApprove) {
        await this.approveLocked(c, businessId, runId, autoApprove.approverUid, hash, autoApprove.publicConfirmed, name, true);
      } else {
        const facts = { businessName: name, runId, period: periodLabel(period) };
        const checkers = approvalCfg.approverUids.length
          ? approvalCfg.approverUids.filter((u) => u !== caller.uid)
          : approvalCfg.requiredApprovals > 1
            ? await this.team.recipients(c, businessId, PAYROLL_APPROVERS, [caller.uid])
            : (await this.approvalPolicy(c, businessId, caller.uid)).selfApprove
              ? []
              : await this.team.recipients(c, businessId, ['payroll_checker'], [caller.uid]);
        for (const checker of checkers) {
          await queueEmail(c, emailJob('PAYROLL_APPROVAL_REQUIRED', { uid: checker }, `confidential:payroll:${runId}:approval:${checker}`, { ...facts, payees: ready.length }), this.opts.now());
        }
      }
      return { runId, instructionHash: hash, privacy, payees: ready.length, notReady: [], alreadyPaid, payDate, scheduled, summary: summarize(ready) };
    });
  }

  async prepareScheduled(preparedByUid: string, approverUid: string, businessId: string, payDate: string, lines: PayrollLine[], publicConfirmed: boolean, approvedPublic: boolean, privacy: PaymentPrivacy | null): Promise<PreparedRun> {
    const caller: VerifiedCaller = { uid: preparedByUid, email: null, emailVerified: false, authTime: this.opts.now() };
    return this.prepareRun(caller, businessId, payDate, lines, publicConfirmed, undefined, this.opts.funding === 'treasury' ? privacy : null, { approverUid, publicConfirmed: approvedPublic });
  }

  private async verifyPendingLocked(c: PoolClient, businessId: string, runId: string, actorUid: string, reviewedHash: string, bypassApprovalList = false) {
    const { rows } = await c.query('SELECT r.*, b.treasury_account, b.privacy_mode, b.payroll_approvals FROM payroll_runs r JOIN businesses b ON b.id = r.business_id WHERE r.id = $1 AND r.business_id = $2 FOR UPDATE OF r', [runId, businessId]);
    const run = rows[0];
    if (!run || run.state !== 'pending_approval') throw new BusinessError('NOT_PENDING', 'This payroll is not waiting for approval');
    const requiredApprovals = Number(run.required_approvals ?? 1);
    const approverUids: string[] = Array.isArray(run.approver_uids) ? (run.approver_uids as string[]) : [];
    const own = run.prepared_by === actorUid;
    if (own && (requiredApprovals > 1 || Number(run.payroll_approvals) >= 2)) {
      throw new BusinessError('SAME_PERSON', 'Someone else must approve a payroll you prepared');
    }
    if (!bypassApprovalList && approverUids.length > 0 && !approverUids.includes(actorUid)) {
      throw new BusinessError('FORBIDDEN', 'You are not listed as an approver for this payroll');
    }
    const items = await this.items(c, runId);
    const funded = run.funding === 'treasury';
    if (funded ? treasuryConflict(run, items) : privacyConflict(run, items)) {
      await this.team.audit(c, businessId, actorUid, 'payroll.privacy_mismatch', runId);
      await this.alerts.fire({ rule: 'payroll_privacy_mismatch', severity: 'page', summary: 'Payroll privacy does not match the business privacy mode', metrics: { stage: 'approve' }, at: this.opts.now() });
      throw suspicious(4202);
    }
    const recomputed = instructionHash({ businessId, period: run.period, token: this.opts.token, treasury: funded ? treasuryRef(businessId) : run.treasury_account, privacy: run.privacy }, items);
    if (recomputed !== run.instruction_hash) {
      await this.team.audit(c, businessId, actorUid, 'payroll.hash_mismatch', runId);
      await this.alerts.fire({ rule: 'payroll_instruction_mismatch', severity: 'page', summary: 'Stored payroll items do not match the prepared instruction', metrics: { stage: 'approve' }, at: this.opts.now() });
      throw suspicious(4201);
    }
    if (reviewedHash !== run.instruction_hash) throw new BusinessError('STALE_REVIEW', 'This payroll changed. Review it again');
    return { run, items, own, funded, requiredApprovals, approverUids };
  }

  private async approveLocked(c: PoolClient, businessId: string, runId: string, approverUid: string, reviewedHash: string, publicConfirmed: boolean, name: string, auto = false): Promise<void> {
    const { run, items, own, funded, requiredApprovals, approverUids } = await this.verifyPendingLocked(c, businessId, runId, approverUid, reviewedHash, auto);
    if (items.some((i) => i.recipient_kind === 'external_wallet') && (!run.public_confirmed || !publicConfirmed)) throw new BusinessError('INVALID_INPUT', 'Confirm the public payroll payouts');
    if (!auto) {
      const given = await c.query('SELECT approver_uid AS uid, extract(epoch FROM approved_at)::float8 AS at FROM payroll_run_approvals WHERE run_id = $1', [runId]);
      const { lapsed } = await this.team.approvals(c, businessId, given.rows);
      if (lapsed.size) await c.query('DELETE FROM payroll_run_approvals WHERE run_id = $1 AND approver_uid = ANY($2::text[])', [runId, [...lapsed]]);
      const dup = await c.query('SELECT 1 FROM payroll_run_approvals WHERE run_id = $1 AND approver_uid = $2', [runId, approverUid]);
      if (dup.rowCount) throw new BusinessError('ALREADY_APPROVED', 'You already approved this payroll');
    }
    await c.query(
      'INSERT INTO payroll_run_approvals (run_id, approver_uid, approved_public, approved_at) VALUES ($1, $2, $3, to_timestamp($4)) ON CONFLICT DO NOTHING',
      [runId, approverUid, publicConfirmed, this.opts.now()],
    );
    if (!auto && requiredApprovals > 1) {
      const eligible = new Set(await this.team.recipients(c, businessId, PAYROLL_APPROVERS, [run.prepared_by]));
      const allowedSet = approverUids.length > 0 ? new Set(approverUids.filter((u) => eligible.has(u))) : eligible;
      const recorded = (await c.query('SELECT approver_uid FROM payroll_run_approvals WHERE run_id = $1', [runId])).rows
        .map((r) => r.approver_uid as string)
        .filter((u) => allowedSet.has(u));
      if (recorded.length < requiredApprovals) {
        await this.team.audit(c, businessId, approverUid, 'payroll.approval_recorded', runId);
        const facts = { businessName: name, runId, period: periodLabel(run.period) };
        const done = new Set(recorded);
        for (const uid of [...allowedSet].filter((u) => !done.has(u))) {
          await queueEmail(c, emailJob('PAYROLL_APPROVAL_REQUIRED', { uid }, `confidential:payroll:${runId}:approval:${recorded.length}:${uid}`, { ...facts, payees: items.length }), this.opts.now());
        }
        return;
      }
    }
    if (this.opts.near && !(await this.team.funding.nearOrderApproved?.(runId, run.instruction_hash))) throw new BusinessError('FORBIDDEN', 'The business owner must approve this payroll');
    if (funded) await this.reserve(c, businessId, runId, items);
    await c.query("UPDATE payroll_runs SET state = 'approved', decided_by = $2, decided_at = to_timestamp($3), public_approved = $4, self_approved = $5 WHERE id = $1", [runId, approverUid, this.opts.now(), publicConfirmed, own]);
    await this.team.audit(c, businessId, approverUid, 'payroll.approved', runId);
    const facts = { businessName: name, runId, period: periodLabel(run.period) };
    const to = new Set([run.prepared_by as string, ...(await this.team.recipients(c, businessId, ['admin'], [approverUid]))]);
    for (const uid of to) await queueEmail(c, emailJob('PAYROLL_DECIDED', { uid }, `confidential:payroll:${runId}:decided:${uid}`, { ...facts, decision: 'APPROVED' }), this.opts.now());
  }

  async decide(caller: VerifiedCaller, businessId: string, runId: string, decision: 'APPROVED' | 'REJECTED', reviewedHash: string, publicConfirmed = false): Promise<void> {
    await this.team.tx(async (c) => {
      const { name } = await this.team.require(c, businessId, caller, 'payroll.approve');
      if (decision === 'APPROVED') {
        await this.approveLocked(c, businessId, runId, caller.uid, reviewedHash, publicConfirmed, name);
        return;
      }
      const { run, own } = await this.verifyPendingLocked(c, businessId, runId, caller.uid, reviewedHash);
      await c.query("UPDATE payroll_runs SET state = 'rejected', decided_by = $2, decided_at = to_timestamp($3), public_approved = $4, self_approved = $5 WHERE id = $1", [runId, caller.uid, this.opts.now(), false, own]);
      await c.query('DELETE FROM payroll_entitlements WHERE run_id = $1', [runId]);
      await this.team.audit(c, businessId, caller.uid, 'payroll.rejected', runId);
      const facts = { businessName: name, runId, period: periodLabel(run.period) };
      const to = new Set([run.prepared_by as string, ...(await this.team.recipients(c, businessId, ['admin'], [caller.uid]))]);
      for (const uid of to) await queueEmail(c, emailJob('PAYROLL_DECIDED', { uid }, `confidential:payroll:${runId}:decided:${uid}`, { ...facts, decision: 'REJECTED' }), this.opts.now());
    });
  }

  async draftNearOrder(caller: VerifiedCaller, businessId: string, runId: string, reviewedHash: string): Promise<void> {
    const near = this.opts.near;
    if (!near) return;
    await this.team.tx(async (c) => {
      await this.team.require(c, businessId, caller, 'payroll.approve');
      const { run, items } = await this.verifyPendingLocked(c, businessId, runId, caller.uid, reviewedHash);
      if (run.funding !== 'treasury' || items.some((i) => i.provider_id !== NEAR_PAYROLL_PROVIDER || !i.uid)) throw new BusinessError('ROUTE_UNAVAILABLE', 'Prepare this payroll again');
      const { rows } = await c.query("SELECT b.canonical_id, b.timezone, to_char(r.pay_date, 'YYYY-MM-DD') AS pay_day FROM payroll_runs r JOIN businesses b ON b.id = r.business_id WHERE r.id = $1", [runId]);
      const { canonical_id: canonicalId, timezone, pay_day: payDay } = rows[0];
      if (payDay && payDay > addDays(todayIn(timezone, new Date(this.opts.now() * 1000)), NEAR_APPROVAL_DAYS)) {
        throw new BusinessError('TOO_EARLY', `Approve this payroll within ${NEAR_APPROVAL_DAYS} days of the pay date`);
      }
      const treasury = await this.team.funding.nearTreasury?.(canonicalId);
      if (treasury?.state !== 'ACTIVE') throw new BusinessError('ROUTE_UNAVAILABLE', 'Your Treasury is still being set up');
      const accounts = await this.team.funding.nearPayoutAccounts!(items.map((i) => i.uid!));
      const { rows: ids } = await c.query('SELECT employee_id, payout_id FROM payroll_items WHERE run_id = $1', [runId]);
      const payouts = new Map(ids.map((r) => [r.employee_id as string, r.payout_id as string]));
      const payees = items.map((i) => ({ payoutId: payouts.get(i.employee_id)!, employeeId: i.employee_id, uid: i.uid!, account: accounts.get(i.uid!) ?? '', units: toTreasuryUnits(i.units).toString() }));
      if (payees.some((p) => !p.account)) throw new BusinessError('RECIPIENT_NOT_READY', 'Someone on this payroll is no longer ready');
      const orderId = nearPayrollOrderId(runId, run.instruction_hash);
      const runAccount = await near.accounts(treasury.chainId, orderId, 1).then((a) => a[0], () => undefined);
      if (!runAccount) throw new BusinessError('ROUTE_UNAVAILABLE', 'Payroll is unavailable right now');
      const draft = buildNearPayroll({
        networkId: near.networkId, treasury: near.treasury, token: near.token, business: treasury.chainId, orderId, runAccount,
        policyVersion: treasury.policyVersion, salt: randomBytes(32).toString('hex'), payees, nowMs: this.opts.now() * 1000,
      });
      const status = await this.team.funding.draftNearOrder!({ runId, businessId: canonicalId, instructionHash: run.instruction_hash, body: draft.order, digest: draft.digest, salt: draft.salt, lines: draft.lines });
      if (status !== 'OK' && status !== 'KEPT') throw new BusinessError('STALE_REVIEW', 'This payroll changed. Review it again');
    });
  }

  async executeDue(limit = 20): Promise<number> {
    const { rows } = await this.db.query(
      `SELECT r.id FROM payroll_runs r JOIN businesses b ON b.id = r.business_id
        WHERE r.state = 'approved' AND (r.pay_date IS NULL OR r.pay_date <= (to_timestamp($1) AT TIME ZONE b.timezone)::date)
        ORDER BY r.pay_date NULLS FIRST, r.decided_at LIMIT $2`,
      [this.opts.now(), limit],
    );
    let failed = 0;
    let sent = 0;
    for (const row of rows) {
      try {
        if ((await this.execute(row.id)) === 'executing') sent += 1;
      } catch {
        failed += 1;
      }
    }
    if (failed) await this.alerts.fire({ rule: 'payroll_execute_failed', severity: 'page', summary: 'An approved payroll could not be started', metrics: { failed }, at: this.opts.now() });
    return sent;
  }

  async execute(runId: string): Promise<'executing' | 'blocked' | 'skipped'> {
    const { rows } = await this.db.query(
      "SELECT r.*, to_char(r.pay_date, 'YYYY-MM-DD') AS pay_day, b.treasury_account, b.name, b.privacy_mode, b.timezone, b.canonical_id, b.payroll_approvals FROM payroll_runs r JOIN businesses b ON b.id = r.business_id WHERE r.id = $1",
      [runId],
    );
    const run = rows[0];
    if (!run || run.state !== 'approved') return 'skipped';
    if (run.pay_day && run.pay_day > todayIn(run.timezone, new Date(this.opts.now() * 1000))) return 'skipped';
    if (Number(run.payroll_approvals) >= 2 && run.prepared_by === run.decided_by) {
      return this.block(run, 'approval_invalid', 'warn');
    }
    if (Number(run.required_approvals) > 1) {
      const eligible = await this.team.recipients(this.db, run.business_id, PAYROLL_APPROVERS, [run.prepared_by]);
      const { rows: approvals } = await this.db.query(
        'SELECT count(*)::int AS total FROM payroll_run_approvals WHERE run_id = $1 AND approver_uid = ANY($2::text[])',
        [run.id, run.approver_uids.length ? eligible.filter((uid) => run.approver_uids.includes(uid)) : eligible],
      );
      if (approvals[0].total < Number(run.required_approvals)) return this.block(run, 'approval_invalid', 'warn');
    }
    const standing = await this.approvalStanding(run);
    if (standing === 'held') return 'skipped';
    if (standing === 'lapsed') return this.block(run, 'approval_invalid', 'warn');
    if (run.funding === 'treasury') return this.executeTreasury(run);
    const client = await this.db.connect();
    let items: Item[];
    try {
      items = await this.items(client, runId);
    } finally {
      client.release();
    }
    const treasury = run.treasury_account as string;
    const recomputed = instructionHash({ businessId: run.business_id, period: run.period, token: this.opts.token, treasury, privacy: run.privacy }, items);
    if (recomputed !== run.instruction_hash) return this.block(run, 'instruction_mismatch', 'page');
    if (privacyConflict(run, items)) return this.block(run, 'privacy_mismatch', 'page');
    if (items.some((i) => i.recipient_kind === 'external_wallet') && (!run.public_confirmed || !run.public_approved)) return this.block(run, 'public_not_approved', 'page');
    if (routeFor(run.privacy) !== 'stellar_confidential') return this.block(run, 'route_unavailable', 'page');
    const current = await this.db.query(
      `SELECT e.id FROM employees e JOIN payroll_items i ON i.employee_id = e.id AND i.run_id = $1
       LEFT JOIN payout_accounts p ON p.uid = e.uid
       WHERE e.business_id = $2 AND e.state = 'linked' AND e.recipient_kind = i.recipient_kind AND (
         (i.route = 'stellar_confidential' AND e.uid = i.uid AND p.account = i.account)
         OR (i.route = 'stellar_public' AND e.wallet = i.account AND e.network = i.network AND e.asset = i.asset))`,
      [runId, run.business_id],
    );
    const still = new Set(current.rows.map((r) => r.id as string));
    if (items.some((i) => !still.has(i.employee_id))) return this.block(run, 'team_changed', 'warn');

    const caller: RelayCaller = { kind: 'business', id: run.business_id, account: treasury };
    const batches: Item[][] = [];
    const confidential = items.filter((i) => i.route === 'stellar_confidential');
    for (let i = 0; i < confidential.length; i += this.opts.batchSize) batches.push(confidential.slice(i, i + this.opts.batchSize));
    for (const item of items.filter((i) => i.route === 'stellar_public')) batches.push([item]);
    const submitted: Array<{ batch: number; operationId: string; members: Item[] }> = [];
    for (const [index, members] of batches.entries()) {
      const operationId = `payroll-${runId}-${index}`;
      if (index > 0 && this.prover.requiresConfirmation) {
        const previous = await this.relayer.job(`payroll-${runId}-${index - 1}`);
        if (previous?.state !== 'confirmed') break;
      }
      if (!(await this.relayer.job(operationId))) {
        let request: InvocationRequest;
        try {
          const prove = members[0]!.route === 'stellar_public' ? this.prover.provePublic?.bind(this.prover) : this.prover.prove.bind(this.prover);
          if (!prove) throw new ProverUnavailable('Public payout prover is not configured');
          request = await prove({ businessId: run.business_id, runId, batch: index, treasury, recipients: members.map((m) => m.account), units: members.map((m) => BigInt(m.units)) });
        } catch (error) {
          if (submitted.length > 0) break;
          return this.block(run, error instanceof ProverUnavailable ? 'prover_unavailable' : 'prover_failed', 'page');
        }
        if (request.fn !== (members[0]!.route === 'stellar_public' ? 'withdraw' : 'confidential_transfer_batch') || request.contract !== this.opts.token) {
          if (submitted.length > 0) break;
          return this.block(run, 'not_confidential', 'page');
        }
        try {
          await this.relayer.submit(operationId, request, caller);
        } catch {
          if (submitted.length > 0) break;
          return this.block(run, 'relay_refused', 'page');
        }
      }
      submitted.push({ batch: index, operationId, members });
    }
    await this.team.tx(async (c) => {
      for (const s of submitted) {
        await c.query("UPDATE payroll_items SET batch = $3, operation_id = $4, state = 'submitted' WHERE run_id = $1 AND employee_id = ANY($2) AND state = 'pending'", [runId, s.members.map((m) => m.employee_id), s.batch, s.operationId]);
      }
      await c.query("UPDATE payroll_runs SET state = 'executing', blocked_reason = NULL WHERE id = $1 AND state = 'approved'", [runId]);
      await this.team.audit(c, run.business_id, null, 'payroll.submitted', runId);
    });
    if (submitted.length < batches.length) {
      await this.db.query("UPDATE payroll_runs SET state = 'approved' WHERE id = $1 AND state = 'executing'", [runId]);
      await this.alerts.fire({ rule: 'payroll_partially_submitted', severity: 'warn', summary: 'Part of an approved payroll is waiting to be sent', metrics: { submitted: submitted.length, batches: batches.length }, at: this.opts.now() });
    }
    return 'executing';
  }

  private async approvalStanding(run: Record<string, any>): Promise<'good' | 'held' | 'lapsed'> {
    const { rows } = await this.db.query<{ uid: string; at: number }>(
      `SELECT approver_uid AS uid, extract(epoch FROM approved_at)::float8 AS at FROM payroll_run_approvals WHERE run_id = $1
       UNION SELECT decided_by, extract(epoch FROM decided_at)::float8 FROM payroll_runs WHERE id = $1`,
      [run.id],
    );
    const { held, lapsed } = await this.team.approvals(this.db, run.business_id, rows);
    if (lapsed.size) {
      const recurring = await this.db.query("SELECT 1 FROM payroll_schedule_runs WHERE run_id = $1 AND outcome = 'approved'", [run.id]);
      return recurring.rowCount ? 'held' : 'lapsed';
    }
    return held.size ? 'held' : 'good';
  }

  approvals(businessId: string, given: Array<{ uid: string; at: number }>): Promise<{ held: Set<string>; lapsed: Set<string> }> {
    return this.team.approvals(this.db, businessId, given);
  }

  async lapseSchedule(businessId: string, uids: string[]): Promise<void> {
    await this.team.tx(async (c) => {
      const { rows } = await c.query(
        `UPDATE payroll_schedules SET approved_hash = NULL, approved_by = NULL, approved_at = NULL, approved_public = false, version = version + 1
          WHERE business_id = $1 AND approved_hash IS NOT NULL RETURNING business_id`,
        [businessId],
      );
      if (!rows.length) return;
      await c.query('DELETE FROM payroll_schedule_approvals WHERE business_id = $1 AND approver_uid = ANY($2::text[])', [businessId, uids]);
      await this.cancelUnpaidScheduledLocked(c, businessId, null);
      const auditId = await this.team.audit(c, businessId, null, 'schedule.approval_lapsed');
      const name = ((await c.query('SELECT name FROM businesses WHERE id = $1', [businessId])).rows[0]?.name as string | undefined) ?? 'Your business';
      const payees = Number((await c.query('SELECT count(*)::int AS n FROM payroll_schedule_lines WHERE business_id = $1', [businessId])).rows[0].n);
      for (const uid of await this.team.recipients(c, businessId, PAYROLL_APPROVERS)) {
        await queueEmail(c, emailJob('PAYROLL_APPROVAL_REQUIRED', { uid }, `confidential:schedule:${auditId}:lapsed:${uid}`, { businessName: name, runId: businessId, period: 'Recurring', payees }), this.opts.now());
      }
    });
  }

  private async block(run: Record<string, any>, reason: string, severity: 'page' | 'warn'): Promise<'blocked'> {
    await this.team.tx(async (c) => {
      const blocked = await c.query("UPDATE payroll_runs SET state = 'blocked', blocked_reason = $2 WHERE id = $1 AND state = 'approved' RETURNING reserved_units::text AS reserved", [run.id, reason]);
      if (!blocked.rowCount) return;
      if (run.funding === 'treasury') {
        await c.query("UPDATE payroll_items SET stage = 'action_required' WHERE run_id = $1 AND state = 'pending'", [run.id]);
        const reserved = BigInt(blocked.rows[0].reserved);
        await this.release(c, run, reserved, reserved);
      }
      await c.query('DELETE FROM payroll_entitlements WHERE run_id = $1', [run.id]);
      await this.team.audit(c, run.business_id, null, `payroll.blocked.${reason}`, run.id);
      const facts = { businessName: run.name, runId: run.id, period: periodLabel(run.period) };
      for (const uid of await this.team.recipients(c, run.business_id, ['admin', 'payroll_maker'])) {
        await queueEmail(c, emailJob('PAYROLL_FAILED', { uid }, `confidential:payroll:${run.id}:blocked:${uid}`, { ...facts, audience: 'ADMIN' }), this.opts.now());
      }
    });
    await this.alerts.fire({ rule: 'payroll_blocked', severity, summary: 'An approved payroll was not sent', metrics: { reason }, at: this.opts.now() });
    return 'blocked';
  }

  async reconcile(): Promise<number> {
    const { rows: runs } = await this.db.query("SELECT r.id, r.business_id, r.period, r.prepared_by, r.decided_by, r.funding, b.name, b.canonical_id FROM payroll_runs r JOIN businesses b ON b.id = r.business_id WHERE r.state = 'executing'");
    let changed = 0;
    for (const run of runs) {
      if (run.funding === 'treasury') {
        changed += await this.settleTreasury(run);
        await this.closeRun(run);
        continue;
      }
      const { rows: ops } = await this.db.query("SELECT DISTINCT operation_id FROM payroll_items WHERE run_id = $1 AND state = 'submitted'", [run.id]);
      for (const { operation_id: op } of ops) {
        const job = await this.relayer.job(op);
        if (!job) continue;
        const routes = await this.db.query('SELECT DISTINCT route FROM payroll_items WHERE run_id = $1 AND operation_id = $2', [run.id, op]);
        const expected = routes.rows[0]?.route === 'stellar_public' ? 'withdraw' : 'confidential_transfer_batch';
        if (routes.rows.length !== 1 || job.request.fn !== expected || job.request.contract !== this.opts.token) {
          await this.alerts.fire({ rule: 'payroll_privacy_mismatch', severity: 'page', summary: 'A payroll operation is not a confidential batch', metrics: { stage: 'settle' }, at: this.opts.now() });
          continue;
        }
        if (job.state === 'confirmed' && job.txHash) {
          const seen = await this.db.query('SELECT 1 FROM chain_events WHERE tx_hash = $1 AND contract = $2 LIMIT 1', [job.txHash, this.opts.token]);
          if (!seen.rowCount) continue;
          changed += await this.finishBatch(run, op, 'settled', job.txHash);
        } else if (job.state === 'failed') {
          changed += await this.finishBatch(run, op, 'failed', job.txHash);
        }
      }
      await this.closeRun(run);
    }
    return changed;
  }

  private async finishBatch(run: Record<string, any>, operationId: string, state: 'settled' | 'failed', txHash: string | null): Promise<number> {
    return this.team.tx(async (c) => {
      const { rows } = await c.query(
        "UPDATE payroll_items SET state = $3, tx_hash = $4 WHERE run_id = $1 AND operation_id = $2 AND state = 'submitted' RETURNING employee_id, uid",
        [run.id, operationId, state, txHash],
      );
      const facts = { businessName: run.name, runId: run.id, period: periodLabel(run.period) };
      for (const item of rows) {
        if (state === 'settled') {
          if (item.uid) await queueEmail(c, emailJob('PAYROLL_PAID', { uid: item.uid }, `confidential:payroll:${run.id}:paid:${item.employee_id}`, facts), this.opts.now());
        } else {
          await c.query('DELETE FROM payroll_entitlements WHERE run_id = $1 AND employee_id = $2', [run.id, item.employee_id]);
          if (item.uid) await queueEmail(c, emailJob('PAYROLL_FAILED', { uid: item.uid }, `confidential:payroll:${run.id}:failed:${item.employee_id}`, { ...facts, audience: 'EMPLOYEE' }), this.opts.now());
        }
      }
      if (rows.length) await this.team.audit(c, run.business_id, null, `payroll.batch_${state}`, run.id);
      return rows.length;
    });
  }

  private async reserve(c: PoolClient, businessId: string, runId: string, items: Item[]): Promise<void> {
    const existing = await c.query('SELECT reserved_units::text AS reserved FROM payroll_runs WHERE id = $1 FOR UPDATE', [runId]);
    if (BigInt(existing.rows[0]?.reserved ?? '0') > 0n) throw new BusinessError('ALREADY_RESERVED', 'Funds are already reserved for this payroll');
    const lines = items.map((i) => {
      const base = toTreasuryUnits(i.units);
      const external = i.recipient_kind === 'external_wallet';
      return { id: i.employee_id, external, base, routed: external ? maxFeeUnits6For(base, i.network) : 0n, move: external ? moveFeeCeilingUnits6(base, i.network) : 0n, network: i.network };
    });
    const needed = lines.reduce((sum, l) => sum + l.base + l.routed, 0n);
    const moves = lines.reduce((sum, l) => sum + l.move, 0n);
    const account = await c.query('SELECT available_units::text AS available FROM business_treasury_accounts WHERE business_id = $1 FOR UPDATE', [businessId]);
    const coversMoves = BigInt(account.rows[0]?.available ?? '0') >= needed + moves;
    if (!coversMoves) await this.requireMoveFees(lines.filter((l) => l.move > 0n));
    const base = coversMoves ? needed + moves : needed;
    const moved = items.filter((i) => i.recipient_kind !== 'external_wallet' && i.provider_id === 'stellar-confidential');
    const movedUnits = moved.reduce((sum, i) => sum + toTreasuryUnits(i.units), 0n);
    const privateFee = movedUnits > 0n ? await this.team.funding.privateFeeNeeded?.(movedUnits.toString()).catch(() => null) : null;
    const privateLines = privateFee && BigInt(privateFee) > 0n ? moved.map((i) => ({ id: i.employee_id, fee: privateFeeCeilingUnits6(toTreasuryUnits(i.units)) })) : [];
    const total = base + privateLines.reduce((sum, l) => sum + l.fee, 0n);
    const held = await c.query(
      'UPDATE business_treasury_accounts SET available_units = available_units - $2, reserved_units = reserved_units + $2, updated_at = to_timestamp($3) WHERE business_id = $1 AND available_units >= $2',
      [businessId, total.toString(), this.opts.now()],
    );
    if (!held.rowCount) throw new BusinessError('INSUFFICIENT_FUNDS', 'The Business Treasury does not have enough for this payroll');
    await c.query('UPDATE payroll_runs SET reserved_units = $2 WHERE id = $1', [runId, total.toString()]);
    for (const l of lines.filter((x) => x.external)) {
      await c.query('UPDATE payroll_items SET fee_ceiling_units = $3 WHERE run_id = $1 AND employee_id = $2', [runId, l.id, (l.routed + (coversMoves ? l.move : 0n)).toString()]);
    }
    for (const l of privateLines) {
      await c.query('UPDATE payroll_items SET fee_ceiling_units = $3 WHERE run_id = $1 AND employee_id = $2', [runId, l.id, l.fee.toString()]);
    }
  }

  private async requireMoveFees(lines: Array<{ base: bigint; network?: string | null }>): Promise<void> {
    const byNetwork = new Map<string, bigint>();
    for (const l of lines) if (l.network) byNetwork.set(l.network, (byNetwork.get(l.network) ?? 0n) + l.base);
    for (const [network, units] of byNetwork) {
      const fee = await this.team.funding.payoutFeeNeeded?.(network, units.toString()).catch(() => null);
      if (fee && BigInt(fee) > 0n) throw new BusinessError('INSUFFICIENT_FUNDS', 'The Business Treasury does not have enough to cover the fees for this payroll');
    }
  }

  private async release(c: PoolClient, run: Record<string, any>, units: bigint, returnUnits: bigint): Promise<void> {
    if (units <= 0n) return;
    const credit = returnUnits > units ? units : returnUnits < 0n ? 0n : returnUnits;
    const updated = await c.query('UPDATE payroll_runs SET reserved_units = reserved_units - $2 WHERE id = $1 AND reserved_units >= $2', [run.id, units.toString()]);
    if (!updated.rowCount) return;
    await c.query(
      'UPDATE business_treasury_accounts SET reserved_units = reserved_units - $2, available_units = available_units + $3, updated_at = to_timestamp($4) WHERE business_id = $1 AND reserved_units >= $2',
      [run.business_id, units.toString(), credit.toString(), this.opts.now()],
    );
  }

  async cancelUnpaidScheduledLocked(c: PoolClient, businessId: string, actorUid: string | null): Promise<number> {
    const { rows } = await c.query(
      `SELECT r.id, r.business_id, r.funding, r.reserved_units::text AS reserved_units, to_char(sr.pay_date, 'YYYY-MM-DD') AS pay_date
         FROM payroll_schedule_runs sr
         JOIN payroll_runs r ON r.id = sr.run_id
        WHERE sr.business_id = $1 AND sr.outcome = 'approved' AND r.state = 'approved'
        FOR UPDATE OF r`,
      [businessId],
    );
    for (const row of rows) {
      await c.query("UPDATE payroll_runs SET state = 'cancelled', finished_at = to_timestamp($2) WHERE id = $1 AND state = 'approved'", [row.id, this.opts.now()]);
      await c.query("UPDATE payroll_items SET state = 'cancelled', stage = 'cancelled' WHERE run_id = $1 AND state = 'pending'", [row.id]);
      await c.query('DELETE FROM payroll_entitlements WHERE run_id = $1', [row.id]);
      if (row.funding === 'treasury') {
        const reserved = BigInt(row.reserved_units);
        await this.release(c, row, reserved, reserved);
      }
      await c.query('DELETE FROM payroll_schedule_runs WHERE business_id = $1 AND pay_date = $2', [businessId, row.pay_date]);
      await this.team.audit(c, businessId, actorUid, 'payroll.cancelled', row.id);
    }
    return rows.length;
  }

  async notifyScheduledFailure(businessId: string, payDate: string): Promise<void> {
    await this.team.tx(async (c) => {
      const biz = await c.query('SELECT name FROM businesses WHERE id = $1', [businessId]);
      const businessName = (biz.rows[0]?.name as string | undefined) ?? 'Your business';
      const recipients = await this.team.recipients(c, businessId, ['admin', 'treasury_operator', 'payroll_maker']);
      const facts = { businessName, runId: businessId, period: periodLabel(payDate), audience: 'ADMIN' as const };
      for (const uid of recipients) {
        await queueEmail(c, emailJob('PAYROLL_FAILED', { uid }, `confidential:schedule:${businessId}:${payDate}:shortfall:${uid}`, facts), this.opts.now());
      }
      await this.team.audit(c, businessId, null, 'schedule.funding_blocked', payDate);
    });
  }

  private async executeTreasury(run: Record<string, any>): Promise<'executing' | 'blocked'> {
    const client = await this.db.connect();
    let items: Item[];
    try {
      items = await this.items(client, run.id);
    } finally {
      client.release();
    }
    const recomputed = instructionHash({ businessId: run.business_id, period: run.period, token: this.opts.token, treasury: treasuryRef(run.business_id), privacy: run.privacy }, items);
    if (recomputed !== run.instruction_hash) return this.block(run, 'instruction_mismatch', 'page');
    if (treasuryConflict(run, items)) return this.block(run, 'privacy_mismatch', 'page');
    if (items.some((i) => i.recipient_kind === 'external_wallet') && (!run.public_confirmed || !run.public_approved)) return this.block(run, 'public_not_approved', 'page');
    if (!run.canonical_id) return this.block(run, 'not_linked', 'page');
    const current = await this.db.query(
      `SELECT e.id FROM employees e JOIN payroll_items i ON i.employee_id = e.id AND i.run_id = $1
       WHERE e.business_id = $2 AND e.state = 'linked' AND e.recipient_kind = i.recipient_kind AND (
         (i.recipient_kind = 'obiba_account' AND e.uid = i.uid)
         OR (i.recipient_kind = 'external_wallet' AND e.wallet = i.account AND e.network = i.network AND e.asset = i.asset))`,
      [run.id, run.business_id],
    );
    const still = new Set(current.rows.map((r) => r.id as string));
    if (items.some((i) => !still.has(i.employee_id))) return this.block(run, 'team_changed', 'warn');
    await this.team.tx(async (c) => {
      const started = await c.query("UPDATE payroll_runs SET state = 'executing', blocked_reason = NULL WHERE id = $1 AND state = 'approved'", [run.id]);
      if (started.rowCount) await this.team.audit(c, run.business_id, null, 'payroll.submitted', run.id);
    });
    await this.openPending(run);
    return 'executing';
  }

  private async openPending(run: Record<string, any>): Promise<void> {
    const { rows } = await this.db.query("SELECT employee_id FROM payroll_items WHERE run_id = $1 AND state = 'pending' ORDER BY employee_id", [run.id]);
    for (const { employee_id: employeeId } of rows) {
      await this.team.tx(async (c) => {
        const found = await c.query(
          "SELECT employee_id, uid, account, units::text AS units, route, network, payout_id, provider_id, fee_ceiling_units::text AS fee_ceiling_units FROM payroll_items WHERE run_id = $1 AND employee_id = $2 AND state = 'pending' FOR UPDATE",
          [run.id, employeeId],
        );
        const item = found.rows[0];
        if (!item) return;
        const rail = RAILS[item.route];
        if (!rail || !item.payout_id) return this.finishItem(c, run, item.employee_id, 'failed', null, 'route_unknown');
        const external = rail === 'EXTERNAL_WALLET';
        let status: string;
        const salaryUnits6 = toTreasuryUnits(item.units);
        const maxFeeUnits = item.fee_ceiling_units !== null ? BigInt(item.fee_ceiling_units) : !external ? 0n : maxFeeUnits6For(salaryUnits6, item.network);
        try {
          status = await this.team.funding.openPayrollPayout({
            payoutId: item.payout_id, businessId: run.canonical_id, runId: run.id, employeeId: item.employee_id,
            recipientUid: external ? null : item.uid, rail, units: salaryUnits6.toString(),
            destination: external ? item.account : null, network: external ? item.network : null,
            maxFeeUnits: maxFeeUnits.toString(),
            providerId: rail === 'CONFIDENTIAL' ? item.provider_id ?? null : null,
          });
        } catch {
          return;
        }
        if (status === 'OK') {
          await c.query("UPDATE payroll_items SET state = 'submitted', stage = $3 WHERE run_id = $1 AND employee_id = $2", [run.id, item.employee_id, FIRST_STAGE[rail]]);
          return;
        }
        if (status === 'RAIL_BUSY') {
          await c.query("UPDATE payroll_items SET stage = 'waiting' WHERE run_id = $1 AND employee_id = $2", [run.id, item.employee_id]);
          return;
        }
        if (status === 'CONFLICT' || status === 'INVALID') {
          await this.alerts.fire({ rule: 'payroll_payout_conflict', severity: 'page', summary: 'A payroll payout did not match its record', metrics: { stage: 'open' }, at: this.opts.now() });
        }
        await this.finishItem(c, run, item.employee_id, 'failed', null, status.toLowerCase());
      });
    }
  }

  private async settleTreasury(run: Record<string, any>): Promise<number> {
    await this.openPending(run);
    const states = await this.team.funding.payrollPayoutStates(run.id).catch(() => null);
    if (!states) return 0;
    const byPayout = new Map(states.map((st) => [st.payoutId, st]));
    const { rows } = await this.db.query(
      "SELECT i.employee_id, i.uid, i.payout_id, i.stage, e.name, c.state AS credit FROM payroll_items i JOIN employees e ON e.id = i.employee_id LEFT JOIN shield_credits c ON c.deposit_id = i.payout_id WHERE i.run_id = $1 AND i.state = 'submitted'",
      [run.id],
    ).catch(() => this.db.query(
      "SELECT i.employee_id, i.uid, i.payout_id, i.stage, e.name, NULL AS credit FROM payroll_items i JOIN employees e ON e.id = i.employee_id WHERE i.run_id = $1 AND i.state = 'submitted'",
      [run.id],
    ));
    let changed = 0;
    for (const item of rows) {
      const st = byPayout.get(item.payout_id);
      if (!st) continue;
      if (st.status === 'COMPLETED' || st.status === 'FAILED' || st.status === 'CANCELLED') {
        const state = st.status === 'COMPLETED' ? 'settled' : st.status === 'FAILED' ? 'failed' : 'cancelled';
        const actualFee = st.actualFeeUnits !== undefined && st.actualFeeUnits !== null ? BigInt(st.actualFeeUnits) : null;
        const refunded = st.refundedUnits !== undefined && st.refundedUnits !== null ? BigInt(st.refundedUnits) : null;
        changed += await this.closeItem(run, item.employee_id, state, st.txHash, st.failure, actualFee, refunded);
        continue;
      }
      const stage = stageOf(st, item.credit ?? undefined);
      if (stage === item.stage) continue;
      await this.team.tx(async (c) => {
        const moved = await c.query("UPDATE payroll_items SET stage = $3 WHERE run_id = $1 AND employee_id = $2 AND state = 'submitted' AND stage IS DISTINCT FROM $3", [run.id, item.employee_id, stage]);
        if (moved.rowCount && stage === 'awaiting_authorization' && item.uid) {
          await queueEmail(c, emailJob('EMPLOYEE_ACTION_REQUIRED', { uid: item.uid }, `confidential:payroll:${run.id}:setup:${item.employee_id}`, {
            businessName: String(run.name).slice(0, 80), employeeName: String(item.name).slice(0, 80), reason: 'ACCOUNT_MISSING', audience: 'EMPLOYEE',
          }), this.opts.now());
        }
      });
    }
    return changed;
  }

  private async closeItem(run: Record<string, any>, employeeId: string, state: 'settled' | 'failed' | 'cancelled', txHash: string | null, failure: string | null, actualFeeUnits: bigint | null = null, refundedUnits: bigint | null = null): Promise<number> {
    return this.team.tx(async (c) => {
      const found = await c.query("SELECT 1 FROM payroll_items WHERE run_id = $1 AND employee_id = $2 AND state IN ('pending', 'submitted') FOR UPDATE", [run.id, employeeId]);
      if (!found.rowCount) return 0;
      await this.finishItem(c, run, employeeId, state, txHash, failure, actualFeeUnits, refundedUnits);
      return 1;
    });
  }

  private async finishItem(c: PoolClient, run: Record<string, any>, employeeId: string, state: 'settled' | 'failed' | 'cancelled', txHash: string | null, failure: string | null, actualFeeUnits: bigint | null = null, refundedUnits: bigint | null = null): Promise<void> {
    const stage = state === 'settled' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'action_required';
    const reason = failure && /^[a-z_]{2,48}$/.test(failure) ? failure : state === 'failed' ? 'failed' : null;
    const { rows } = await c.query(
      "UPDATE payroll_items SET state = $3, tx_hash = $4, failure = $5, stage = $6 WHERE run_id = $1 AND employee_id = $2 AND state IN ('pending', 'submitted') RETURNING uid, fee_ceiling_units::text AS fee_ceiling_units, units::text AS units, recipient_kind, network",
      [run.id, employeeId, state, txHash, reason, stage],
    );
    const item = rows[0];
    if (!item) return;
    const baseUnits = toTreasuryUnits(item.units);
    const feeBuf = item.fee_ceiling_units !== null ? BigInt(item.fee_ceiling_units) : item.recipient_kind !== 'external_wallet' ? 0n : maxFeeUnits6For(baseUnits, item.network);
    const movable = item.recipient_kind === 'external_wallet' ? moveFeeCeilingUnits6(baseUnits, item.network) > 0n : feeBuf > 0n;
    const moveFee = actualFeeUnits !== null && actualFeeUnits > 0n ? (actualFeeUnits > feeBuf ? feeBuf : actualFeeUnits) : 0n;
    const reservedForItem = baseUnits + feeBuf;
    let returnUnits = reservedForItem;
    if (movable) {
      returnUnits = state === 'settled' ? feeBuf - moveFee : reservedForItem - moveFee;
    } else if (state === 'settled') {
      const spentFee = actualFeeUnits !== null && actualFeeUnits >= 0n && actualFeeUnits <= feeBuf ? actualFeeUnits : feeBuf;
      returnUnits = feeBuf - spentFee;
    } else if (state === 'failed' && refundedUnits !== null) {
      returnUnits = refundedUnits > reservedForItem ? reservedForItem : refundedUnits < 0n ? 0n : refundedUnits;
    }
    await this.release(c, run, reservedForItem, returnUnits);
    const spent = reservedForItem - returnUnits - (state === 'settled' ? baseUnits : 0n);
    await c.query('UPDATE payroll_items SET fee_units = $3, closed_at = to_timestamp($4) WHERE run_id = $1 AND employee_id = $2', [run.id, employeeId, (spent > 0n ? spent : 0n).toString(), this.opts.now()]);
    const facts = { businessName: run.name, runId: run.id, period: periodLabel(run.period) };
    if (state === 'settled') {
      if (item.uid) await queueEmail(c, emailJob('PAYROLL_PAID', { uid: item.uid }, `confidential:payroll:${run.id}:paid:${employeeId}`, facts), this.opts.now());
    } else {
      await c.query('DELETE FROM payroll_entitlements WHERE run_id = $1 AND employee_id = $2', [run.id, employeeId]);
      if (item.uid && state === 'failed') await queueEmail(c, emailJob('PAYROLL_FAILED', { uid: item.uid }, `confidential:payroll:${run.id}:failed:${employeeId}`, { ...facts, audience: 'EMPLOYEE' }), this.opts.now());
    }
    await this.team.audit(c, run.business_id, null, `payroll.item_${state}`, run.id);
  }

  async cancel(caller: VerifiedCaller, businessId: string, runId: string): Promise<number> {
    const run = await this.team.tx(async (c) => {
      await this.team.require(c, businessId, caller, 'payroll.approve');
      const { rows } = await c.query('SELECT r.*, b.name, b.canonical_id FROM payroll_runs r JOIN businesses b ON b.id = r.business_id WHERE r.id = $1 AND r.business_id = $2 FOR UPDATE OF r', [runId, businessId]);
      const row = rows[0];
      if (!row || !['pending_approval', 'approved', 'executing'].includes(row.state) || (row.state === 'executing' && row.funding !== 'treasury')) {
        throw new BusinessError('NOT_CANCELLABLE', 'This payroll can no longer be cancelled');
      }
      if (row.state === 'executing') {
        await this.team.audit(c, businessId, caller.uid, 'payroll.cancel_requested', runId);
        return row;
      }
      await c.query("UPDATE payroll_runs SET state = 'cancelled', finished_at = to_timestamp($2) WHERE id = $1", [runId, this.opts.now()]);
      await c.query("UPDATE payroll_items SET state = 'cancelled', stage = 'cancelled' WHERE run_id = $1 AND state = 'pending'", [runId]);
      await c.query('DELETE FROM payroll_entitlements WHERE run_id = $1', [runId]);
      if (row.state === 'approved' && row.funding === 'treasury') {
        const reserved = BigInt(row.reserved_units);
        await this.release(c, row, reserved, reserved);
      }
      await this.team.audit(c, businessId, caller.uid, 'payroll.cancelled', runId);
      return null;
    });
    if (!run) return 0;
    const { rows } = await this.db.query("SELECT employee_id FROM payroll_items WHERE run_id = $1 AND state IN ('pending', 'submitted') ORDER BY employee_id", [runId]);
    let inFlight = 0;
    for (const { employee_id: employeeId } of rows) {
      const stopped = await this.team.tx(async (c) => {
        const found = await c.query("SELECT state, payout_id FROM payroll_items WHERE run_id = $1 AND employee_id = $2 AND state IN ('pending', 'submitted') FOR UPDATE", [runId, employeeId]);
        const item = found.rows[0];
        if (!item) return true;
        if (item.state === 'submitted') {
          const status = await this.team.funding.cancelPayrollPayout(item.payout_id).catch(() => 'FAILED');
          if (status !== 'OK') return false;
        }
        await this.finishItem(c, run, employeeId, 'cancelled', null, 'cancelled');
        return true;
      });
      if (!stopped) inFlight++;
    }
    await this.closeRun(run);
    return inFlight;
  }

  private async closeRun(run: Record<string, any>): Promise<void> {
    await this.team.tx(async (c) => {
      const { rows } = await c.query(
        `SELECT count(*) FILTER (WHERE state IN ('pending', 'submitted'))::int AS open, count(*) FILTER (WHERE state = 'settled')::int AS settled,
                count(*) FILTER (WHERE state = 'failed')::int AS failed FROM payroll_items WHERE run_id = $1`,
        [run.id],
      );
      const t = rows[0];
      if (t.open > 0) return;
      const final = t.settled + t.failed === 0 ? 'cancelled' : t.failed === 0 ? 'settled' : t.settled === 0 ? 'failed' : 'partially_failed';
      const closed = await c.query("UPDATE payroll_runs SET state = $2, finished_at = to_timestamp($3) WHERE id = $1 AND state = 'executing'", [run.id, final, this.opts.now()]);
      if (!closed.rowCount) return;
      await this.team.audit(c, run.business_id, null, `payroll.${final}`, run.id);
      const facts = { businessName: run.name, runId: run.id, period: periodLabel(run.period) };
      const to = new Set([run.prepared_by as string, run.decided_by as string, ...(await this.team.recipients(c, run.business_id, ['admin']))]);
      for (const uid of to) {
        if (t.settled > 0) await queueEmail(c, emailJob('PAYROLL_SETTLED', { uid }, `confidential:payroll:${run.id}:settled:${uid}`, { ...facts, payees: t.settled }), this.opts.now());
        if (t.failed > 0) await queueEmail(c, emailJob('PAYROLL_FAILED', { uid }, `confidential:payroll:${run.id}:failed-admin:${uid}`, { ...facts, audience: 'ADMIN' }), this.opts.now());
      }
    });
  }
}

export class RelayBindings {
  constructor(
    private readonly db: Pool,
    private readonly team: Team,
    private readonly now: () => number,
  ) {}

  async sweep(limit = 100): Promise<number> {
    const { rows } = await this.db.query(
      `SELECT operation_id, request->>'fn' AS fn, caller_id, caller_account FROM relay_jobs
        WHERE state = 'confirmed' AND caller_kind = 'user' AND post_processed_at IS NULL AND request->>'fn' IN ('register', 'rekey')
        ORDER BY updated_at LIMIT $1`,
      [limit],
    );
    for (const job of rows) {
      const full = await this.db.query('SELECT request FROM relay_jobs WHERE operation_id = $1', [job.operation_id]);
      const who = authorizers(full.rows[0].request);
      const account = who.length === 1 ? who[0]! : null;
      try {
        if (account && job.fn === 'register') await this.team.bindPayoutAccount(job.caller_id, account, job.operation_id);
        if (account && job.fn === 'rekey') await this.team.recordKeysUpdated(job.caller_id, account, job.operation_id);
      } finally {
        await this.db.query('UPDATE relay_jobs SET post_processed_at = to_timestamp($2) WHERE operation_id = $1', [job.operation_id, this.now()]);
      }
    }
    return rows.length;
  }
}
