import type Redis from 'ioredis';
import type { Pool, PoolClient } from 'pg';
import { cloudCaller } from '@obiba/near';
import { GoogleAuth } from 'google-auth-library';
import { withTx } from '@obiba/db';
import {
  DESKS, recoveryExpiryNs, SUPPORT_CHECKS, SUPPORT_CREDENTIAL_QUIET_DAYS, SUPPORT_OPEN_STATES, passkeyFromCose, publishUserEvents, supportChecksPassed, supportStaffLate, supportTargetAt,
  type Desk, type EscalationReason, type RecoveryStaff, type SignedDecision,
} from '@obiba/domain';
import { AdminError } from './admin';
import { DeskRefused, type DeskSignature, type Desks } from './desks';
import type { IdentityAdmin } from './identity';

export type SupportGuardianResponse = { ok: true; signature: string; guardianNonce: string } | { ok: false; reason: string };

export interface SupportGuardian {
  supportRecovery(recoveryId: string): Promise<SupportGuardianResponse>;
  cancelSupportRecovery(recoveryId: string): Promise<SupportGuardianResponse>;
}

export interface RecoveryTeam {
  desks: Desks;
  staff: readonly RecoveryStaff[];
  network: string;
}

export class HttpSupportGuardian implements SupportGuardian {
  private readonly auth = new GoogleAuth();

  constructor(
    private readonly url: string,
    private readonly audience: string,
  ) {}

  supportRecovery(recoveryId: string) {
    return this.ask('support-recovery', recoveryId);
  }

  cancelSupportRecovery(recoveryId: string) {
    return this.ask('support-recovery-cancel', recoveryId);
  }

  securityAction(actionId: string) {
    return this.ask('security-action', actionId, 'action_id');
  }

  private async ask(path: string, id: string, field = 'recovery_id'): Promise<SupportGuardianResponse> {
    const client = await cloudCaller(this.auth, this.audience);
    const res = await client.request<SupportGuardianResponse>({ url: `${this.url}/v1/${path}`, method: 'POST', data: { [field]: id }, timeout: 10_000 });
    return res.data;
  }
}

export class DevSupportGuardian implements SupportGuardian {
  constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  supportRecovery(recoveryId: string) {
    return this.ask('support-recovery', recoveryId);
  }

  cancelSupportRecovery(recoveryId: string) {
    return this.ask('support-recovery-cancel', recoveryId);
  }

  securityAction(actionId: string) {
    return this.ask('security-action', actionId, 'action_id');
  }

  private async ask(path: string, id: string, field = 'recovery_id'): Promise<SupportGuardianResponse> {
    const res = await fetch(`${this.url}/v1/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ [field]: id }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    if (!res.ok) return { ok: false, reason: `guardian_http_${res.status}` };
    return (await res.json()) as SupportGuardianResponse;
  }
}

const ID = /^[0-9a-f-]{36}$/;
const TEXT = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]{3,2000}$/;
const RETRY_AFTER_REFUSAL = '1 hour';
const REMIND_SECONDS = 7_200;
const SIGNATURE = /^[A-Za-z0-9+/]{86}==$/;
const ACTIVE_RECOVERY = ['REQUESTED', 'SIGNED', 'SUBMITTED', 'PENDING_TIMELOCK', 'CANCEL_REQUESTED'];

interface CaseRow {
  id: string;
  uid: string;
  account_id: string;
  new_public_key: string;
  status: string;
  checks: Record<string, unknown>;
  notes: string | null;
  verified_by: string | null;
  verified_at: Date | null;
  approved_by: string | null;
  approved_at: Date | null;
  closed_by: string | null;
  closed_reason: string | null;
  recovery_id: string | null;
  created_at: Date;
  display_name: string;
  email: string;
  phone_e164: string;
  new_phone_e164: string | null;
  moves_at: Date | null;
  account_status: string;
  contract_version: number;
  new_passkey: string | null;
  told_at: Date | null;
  escalated_at: Date | null;
  escalated_reason: EscalationReason | null;
  cleared_by: string | null;
  approvals: Desk[];
}

const CASE_SELECT = `select s.id, s.uid, s.account_id, s.new_public_key, s.status, s.checks, s.notes, s.verified_by, s.verified_at, s.approved_by, s.approved_at,
       s.closed_by, s.closed_reason, s.recovery_id, s.created_at, s.new_phone_e164, (select m.executable_at from ops.recoveries m where m.id = s.recovery_id) as moves_at, u.display_name, u.email, u.phone_e164, a.status as account_status, a.contract_version,
       array(select v.desk from ops.recovery_approvals v where v.case_id = s.id and v.superseded_at is null order by v.created_at) as approvals, p.public_key as new_passkey,
       s.told_at, s.escalated_at, s.escalated_reason, s.cleared_by
  from ops.support_cases s join identity.users u on u.uid = s.uid join chain.accounts a on a.account_id = s.account_id
  left join identity.passkeys p on p.uid = s.uid and p.device_public_key = s.new_public_key`;

export const WAITING = 'approve on your desk page first';

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !TEXT.test(value.trim())) throw new AdminError(400, `${field} of 3-2000 characters is required`);
  return value.trim();
}

function summary(r: CaseRow, now: number) {
  return {
    id: r.id,
    status: r.status,
    displayName: r.display_name,
    email: r.email,
    phone: r.phone_e164,
    newPhone: r.new_phone_e164,
    movesAt: r.moves_at?.toISOString() ?? null,
    accountId: r.account_id,
    createdAt: r.created_at.toISOString(),
    dueAt: supportTargetAt(r.created_at).toISOString(),
    late: (SUPPORT_OPEN_STATES as readonly string[]).includes(r.status) && supportStaffLate(r.created_at, now),
    verifiedBy: r.verified_by,
    approvedBy: r.approved_by,
    customerTold: r.told_at !== null,
    escalatedReason: r.escalated_reason,
    clearedBy: r.cleared_by,
    signed: r.approvals,
  };
}

async function notify(c: PoolClient, uid: string, kind: string, ref: string, email: boolean): Promise<void> {
  const r = await c.query('insert into ops.notifications(uid, kind, ref) values ($1, $2, $3) on conflict do nothing', [uid, kind, ref]);
  if (email && r.rowCount) await c.query("insert into infra.outbox(topic, payload) values ('notify.email', $1)", [JSON.stringify({ uid, kind, ref })]);
}

export class SupportService {
  constructor(
    private readonly pool: Pool,
    private readonly redis: Redis,
    private readonly guardian: SupportGuardian | null,
    private readonly identity: IdentityAdmin | null = null,
    private readonly team: RecoveryTeam | null = null,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private async audit(c: PoolClient, actor: string, action: string, target: string, details: Record<string, unknown>, outcome: 'ALLOWED' | 'DENIED' | 'FAILED' = 'ALLOWED') {
    await c.query('insert into audit.log(actor, action, target, outcome, details) values ($1, $2, $3, $4, $5)', [`staff:${actor}`, action, target, outcome, JSON.stringify(details)]);
  }

  private async lock(c: PoolClient, id: string): Promise<CaseRow> {
    if (!ID.test(id)) throw new AdminError(400, 'invalid case id');
    const r = await c.query<CaseRow>(`${CASE_SELECT} where s.id = $1 for update of s`, [id]);
    if (!r.rows[0]) throw new AdminError(404, 'unknown support case');
    return r.rows[0];
  }

  private notHolder(actor: string, row: CaseRow): void {
    if (actor.toLowerCase() === row.email.toLowerCase()) throw new AdminError(409, 'staff cannot act on their own account');
  }

  deskOf(email: string): Desk | null {
    return this.team?.staff.find((s) => s.email === email.toLowerCase())?.desk ?? null;
  }

  desk(email: string) {
    const desk = this.deskOf(email);
    return { on: this.team !== null, desk, url: this.team && desk ? `${this.team.desks[desk].url}/staff` : null };
  }

  private onDesk(actor: string, desk: Desk): void {
    if (this.team && this.deskOf(actor) !== desk) throw new AdminError(403, `only the ${desk} team can do this`);
  }

  private newKey(row: CaseRow): string {
    if (!row.new_passkey) throw new AdminError(409, 'the new device was withdrawn');
    return passkeyFromCose(Buffer.from(row.new_passkey, 'base64url'));
  }

  private async read(id: string): Promise<CaseRow> {
    if (!ID.test(id)) throw new AdminError(400, 'invalid case id');
    const row = (await this.pool.query<CaseRow>(`${CASE_SELECT} where s.id = $1`, [id])).rows[0];
    if (!row) throw new AdminError(404, 'unknown support case');
    return row;
  }

  private needTeam(): RecoveryTeam {
    if (!this.team) throw new AdminError(503, 'the recovery desks are not configured');
    return this.team;
  }

  async page(actor: string, id: string): Promise<{ url: string }> {
    const team = this.needTeam();
    const row = await this.read(id);
    this.notHolder(actor, row);
    const desk = ({ OPEN: 'support', VERIFIED: 'security', ESCALATED: 'security' } as const)[row.status as 'OPEN'];
    if (!desk || row.contract_version !== 2) throw new AdminError(409, `case is ${row.status.toLowerCase()}`);
    this.onDesk(actor, desk);
    if (row.status === 'VERIFIED') await this.passOn(id);
    if (row.status === 'OPEN' && !row.told_at) {
      await this.tell();
      const now = await this.read(id);
      if (now.status !== 'OPEN') throw new AdminError(409, `case is ${now.status.toLowerCase()}`);
      if (!now.told_at) throw new AdminError(503, 'the customer has not been told yet; try again in a minute');
    }
    return { url: `${team.desks[desk].url}/staff#${id}` };
  }

  private async asking<T>(row: CaseRow, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      const reason = err instanceof DeskRefused ? err.reason : 'unavailable';
      if (reason === 'account_changed') await this.escalate(row.id, 'account_changed');
      if (reason === 'blocked') await this.escalate(row.id, 'disputed');
      const said: Record<string, string> = {
        account_changed: 'the account changed during recovery; it was sent to security',
        blocked: 'the customer stopped this request; it was sent to security',
        not_approved: 'the approval was not accepted; try again with your own passkey',
        same_person: 'whoever cleared this case cannot approve it',
        not_ready: 'the customer has not been told yet; try again in a minute',
      };
      throw new AdminError(said[reason] ? 409 : 503, said[reason] ?? 'the recovery desk is not answering');
    }
  }

  private async given(actor: string, row: CaseRow, desk: Desk): Promise<{ own: SignedDecision; signature: DeskSignature }> {
    const view = await this.asking(row, () => this.needTeam().desks[desk].view(row.id));
    if (view.moved) await this.asking(row, () => Promise.reject(new DeskRefused('account_changed')));
    if (view.status === 'STOPPED') await this.asking(row, () => Promise.reject(new DeskRefused('blocked')));
    if (!view.approval || !view.signature || view.approval.decision.staff !== actor.toLowerCase()) throw new AdminError(409, WAITING);
    return { own: view.approval, signature: view.signature };
  }

  private async passOn(id: string): Promise<void> {
    const own = (await this.pool.query<{ decision: SignedDecision }>("select decision from ops.recovery_approvals where case_id = $1 and desk = 'support' and superseded_at is null", [id])).rows[0]?.decision;
    if (own) await this.team!.desks.security.supported(id, own).catch(() => undefined);
  }

  private async saveApproval(c: PoolClient, id: string, own: SignedDecision, s: DeskSignature): Promise<void> {
    await c.query('insert into ops.recovery_approvals(case_id, desk, staff, desk_key, nonce, decision, signature) values ($1, $2, $3, $4, $5, $6, $7)', [
      id, own.decision.desk, own.decision.staff, s.desk, s.nonce, JSON.stringify(own), s.signature,
    ]);
  }

  async list(status: string | undefined) {
    const open = status === undefined || status === 'open';
    const r = await this.pool.query<CaseRow>(
      `${CASE_SELECT} where ($1 and (s.status = any($2) or (s.status = 'SUBMITTED' and exists (select 1 from ops.recoveries w where w.id = s.recovery_id and w.status = 'SIGNED')))) or (not $1 and s.status = $3) order by s.created_at limit 200`,
      [open, [...SUPPORT_OPEN_STATES], open ? '' : status],
    );
    return r.rows.map((x) => summary(x, this.now()));
  }

  async get(id: string, viewer?: string) {
    if (!ID.test(id)) throw new AdminError(400, 'invalid case id');
    const r = await this.pool.query<CaseRow>(`${CASE_SELECT} where s.id = $1`, [id]);
    const row = r.rows[0];
    if (!row) throw new AdminError(404, 'unknown support case');
    const [user, devices, recoveries, cases, activity, local, trail, decisions] = await Promise.all([
      this.pool.query<{ created_at: Date; phone_verified_at: Date | null; status: string; handle: string | null }>('select created_at, phone_verified_at, status, handle from identity.users where uid = $1', [row.uid]),
      this.pool.query<{ public_key: string; status: string; initial: boolean; created_at: Date }>('select public_key, status, initial, created_at from identity.devices where uid = $1 order by created_at', [row.uid]),
      this.pool.query<{ id: string; method: string; status: string; reason: string | null; created_at: Date }>('select id, method, status, reason, created_at from ops.recoveries where uid = $1 order by created_at desc limit 10', [row.uid]),
      this.pool.query<{ id: string; status: string; created_at: Date; closed_reason: string | null }>('select id, status, created_at, closed_reason from ops.support_cases where uid = $1 and id <> $2 order by created_at desc limit 10', [row.uid, id]),
      this.pool.query<{ kind: string; token: string; from_account: string; to_account: string; amount: string; observed_at: Date }>(
        'select kind, token, from_account, to_account, amount::text, observed_at from chain.events where from_account = $1 or to_account = $1 order by block_height desc limit 10',
        [row.account_id],
      ),
      this.pool.query<{ kind: string; provider: string; status: string; amount: string; created_at: Date }>('select kind, provider, status, amount::text, created_at from ops.sandbox_ops where uid = $1 order by created_at desc limit 10', [row.uid]),
      this.pool.query<{ at: Date; actor: string; action: string; outcome: string; details: unknown }>("select at, actor, action, outcome, details from audit.log where target = $1 or (target = $2 and action like 'support%') order by at, id", [id, row.recovery_id ?? '']),
      row.recovery_id
        ? this.pool.query<{ outcome: string; rules: unknown; decided_at: Date }>('select outcome, rules, decided_at from ops.guardian_decisions where op_id = $1 order by decided_at desc limit 5', [`recovery:${row.recovery_id}`])
        : Promise.resolve({ rows: [] as Array<{ outcome: string; rules: unknown; decided_at: Date }> }),
    ]);
    const u = user.rows[0]!;
    return {
      ...summary(row, this.now()),
      newPublicKey: row.new_public_key,
      checks: row.checks,
      notes: row.notes,
      verifiedAt: row.verified_at?.toISOString() ?? null,
      approvedAt: row.approved_at?.toISOString() ?? null,
      closedBy: row.closed_by,
      closedReason: row.closed_reason,
      recoveryId: row.recovery_id,
      requiredChecks: SUPPORT_CHECKS,
      needsPasskey: row.contract_version === 2,
      desksOn: this.team !== null,
      yourDesk: viewer ? this.deskOf(viewer) : null,
      user: { uid: row.uid, handle: u.handle, status: u.status, joinedAt: u.created_at.toISOString(), phoneVerifiedAt: u.phone_verified_at?.toISOString() ?? null },
      account: { accountId: row.account_id, status: row.account_status },
      devices: devices.rows.map((d) => ({ publicKey: d.public_key, status: d.status, initial: d.initial, createdAt: d.created_at.toISOString() })),
      recoveries: recoveries.rows.map((x) => ({ id: x.id, method: x.method, status: x.status, reason: x.reason, createdAt: x.created_at.toISOString() })),
      otherCases: cases.rows.map((x) => ({ id: x.id, status: x.status, closedReason: x.closed_reason, createdAt: x.created_at.toISOString() })),
      chainActivity: activity.rows.map((e) => ({ kind: e.kind, token: e.token, direction: e.to_account === row.account_id ? 'in' : 'out', counterparty: e.to_account === row.account_id ? e.from_account : e.to_account, amount: e.amount, at: e.observed_at.toISOString() })),
      localActivity: local.rows.map((x) => ({ kind: x.kind, provider: x.provider, status: x.status, amount: x.amount, at: x.created_at.toISOString() })),
      trail: trail.rows.map((t) => ({ at: t.at.toISOString(), actor: t.actor, action: t.action, outcome: t.outcome, details: t.details })),
      guardian: decisions.rows.map((d) => ({ outcome: d.outcome, rules: d.rules, at: d.decided_at.toISOString() })),
    };
  }

  async verify(actor: string, id: string, checks: unknown, rawNotes: unknown) {
    const notes = text(rawNotes, 'investigation notes');
    if (!supportChecksPassed(checks)) throw new AdminError(400, `every check must be confirmed: ${SUPPORT_CHECKS.join(', ')}`);
    this.onDesk(actor, 'support');
    const clean = Object.fromEntries(SUPPORT_CHECKS.map((k) => [k, true]));
    const before = await this.read(id);
    this.notHolder(actor, before);
    if (before.status !== 'OPEN') throw new AdminError(409, `case is ${before.status.toLowerCase()}, not open`);
    const given = before.contract_version === 2 ? await this.given(actor, before, 'support') : null;
    const out = await withTx(this.pool, async (c) => {
      const row = await this.lock(c, id);
      if (row.status !== 'OPEN') throw new AdminError(409, `case is ${row.status.toLowerCase()}, not open`);
      if (given) await this.saveApproval(c, id, given.own, given.signature);
      await c.query("update ops.support_cases set status = 'VERIFIED', checks = $2, notes = $3, verified_by = $4, verified_at = now(), updated_at = now() where id = $1", [id, JSON.stringify(clean), notes, actor]);
      await this.audit(c, actor, 'support_case.verify', id, { checks: clean });
      return { id, status: 'VERIFIED' };
    });
    if (given) await this.needTeam().desks.security.supported(id, given.own).catch(() => undefined);
    return out;
  }

  async approve(actor: string, id: string, rawNote: unknown) {
    const reason = text(rawNote, 'an approval note');
    this.onDesk(actor, 'security');
    const before = await this.read(id);
    this.notHolder(actor, before);
    const check = (row: CaseRow) => {
      if (row.status !== 'VERIFIED') throw new AdminError(409, `case is ${row.status.toLowerCase()}, not verified`);
      if (row.verified_by?.toLowerCase() === actor.toLowerCase()) throw new AdminError(409, 'a second staff member must approve');
      if (row.cleared_by?.toLowerCase() === actor.toLowerCase()) throw new AdminError(409, 'whoever cleared this case cannot approve it');
    };
    check(before);
    const given = before.contract_version === 2 ? await this.given(actor, before, 'security') : null;
    await withTx(this.pool, async (c) => {
      check(await this.lock(c, id));
      if (given) await this.saveApproval(c, id, given.own, given.signature);
      await c.query("update ops.support_cases set status = 'APPROVED', approved_by = $2, approved_at = now(), updated_at = now() where id = $1", [id, actor]);
      await notify(c, before.uid, 'SUPPORT_CASE_APPROVED', id, true);
      await this.audit(c, actor, 'support_case.approve', id, { note: reason });
    });
    if (this.guardian) await this.submit(id).catch(() => false);
    return { id, status: (await this.read(id)).status };
  }

  async clear(actor: string, id: string, rawNote: unknown) {
    const note = text(rawNote, 'a review note');
    this.onDesk(actor, 'security');
    const row = await this.read(id);
    this.notHolder(actor, row);
    if (row.status !== 'ESCALATED') throw new AdminError(409, `case is ${row.status.toLowerCase()}, not in review`);
    if (await this.moving(this.pool, row.recovery_id)) throw new AdminError(409, 'the earlier move is still being cancelled');
    if (row.contract_version === 2) {
      const desks = this.needTeam().desks;
      const { clearance } = await this.asking(row, () => desks.security.view(id));
      if (!clearance || clearance.decision.staff !== actor.toLowerCase()) throw new AdminError(409, WAITING);
      await this.asking(row, () => desks.support.clear(id, clearance));
    }
    return withTx(this.pool, async (c) => {
      const now = await this.lock(c, id);
      if (now.status !== 'ESCALATED') throw new AdminError(409, `case is ${now.status.toLowerCase()}, not in review`);
      await c.query(
        `update ops.support_cases set status = 'OPEN', recovery_id = null, checks = '{}', verified_by = null, verified_at = null, approved_by = null, approved_at = null,
           cleared_by = $2, cleared_at = now(), updated_at = now() where id = $1`,
        [id, actor],
      );
      await this.audit(c, actor, 'support_case.clear', id, { note, reason: now.escalated_reason });
      return { id, status: 'OPEN' };
    });
  }

  async escalateByStaff(actor: string, id: string, rawReason: unknown) {
    const note = text(rawReason, 'a reason').slice(0, 500);
    if (!(await this.escalate(id, 'disputed', actor, note))) throw new AdminError(409, 'this case cannot be sent to security');
    return { id, status: 'ESCALATED' };
  }

  private async moving(c: Pool | PoolClient, recoveryId: string | null): Promise<boolean> {
    if (!recoveryId) return false;
    return ((await c.query('select 1 from ops.recoveries where id = $1 and status = any($2)', [recoveryId, ACTIVE_RECOVERY])).rowCount ?? 0) > 0;
  }

  private async escalate(id: string, reason: EscalationReason, actor: string | null = null, note?: string): Promise<boolean> {
    const done = await withTx(this.pool, async (c) => {
      const row = await this.lock(c, id);
      if (!['OPEN', 'VERIFIED', 'APPROVED', 'SUBMITTED'].includes(row.status)) return false;
      const other = await c.query("select 1 from ops.support_cases where uid = $1 and id <> $2 and status in ('OPEN', 'VERIFIED', 'APPROVED', 'ESCALATED')", [row.uid, id]);
      if (other.rowCount) return false;
      await c.query("update ops.support_cases set status = 'ESCALATED', escalated_at = now(), escalated_reason = $2, updated_at = now() where id = $1", [id, reason]);
      await c.query('update ops.recovery_approvals set superseded_at = now() where case_id = $1 and superseded_at is null', [id]);
      await notify(c, row.uid, 'SUPPORT_CASE_ESCALATED', id, true);
      await c.query('insert into audit.log(actor, action, target, outcome, details) values ($1, $2, $3, $4, $5)', [actor ? `staff:${actor}` : 'system', 'support_case.escalate', id, 'ALLOWED', JSON.stringify({ reason, ...(note ? { note } : {}) })]);
      return true;
    });
    if (done) await this.stopDesks(id);
    return done;
  }

  private async stopDesks(id: string): Promise<void> {
    if (this.team) await Promise.all(DESKS.map((d) => this.team!.desks[d].stop(id).catch(() => undefined)));
  }

  async reject(actor: string, id: string, rawReason: unknown) {
    const reason = text(rawReason, 'a reason').slice(0, 500);
    const out = await withTx(this.pool, async (c) => {
      const row = await this.lock(c, id);
      if (!(SUPPORT_OPEN_STATES as readonly string[]).includes(row.status)) throw new AdminError(409, `case is ${row.status.toLowerCase()}`);
      if (row.status === 'ESCALATED') this.onDesk(actor, 'security');
      else if (this.team && !this.deskOf(actor)) throw new AdminError(403, 'only the recovery team can do this');
      if (await this.moving(c, row.recovery_id)) throw new AdminError(409, 'the earlier move is still being cancelled');
      await c.query("update ops.support_cases set status = 'REJECTED', closed_by = $2, closed_reason = $3, updated_at = now() where id = $1", [id, actor, reason]);
      await c.query('update ops.recovery_approvals set superseded_at = now() where case_id = $1 and superseded_at is null', [id]);
      await c.query("update identity.devices set status = 'revoked' where uid = $1 and public_key = $2 and status = 'pending'", [row.uid, row.new_public_key]);
      await c.query("update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now() where uid = $1 and device_public_key = $2 and status = 'pending'", [row.uid, row.new_public_key]);
      await notify(c, row.uid, 'SUPPORT_CASE_REJECTED', id, true);
      await this.audit(c, actor, 'support_case.reject', id, { reason });
      return { uid: row.uid, result: { id, status: 'REJECTED' } };
    });
    await this.stopDesks(id);
    await publishUserEvents(this.redis, [{ uid: out.uid, kind: 'account', id, status: 'SUPPORT_CASE_REJECTED' }]);
    return out.result;
  }

  async tick(): Promise<void> {
    const steps = [() => this.tell(), () => this.watch(), () => this.cancelMoves(), () => this.reopenFailed(), () => this.submitDue(), () => this.activateCompleted(), () => this.remind(), () => this.anchor()];
    let failed = false;
    for (const step of steps) {
      try {
        await step();
      } catch {
        failed = true;
      }
    }
    if (failed) throw new Error('recovery step failed');
  }

  private async suspicion(row: CaseRow): Promise<EscalationReason | null> {
    const earlier = await this.pool.query(
      `select 1 from ops.support_cases where uid = $1 and id <> $2 and created_at > to_timestamp($3 / 1000.0) - interval '30 days' and (status = 'CANCELLED' or escalated_at is not null)
       union all select 1 from ops.recoveries where uid = $1 and status = 'CANCELLED' and created_at > to_timestamp($3 / 1000.0) - interval '30 days' limit 1`,
      [row.uid, row.id, this.now()],
    );
    if (earlier.rowCount) return 'earlier_dispute';
    const changed = this.identity ? await this.identity.credentialsChangedAt(row.uid) : null;
    return changed && this.now() - changed.getTime() < SUPPORT_CREDENTIAL_QUIET_DAYS * 86_400_000 ? 'credentials_changed' : null;
  }

  async tell(limit = 20): Promise<number> {
    if (!this.team) return 0;
    const { rows } = await this.pool.query<CaseRow>(`${CASE_SELECT} where s.status = 'OPEN' and s.told_at is null and a.contract_version = 2 order by s.created_at limit $1`, [limit]);
    let told = 0;
    for (const row of rows) {
      try {
        const input = { caseId: row.id, account: row.account_id, newKey: this.newKey(row) };
        for (const desk of DESKS) await this.team.desks[desk].open(input);
        const reason = await this.suspicion(row);
        await this.pool.query('update ops.support_cases set told_at = now(), updated_at = now() where id = $1', [row.id]);
        if (reason) await this.escalate(row.id, reason);
        told++;
      } catch (err) {
        if (err instanceof DeskRefused && err.reason === 'account_changed') await this.escalate(row.id, 'account_changed');
      }
    }
    return told;
  }

  async watch(limit = 100): Promise<number> {
    if (!this.team) return 0;
    const { rows } = await this.pool.query<{ id: string; status: string; cleared_by: string | null; recovery: string | null }>(
      `select s.id, s.status, s.cleared_by, r.status as recovery from ops.support_cases s join chain.accounts a on a.account_id = s.account_id and a.contract_version = 2 left join ops.recoveries r on r.id = s.recovery_id
        where s.told_at is not null and s.activated_at is null and (s.status in ('OPEN', 'VERIFIED', 'APPROVED', 'ESCALATED') or (s.status = 'SUBMITTED' and coalesce(r.status, '') not in ('COMPLETED', 'FAILED')))
        order by s.updated_at limit $1`,
      [limit],
    );
    let stopped = 0;
    for (const row of rows) {
      const view = await this.team.desks.security.view(row.id).catch(() => null);
      if (row.status === 'ESCALATED') {
        if (!view?.clearance) await this.stopDesks(row.id);
        continue;
      }
      if (row.status === 'VERIFIED' && view?.status === 'OPEN') await this.passOn(row.id);
      const reason: EscalationReason | null = view?.status === 'STOPPED' || (view?.clearance && !row.cleared_by) || row.recovery === 'CANCELLED' ? 'disputed' : view?.moved && row.status !== 'SUBMITTED' ? 'account_changed' : null;
      if (reason && (await this.escalate(row.id, reason))) stopped++;
    }
    return stopped;
  }

  async cancelMoves(limit = 20): Promise<number> {
    if (!this.team || !this.guardian) return 0;
    const { rows } = await this.pool.query<{ id: string; recovery_id: string }>(
      "select s.id, s.recovery_id from ops.support_cases s join ops.recoveries r on r.id = s.recovery_id where s.status = 'ESCALATED' and r.status = 'PENDING_TIMELOCK' limit $1",
      [limit],
    );
    let sent = 0;
    for (const row of rows) {
      const signatures = await Promise.all(DESKS.map((d) => this.team!.desks[d].cancel(row.id).catch(() => null)));
      const guardian = await this.guardian.cancelSupportRecovery(row.recovery_id).catch(() => null);
      if (signatures.some((x) => x === null || x.nonce !== signatures[0]!.nonce) || !guardian?.ok || guardian.guardianNonce !== signatures[0]!.nonce) continue;
      const call = { method: 'cancel_recovery', args: { proofs: { guardian: guardian.signature, desks: { keys: signatures.map((x) => x!.desk), sigs: signatures.map((x) => x!.signature) } } } };
      await withTx(this.pool, async (c) => {
        const moved = await c.query("update ops.recoveries set status = 'CANCEL_REQUESTED', cancel_call = $2, updated_at = now() where id = $1 and status = 'PENDING_TIMELOCK'", [row.recovery_id, JSON.stringify(call)]);
        if (!moved.rowCount) return;
        await c.query("insert into infra.outbox(topic, payload) values ('recovery.cancel', $1)", [JSON.stringify({ recovery_id: row.recovery_id })]);
        await this.audit(c, 'system', 'support_case.cancel_move', row.id, { recovery_id: row.recovery_id });
        sent++;
      });
    }
    return sent;
  }

  async remind(): Promise<void> {
    if (!this.team) return;
    const { rows } = await this.pool.query<{ id: string; status: string; created_at: Date }>("select id, status, created_at from ops.support_cases where status in ('OPEN', 'VERIFIED', 'ESCALATED')");
    for (const row of rows) {
      if (!supportStaffLate(row.created_at, this.now()) || (await this.redis.set(`recovery:late:${row.id}`, '1', 'EX', REMIND_SECONDS, 'NX')) !== 'OK') continue;
      await this.team.desks[row.status === 'OPEN' ? 'support' : 'security'].remind(row.id).catch(() => undefined);
    }
  }

  async anchor(): Promise<void> {
    if (!this.team) return;
    const head = (await this.pool.query<{ seq: string | null; hash: string }>('select seq, hash from audit.recovery_head()')).rows[0];
    if (head?.seq) await this.team.desks.security.anchor(head.seq, head.hash);
  }

  async log(): Promise<{ ok: boolean; console: string | null; support: string | null; security: string | null }> {
    const team = this.needTeam();
    const heads = await team.desks.security.heads();
    const console = (await this.pool.query<{ at: string | null }>('select audit.recovery_broken_at($1) as at', [JSON.stringify(heads)])).rows[0]!.at;
    const [support, security] = await Promise.all(DESKS.map((d) => team.desks[d].log().then((x) => x.brokenAt)));
    return { ok: !console && !support && !security, console, support: support!, security: security! };
  }

  async activateCompleted(limit = 10): Promise<number> {
    if (!this.identity) return 0;
    const done = await this.pool.query<{ id: string; uid: string; new_phone_e164: string | null }>(
      `select s.id, s.uid, s.new_phone_e164 from ops.support_cases s join ops.recoveries r on r.id = s.recovery_id
        where s.status = 'SUBMITTED' and s.activated_at is null and r.status = 'COMPLETED' order by s.created_at limit $1`,
      [limit],
    );
    let activated = 0;
    for (const row of done.rows) {
      try {
        if (row.new_phone_e164) await this.identity.replacePhoneFactor(row.uid, row.new_phone_e164);
        await this.identity.revokeSessions(row.uid);
      } catch {
        await withTx(this.pool, (c) => this.audit(c, 'system', 'support_case.activate', row.id, { reason: 'identity_update_failed' }, 'FAILED'));
        continue;
      }
      await withTx(this.pool, async (c) => {
        let phone = 'unchanged';
        if (row.new_phone_e164) {
          await c.query('savepoint phone');
          try {
            await c.query('update identity.users set phone_e164 = $2, phone_verified_at = now(), updated_at = now() where uid = $1', [row.uid, row.new_phone_e164]);
            phone = 'verified';
          } catch (err) {
            if ((err as { code?: string }).code !== '23505') throw err;
            await c.query('rollback to savepoint phone');
            await c.query('update identity.users set phone_e164 = $2, phone_verified_at = null, updated_at = now() where uid = $1', [row.uid, row.new_phone_e164]);
            phone = 'set_unverified_duplicate';
          }
        }
        await c.query('update ops.support_cases set activated_at = now(), updated_at = now() where id = $1 and activated_at is null', [row.id]);
        await notify(c, row.uid, 'SUPPORT_CASE_COMPLETED', row.id, true);
        await this.audit(c, 'system', 'support_case.activate', row.id, { phone, sessions_revoked: true });
      });
      activated++;
    }
    return activated;
  }

  async reopenFailed(limit = 10): Promise<number> {
    const failed = await this.pool.query<{ id: string }>(
      `select s.id from ops.support_cases s join ops.recoveries r on r.id = s.recovery_id join chain.accounts a on a.account_id = s.account_id
        where s.status = 'SUBMITTED' and r.status = 'FAILED' and a.contract_version = 2 order by s.created_at limit $1`,
      [limit],
    );
    let reopened = 0;
    for (const { id } of failed.rows) if (await this.escalate(id, 'account_changed')) reopened++;
    return reopened;
  }

  async submitDue(limit = 10): Promise<number> {
    if (!this.guardian) return 0;
    const due = await this.pool.query<{ id: string }>(
      `select s.id from ops.support_cases s
        where s.status = 'APPROVED' and s.recovery_id is null
          and not exists (select 1 from ops.recoveries r where r.support_case_id = s.id and r.status = 'FAILED' and r.updated_at > to_timestamp($1 / 1000.0) - $2::interval)
        order by s.created_at limit $3`,
      [this.now(), RETRY_AFTER_REFUSAL, limit],
    );
    let submitted = 0;
    for (const { id } of due.rows) if (await this.submit(id)) submitted++;
    return submitted;
  }

  private async submit(id: string): Promise<boolean> {
    const created = await withTx(this.pool, async (c) => {
      const row = await this.lock(c, id);
      if (row.status !== 'APPROVED' || row.recovery_id) return null;
      if (row.contract_version === 2 && !DESKS.every((d) => row.approvals.includes(d))) return null;
      const issued = (await c.query<{ at: string }>("select decision->'decision'->>'issuedAt' as at from ops.recovery_approvals where case_id = $1 and desk = 'support' and superseded_at is null", [id])).rows[0]?.at;
      const busy = await c.query('select 1 from ops.recoveries where uid = $1 and status = any($2)', [row.uid, ACTIVE_RECOVERY]);
      if (busy.rowCount) return null;
      const r = await c.query<{ id: string }>(
        `insert into ops.recoveries(uid, account_id, new_public_key, status, method, support_case_id, approval_expires_ns) values ($1, $2, $3, 'REQUESTED', 'SUPPORT', $4, $5) returning id`,
        [row.uid, row.account_id, row.new_public_key, id, issued ? recoveryExpiryNs(Number(issued)) : null],
      );
      await c.query('update ops.support_cases set recovery_id = $2, updated_at = now() where id = $1', [id, r.rows[0]!.id]);
      return { recoveryId: r.rows[0]!.id, uid: row.uid };
    });
    if (!created) return false;
    let result: SupportGuardianResponse;
    try {
      result = await this.guardian!.supportRecovery(created.recoveryId);
    } catch {
      result = { ok: false, reason: 'guardian_unavailable' };
    }
    const reason = result.ok ? (/^\d{1,20}$/.test(result.guardianNonce) && SIGNATURE.test(result.signature) ? null : 'guardian_response_invalid') : result.reason.slice(0, 200);
    await withTx(this.pool, async (c) => {
      if (reason !== null || !result.ok) {
        await c.query("update ops.recoveries set status = 'FAILED', reason = $2, updated_at = now() where id = $1 and status = 'REQUESTED'", [created.recoveryId, reason]);
        await c.query('update ops.support_cases set recovery_id = null, updated_at = now() where id = $1', [id]);
        await this.audit(c, 'system', 'support_case.guardian', id, { recovery_id: created.recoveryId, reason }, 'DENIED');
        return;
      }
      await c.query("update ops.recoveries set status = 'SIGNED', guardian_sig = $2, guardian_nonce = $3, updated_at = now() where id = $1 and status = 'REQUESTED'", [created.recoveryId, result.signature, result.guardianNonce]);
      await c.query("update ops.support_cases set status = 'SUBMITTED', updated_at = now() where id = $1", [id]);
      await c.query("insert into infra.outbox(topic, payload) values ('recovery.submit', $1)", [JSON.stringify({ recovery_id: created.recoveryId })]);
      await notify(c, created.uid, 'RECOVERY_REQUESTED', created.recoveryId, true);
      await this.audit(c, 'system', 'support_case.guardian', id, { recovery_id: created.recoveryId });
    });
    if (reason?.includes('credentials_unchanged')) await this.escalate(id, 'credentials_changed');
    else if (reason?.includes('desks_signed') || reason?.includes('approval_in_time')) await this.escalate(id, 'account_changed');
    return reason === null;
  }
}
