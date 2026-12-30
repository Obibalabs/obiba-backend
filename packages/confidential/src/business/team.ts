import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import type { Pool, PoolClient } from 'pg';
import { emailJob, type BusinessRole } from '@obiba/domain';
import type { Action } from './access';
import { BusinessError, forbidden, suspicious } from './errors';
import { queueEmail, type Queryable } from './handoff';
import { normalizeEmail, type LiveDirectory, type VerifiedCaller } from './identity';

export interface TeamOptions {
  now: () => number;
  appOrigin: string;
  invitationSeconds: number;
  invitationsPerDay: number;
  maxMismatches: number;
  token?: () => string;
  anyAccount?: boolean;
}

export const TEAM_DEFAULTS = { invitationSeconds: 7 * 86_400, invitationsPerDay: 5, maxMismatches: 5 };

export type AcceptResult =
  | { status: 'LINKED'; businessId: string; businessName: string; payoutReady: boolean }
  | { status: 'ACTION_REQUIRED'; reason: 'ACCOUNT_INACTIVE' | 'TAG_MISSING' };

export interface BusinessContext {
  id: string;
  canonicalId: string;
  name: string;
  role: BusinessRole;
  actions: string[];
}

export interface InvitationIssued {
  employeeId: string;
  invitationId: string;
  expiresAt: number;
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const CANONICAL = /^[0-9a-f]{24}$/;
const hashToken = (token: string) => createHash('sha256').update(token, 'utf8').digest();
export const defaultTreasuryAccount = (canonicalId: string) =>
  StrKey.encodeEd25519PublicKey(createHash('sha256').update(`obiba:business-treasury:v1:${canonicalId}`, 'utf8').digest());
const label = (value: string, max = 80) => {
  const v = value.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (v.length < 1 || v.length > max || /[\r\n<>]/.test(v)) throw new BusinessError('INVALID_INPUT', 'Enter a shorter name');
  return v;
};

export class Team {
  constructor(
    readonly db: Pool,
    private readonly live: LiveDirectory,
    private readonly opts: TeamOptions,
  ) {}

  now(): number { return this.opts.now(); }

  resolveHandle(handle: string) { return this.live.resolveHandle(handle); }

  profile(uid: string) { return this.live.profile(uid); }

  businessInfo(canonicalId: string) { return this.live.business(canonicalId); }

  membersOf(canonicalId: string) { return this.live.members(canonicalId); }

  get funding(): Pick<LiveDirectory, 'access' | 'beginTreasuryFunding' | 'completeTreasuryFunding' | 'failTreasuryFunding' | 'pendingTreasuryFundings' | 'treasuryPayout' | 'openTreasuryExternalPayout' | 'treasuryExternalPayoutStatus' | 'openPayrollPayout' | 'payoutFeeNeeded' | 'privateFeeNeeded' | 'setPayrollPayoutProvider' | 'payrollPayoutStates' | 'cancelPayrollPayout' | 'nearPayoutAccounts' | 'nearTreasury' | 'draftNearOrder' | 'nearOrderApproved'> { return this.live; }

  async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async audit(c: Queryable, businessId: string | null, actor: string | null, action: string, subject: string | null = null): Promise<string> {
    const { rows } = await c.query('INSERT INTO business_audit (business_id, actor_uid, action, subject, at) VALUES ($1, $2, $3, $4, to_timestamp($5)) RETURNING id', [businessId, actor, action, subject, this.opts.now()]);
    return String(rows[0].id);
  }

  private async canonical(c: Queryable, businessId: string): Promise<{ canonicalId: string; name: string } | null> {
    const { rows } = await c.query('SELECT canonical_id, name FROM businesses WHERE id = $1', [businessId]);
    return rows[0]?.canonical_id ? { canonicalId: rows[0].canonical_id, name: rows[0].name } : null;
  }

  async provision(
    caller: VerifiedCaller,
    canonicalId: string,
    preferredMode: 'confidential' | 'public' = 'confidential',
    opts?: { autoTreasury?: boolean },
  ): Promise<BusinessContext> {
    if (!CANONICAL.test(canonicalId)) throw new BusinessError('NOT_FOUND', 'Not found');
    const access = await this.live.access(canonicalId, caller.uid);
    const business = access ? await this.live.business(canonicalId) : null;
    if (!access || !business) {
      await this.audit(this.db, null, caller.uid, 'denied:business.view');
      throw forbidden();
    }
    const mode = preferredMode === 'public' ? 'public' : 'confidential';
    const treasury = opts?.autoTreasury ? defaultTreasuryAccount(canonicalId) : null;
    const known = await this.db.query('SELECT id, name, treasury_account FROM businesses WHERE canonical_id = $1', [canonicalId]);
    let id = known.rows[0]?.id as string | undefined;
    const needsTreasury = Boolean(treasury && !known.rows[0]?.treasury_account);
    if (!id || known.rows[0].name !== business.name || needsTreasury) {
      const { rows } = await this.db.query(
        `INSERT INTO businesses (id, canonical_id, name, privacy_mode, treasury_account, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7))
         ON CONFLICT (canonical_id) DO UPDATE SET name = EXCLUDED.name, treasury_account = COALESCE(businesses.treasury_account, EXCLUDED.treasury_account) RETURNING id, (xmax = 0) AS inserted`,
        [randomUUID(), canonicalId, label(business.name), mode, treasury, caller.uid, this.opts.now()],
      );
      id = rows[0].id as string;
      if (rows[0].inserted) await this.audit(this.db, id, caller.uid, 'business.provisioned', canonicalId);
    }
    return { id, canonicalId, name: business.name, role: access.role, actions: access.actions };
  }

  async ensureTreasuryAccount(businessId: string, canonicalId: string): Promise<string> {
    const treasury = defaultTreasuryAccount(canonicalId);
    const { rows } = await this.db.query<{ treasury_account: string }>(
      'UPDATE businesses SET treasury_account = COALESCE(treasury_account, $2) WHERE id = $1 RETURNING treasury_account',
      [businessId, treasury],
    );
    return rows[0]?.treasury_account ?? treasury;
  }

  async inspectPrivacyState(canonicalId: string): Promise<{
    exists: boolean;
    businessRowId: string | null;
    privacyMode: 'confidential' | 'public' | null;
    treasuryAccount: string | null;
    availableUnits: string;
    reservedUnits: string;
    pendingPayrollRuns: number;
    pendingTreasuryTransfers: number;
  }> {
    if (!CANONICAL.test(canonicalId)) {
      return {
        exists: false,
        businessRowId: null,
        privacyMode: null,
        treasuryAccount: null,
        availableUnits: '0',
        reservedUnits: '0',
        pendingPayrollRuns: 0,
        pendingTreasuryTransfers: 0,
      };
    }
    const found = await this.db.query<{
      id: string;
      privacy_mode: 'confidential' | 'public';
      treasury_account: string | null;
    }>('SELECT id, privacy_mode, treasury_account FROM businesses WHERE canonical_id = $1', [canonicalId]);
    const row = found.rows[0];
    if (!row) {
      return {
        exists: false,
        businessRowId: null,
        privacyMode: null,
        treasuryAccount: null,
        availableUnits: '0',
        reservedUnits: '0',
        pendingPayrollRuns: 0,
        pendingTreasuryTransfers: 0,
      };
    }
    const [bal, runs, transfers] = await Promise.all([
      this.db.query<{ available_units: string; reserved_units: string }>(
        'SELECT available_units::text, reserved_units::text FROM business_treasury_accounts WHERE business_id = $1',
        [row.id],
      ),
      this.db.query<{ c: string }>(
        "SELECT count(*)::text AS c FROM payroll_runs WHERE business_id = $1 AND state IN ('pending_approval', 'approved', 'executing')",
        [row.id],
      ),
      this.db.query<{ c: string }>(
        "SELECT count(*)::text AS c FROM business_treasury_transfers WHERE business_id = $1 AND state IN ('pending_approval', 'processing')",
        [row.id],
      ),
    ]);
    return {
      exists: true,
      businessRowId: row.id,
      privacyMode: row.privacy_mode,
      treasuryAccount: row.treasury_account,
      availableUnits: bal.rows[0]?.available_units ?? '0',
      reservedUnits: bal.rows[0]?.reserved_units ?? '0',
      pendingPayrollRuns: Number(runs.rows[0]?.c ?? 0),
      pendingTreasuryTransfers: Number(transfers.rows[0]?.c ?? 0),
    };
  }

  async syncPrivacyMode(
    caller: VerifiedCaller,
    canonicalId: string,
    targetMode: 'confidential' | 'public',
  ): Promise<{ businessRowId: string; treasuryAccount: string | null; availableUnits: string; reservedUnits: string }> {
    const ctx = await this.provision(caller, canonicalId, targetMode);
    if (!ctx.actions.includes('treasury.manage')) {
      await this.audit(this.db, ctx.id, caller.uid, 'denied:treasury.manage');
      throw forbidden();
    }
    return this.tx(async (c) => {
      const { rows } = await c.query<{ privacy_mode: string; treasury_account: string | null }>(
        'SELECT privacy_mode, treasury_account FROM businesses WHERE id = $1 FOR UPDATE',
        [ctx.id],
      );
      if (!rows[0]) throw new BusinessError('NOT_FOUND', 'Not found');
      const [runs, transfers, bal] = await Promise.all([
        c.query<{ c: string }>(
          "SELECT count(*)::text AS c FROM payroll_runs WHERE business_id = $1 AND state IN ('pending_approval', 'approved', 'executing')",
          [ctx.id],
        ),
        c.query<{ c: string }>(
          "SELECT count(*)::text AS c FROM business_treasury_transfers WHERE business_id = $1 AND state IN ('pending_approval', 'processing')",
          [ctx.id],
        ),
        c.query<{ available_units: string; reserved_units: string }>(
          'SELECT available_units::text, reserved_units::text FROM business_treasury_accounts WHERE business_id = $1',
          [ctx.id],
        ),
      ]);
      if (Number(runs.rows[0]?.c ?? 0) > 0) {
        throw new BusinessError('PENDING_PAYROLL', 'Complete or cancel pending payroll runs before changing privacy mode');
      }
      if (Number(transfers.rows[0]?.c ?? 0) > 0) {
        throw new BusinessError('PENDING_TREASURY', 'Complete or cancel pending treasury transfers before changing privacy mode');
      }
      if (rows[0].privacy_mode !== targetMode) {
        await c.query('UPDATE businesses SET privacy_mode = $2 WHERE id = $1', [ctx.id, targetMode]);
        await this.audit(c, ctx.id, caller.uid, 'business.privacy.switched', targetMode);
      }
      return {
        businessRowId: ctx.id,
        treasuryAccount: rows[0].treasury_account,
        availableUnits: bal.rows[0]?.available_units ?? '0',
        reservedUnits: bal.rows[0]?.reserved_units ?? '0',
      };
    });
  }

  async role(c: Queryable, businessId: string, uid: string): Promise<BusinessRole | null> {
    const business = await this.canonical(c, businessId);
    return business ? ((await this.live.access(business.canonicalId, uid))?.role ?? null) : null;
  }

  async require(c: Queryable, businessId: string, caller: VerifiedCaller, action: Action): Promise<{ role: BusinessRole; name: string }> {
    const business = await this.canonical(c, businessId);
    const access = business ? await this.live.access(business.canonicalId, caller.uid) : null;
    if (!business || !access || !access.actions.includes(action)) {
      await this.audit(this.db, business ? businessId : null, caller.uid, `denied:${action}`);
      throw forbidden();
    }
    return { role: access.role, name: business.name };
  }

  async recipients(c: Queryable, businessId: string, roles: BusinessRole[], except: string[] = []): Promise<string[]> {
    const business = await this.canonical(c, businessId);
    if (!business) return [];
    const members = await this.live.members(business.canonicalId);
    return members.filter((m) => roles.includes(m.role) && !except.includes(m.uid)).map((m) => m.uid).sort();
  }

  async approvals(c: Queryable, businessId: string, given: Array<{ uid: string; at: number }>): Promise<{ held: Set<string>; lapsed: Set<string> }> {
    const business = given.length ? await this.canonical(c, businessId) : null;
    const standing = business ? await this.live.approverStanding(business.canonicalId, [...new Set(given.map((a) => a.uid))]) : [];
    const of = new Map(standing.map((s) => [s.uid, s]));
    const lapsed = given.filter((a) => (of.get(a.uid)?.recoveredAt ?? -1) >= a.at).map((a) => a.uid);
    return { held: new Set(standing.filter((s) => s.held).map((s) => s.uid)), lapsed: new Set(lapsed) };
  }

  async invite(caller: VerifiedCaller, businessId: string, input: { name: string; email: string }): Promise<InvitationIssued> {
    const email = normalizeEmail(input.email);
    if (!email) throw new BusinessError('INVALID_INPUT', 'Enter a valid email address');
    const name = label(input.name);
    return this.tx(async (c) => {
      const business = await this.require(c, businessId, caller, 'employees.invite');
      const kind = 'email';
      const contact = email;
      const { rows } = await c.query(
        `INSERT INTO employees (id, business_id, name, contact_kind, contact, state, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, 'invited', $6, to_timestamp($7))
         ON CONFLICT (business_id, contact_kind, contact) DO UPDATE SET name = CASE WHEN employees.state = 'linked' THEN employees.name ELSE EXCLUDED.name END
         RETURNING id, state`,
        [randomUUID(), businessId, name, kind, contact, caller.uid, this.opts.now()],
      );
      const employee = rows[0];
      if (employee.state === 'linked') throw new BusinessError('ALREADY_LINKED', 'This person is already on your team');
      if (employee.state === 'removed') await c.query("UPDATE employees SET state = 'invited' WHERE id = $1", [employee.id]);
      return this.issue(c, caller, businessId, business.name, employee.id, name, contact);
    });
  }

  async resend(caller: VerifiedCaller, businessId: string, employeeId: string): Promise<InvitationIssued> {
    return this.tx(async (c) => {
      const business = await this.require(c, businessId, caller, 'employees.invite');
      const { rows } = await c.query('SELECT id, name, contact_kind, contact, state FROM employees WHERE id = $1 AND business_id = $2 FOR UPDATE', [employeeId, businessId]);
      const e = rows[0];
      if (!e || e.state !== 'invited') throw new BusinessError('NOT_FOUND', 'There is no open invitation for this person');
      return this.issue(c, caller, businessId, business.name, e.id, e.name, e.contact);
    });
  }

  private async issue(c: PoolClient, caller: VerifiedCaller, businessId: string, businessName: string, employeeId: string, name: string, contact: string): Promise<InvitationIssued> {
    const now = this.opts.now();
    await c.query('SELECT 1 FROM employees WHERE id = $1 FOR UPDATE', [employeeId]);
    const recent = await c.query('SELECT count(*)::int AS n FROM employee_invitations WHERE employee_id = $1 AND created_at > to_timestamp($2)', [employeeId, now - 86_400]);
    if (recent.rows[0].n >= this.opts.invitationsPerDay) throw new BusinessError('RATE_LIMITED', 'Too many invitations for this person today');
    const old = await c.query("UPDATE employee_invitations SET state = 'superseded', closed_at = to_timestamp($2) WHERE employee_id = $1 AND state = 'pending' RETURNING id", [employeeId, now]);
    const token = (this.opts.token ?? (() => randomBytes(32).toString('base64url')))();
    const invitationId = randomUUID();
    const expiresAt = now + this.opts.invitationSeconds;
    await c.query(
      `INSERT INTO employee_invitations (id, employee_id, token_hash, state, expires_at, created_by, created_at)
       VALUES ($1, $2, $3, 'pending', to_timestamp($4), $5, to_timestamp($6))`,
      [invitationId, employeeId, hashToken(token), expiresAt, caller.uid, now],
    );
    await this.audit(c, businessId, caller.uid, (old.rowCount ?? 0) > 0 ? 'invitation.reissued' : 'invitation.created', employeeId);
    await queueEmail(c, emailJob('EMPLOYEE_INVITED', { email: contact }, `confidential:invite:${invitationId}`, {
      businessName, employeeName: name, token, expiresAt: new Date(expiresAt * 1000).toISOString(),
    }), now);
    return { employeeId, invitationId, expiresAt };
  }

  async withdraw(caller: VerifiedCaller, businessId: string, employeeId: string, reason: 'CANCELLED' | 'REVOKED'): Promise<void> {
    await this.tx(async (c) => {
      const business = await this.require(c, businessId, caller, 'employees.invite');
      const { rows } = await c.query(
        `UPDATE employee_invitations i SET state = $3, closed_at = to_timestamp($4) FROM employees e
         WHERE i.employee_id = e.id AND e.id = $1 AND e.business_id = $2 AND i.state = 'pending'
         RETURNING i.id, e.contact_kind, e.contact`,
        [employeeId, businessId, reason === 'REVOKED' ? 'revoked' : 'cancelled', this.opts.now()],
      );
      const inv = rows[0];
      if (!inv) throw new BusinessError('NOT_FOUND', 'There is no open invitation for this person');
      await this.audit(c, businessId, caller.uid, `invitation.${reason.toLowerCase()}`, employeeId);
      await queueEmail(c, emailJob('EMPLOYEE_INVITATION_WITHDRAWN', { email: inv.contact }, `confidential:invite:${inv.id}:withdrawn`, { businessName: business.name, reason }), this.opts.now());
    });
  }

  async accept(caller: VerifiedCaller, token: string): Promise<AcceptResult> {
    if (!TOKEN.test(token)) throw new BusinessError('INVALID_INVITATION', 'This invitation is not valid');
    const profile = await this.live.profile(caller.uid);
    return this.tx(async (c) => {
      const now = this.opts.now();
      const { rows } = await c.query(
        `SELECT i.id, i.state, extract(epoch FROM i.expires_at)::bigint AS expires, i.mismatches, e.id AS employee_id, e.name, e.contact_kind, e.contact,
                e.state AS employee_state, b.id AS business_id, b.canonical_id, b.name AS business_name
           FROM employee_invitations i JOIN employees e ON e.id = i.employee_id JOIN businesses b ON b.id = e.business_id
          WHERE i.token_hash = $1 FOR UPDATE OF i, e`,
        [hashToken(token)],
      );
      const inv = rows[0];
      if (!inv || inv.state !== 'pending') throw new BusinessError('INVALID_INVITATION', 'This invitation is no longer valid');
      if (Number(inv.expires) <= now) {
        await c.query("UPDATE employee_invitations SET state = 'expired', closed_at = to_timestamp($2) WHERE id = $1", [inv.id, now]);
        return { expired: true } as never;
      }
      const matches = caller.emailVerified && normalizeEmail(caller.email) === inv.contact;
      if (!matches) {
        const mismatches = inv.mismatches + 1;
        const revoke = mismatches >= this.opts.maxMismatches;
        await c.query(`UPDATE employee_invitations SET mismatches = $2${revoke ? ", state = 'revoked', closed_at = to_timestamp($3)" : ''} WHERE id = $1`, revoke ? [inv.id, mismatches, now] : [inv.id, mismatches]);
        await this.audit(c, inv.business_id, caller.uid, revoke ? 'invitation.revoked_after_mismatches' : 'invitation.contact_mismatch', inv.employee_id);
        return { mismatch: true } as never;
      }
      const ownerOf = (reason: 'ACCOUNT_INACTIVE' | 'TAG_MISSING' | 'ACCOUNT_MISSING') => ({ businessName: inv.business_name, employeeName: inv.name, reason });
      if (!profile || !profile.active || !profile.handle) {
        const reason: 'ACCOUNT_INACTIVE' | 'TAG_MISSING' = !profile || !profile.active ? 'ACCOUNT_INACTIVE' : 'TAG_MISSING';
        await this.audit(c, inv.business_id, caller.uid, `invitation.blocked.${reason.toLowerCase()}`, inv.employee_id);
        await queueEmail(c, emailJob('EMPLOYEE_ACTION_REQUIRED', { uid: caller.uid }, `confidential:blocked:${inv.id}:${reason}`, { ...ownerOf(reason), audience: 'EMPLOYEE' }), now);
        for (const admin of await this.recipients(c, inv.business_id, ['admin'])) {
          await queueEmail(c, emailJob('EMPLOYEE_ACTION_REQUIRED', { uid: admin }, `confidential:blocked:${inv.id}:${reason}:${admin}`, { ...ownerOf(reason), audience: 'ADMIN' }), now);
        }
        return { status: 'ACTION_REQUIRED', reason } as AcceptResult;
      }
      const taken = await c.query('SELECT 1 FROM employees WHERE business_id = $1 AND uid = $2', [inv.business_id, caller.uid]);
      if (taken.rowCount) throw new BusinessError('ALREADY_LINKED', 'Your account is already on this team');
      await c.query("UPDATE employees SET state = 'linked', uid = $2, handle = $3, linked_at = to_timestamp($4) WHERE id = $1", [inv.employee_id, caller.uid, profile.handle, now]);
      await c.query("UPDATE employee_invitations SET state = 'accepted', closed_at = to_timestamp($2) WHERE id = $1", [inv.id, now]);
      await this.audit(c, inv.business_id, caller.uid, 'employee.linked', inv.employee_id);
      const payout = await c.query('SELECT 1 FROM payout_accounts WHERE uid = $1', [caller.uid]);
      const payoutReady = this.opts.anyAccount === true || (payout.rowCount ?? 0) > 0;
      await queueEmail(c, emailJob('EMPLOYEE_LINKED', { uid: caller.uid }, `confidential:linked:${inv.id}`, { businessName: inv.business_name, handle: profile.handle }), now);
      for (const uid of await this.recipients(c, inv.business_id, ['admin', 'payroll_maker'], [caller.uid])) {
        await queueEmail(c, emailJob('EMPLOYEE_ONBOARDED', { uid }, `confidential:linked:${inv.id}:${uid}`, { businessName: inv.business_name, employeeName: inv.name, handle: profile.handle }), now);
      }
      if (!payoutReady) {
        await queueEmail(c, emailJob('EMPLOYEE_ACTION_REQUIRED', { uid: caller.uid }, `confidential:payout:${inv.id}`, { ...ownerOf('ACCOUNT_MISSING'), audience: 'EMPLOYEE' }), now);
        for (const admin of await this.recipients(c, inv.business_id, ['admin'], [caller.uid])) {
          await queueEmail(c, emailJob('EMPLOYEE_ACTION_REQUIRED', { uid: admin }, `confidential:payout:${inv.id}:${admin}`, { ...ownerOf('ACCOUNT_MISSING'), audience: 'ADMIN' }), now);
        }
      }
      return { status: 'LINKED', businessId: inv.canonical_id, businessName: inv.business_name, payoutReady } as AcceptResult;
    }).then((result) => {
      if ((result as { expired?: boolean }).expired) throw new BusinessError('INVALID_INVITATION', 'This invitation is no longer valid');
      if ((result as { mismatch?: boolean }).mismatch) throw suspicious(4101);
      return result;
    });
  }

  async remove(caller: VerifiedCaller, businessId: string, employeeId: string): Promise<void> {
    await this.tx(async (c) => {
      const business = await this.require(c, businessId, caller, 'employees.remove');
      const { rows } = await c.query('SELECT state, uid FROM employees WHERE id = $1 AND business_id = $2 FOR UPDATE', [employeeId, businessId]);
      const e = rows[0];
      if (!e || e.state === 'removed') throw new BusinessError('NOT_FOUND', 'This person is not on your team');
      const now = this.opts.now();
      await c.query("UPDATE employees SET state = 'removed', former_uid = coalesce(uid, former_uid), uid = NULL WHERE id = $1", [employeeId]);
      await c.query("UPDATE employee_invitations SET state = 'cancelled', closed_at = to_timestamp($2) WHERE employee_id = $1 AND state = 'pending'", [employeeId, now]);
      const auditId = await this.audit(c, businessId, caller.uid, 'employee.removed', employeeId);
      if (e.uid) await queueEmail(c, emailJob('EMPLOYEE_UNLINKED', { uid: e.uid }, `confidential:unlinked:${auditId}`, { businessName: business.name }), now);
    });
  }

  async bindPayoutAccount(uid: string, account: string, operationId: string): Promise<'bound' | 'unchanged'> {
    return this.tx(async (c) => {
      const now = this.opts.now();
      const { rows } = await c.query('SELECT uid, account FROM payout_accounts WHERE uid = $1 OR account = $2 FOR UPDATE', [uid, account]);
      if (rows.some((r) => r.uid === uid && r.account === account)) return 'unchanged';
      if (rows.length > 0) {
        await this.audit(c, null, uid, 'payout.bind_conflict');
        throw suspicious(4102);
      }
      await c.query('INSERT INTO payout_accounts (uid, account, bound_operation, bound_at) VALUES ($1, $2, $3, to_timestamp($4))', [uid, account, operationId, now]);
      await this.audit(c, null, uid, 'payout.bound');
      await queueEmail(c, emailJob('ACCOUNT_SECURITY_CHANGED', { uid }, `confidential:payout-bound:${operationId}`, { change: 'PAYOUT_SET_UP', at: new Date(now * 1000).toISOString() }), now);
      return 'bound';
    });
  }

  async recordKeysUpdated(uid: string, account: string, operationId: string): Promise<void> {
    await this.tx(async (c) => {
      const now = this.opts.now();
      const r = await c.query('UPDATE payout_accounts SET keys_updated_at = to_timestamp($3) WHERE uid = $1 AND account = $2', [uid, account, now]);
      if (!r.rowCount) return;
      await this.audit(c, null, uid, 'payout.keys_updated');
      await queueEmail(c, emailJob('ACCOUNT_SECURITY_CHANGED', { uid }, `confidential:keys:${operationId}`, { change: 'KEYS_UPDATED', at: new Date(now * 1000).toISOString() }), now);
    });
  }
}
