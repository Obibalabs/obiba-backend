import { MemorySink } from '../src/alerts';
import { EmailHandoff, HANDOFF_DEFAULTS } from '../src/business/handoff';
import { PgLiveDirectory, type LiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { TEAM_DEFAULTS, Team } from '../src/business/team';
import { startTwoDatabases, type TwoDatabases } from './live-db';
import { canonicalBusiness, setRole } from './canonical';

let dbs: TwoDatabases;
let clock = 1_800_000_000;
const now = () => clock;
let tokens = 0;
let phones = 0;
const token = () => `tok${String(++tokens).padStart(4, '0')}${'x'.repeat(36)}`;

const ADMIN = 'uid-admin-1';
const MAKER = 'uid-maker-1';
const AMA = 'uid-ama';
const KOFI = 'uid-kofi';
const NOTAG = 'uid-notag';
const caller = (uid: string, email: string | null = null, emailVerified = true): VerifiedCaller => ({ uid, email, emailVerified, authTime: clock });

async function user(uid: string, name: string, handle: string | null, email: string, phone: string | null = null, verified = false) {
  await dbs.liveAdmin.query(
    `insert into identity.users(uid, display_name, handle, email, phone_e164, phone_verified_at) values ($1, $2, $3, $4, $5, case when $6 then now() end)`,
    [uid, name, handle, email, phone ?? `+23324${String(++phones).padStart(7, '0')}`, verified],
  );
}

class FlakyDirectory implements LiveDirectory {
  down = false;
  calls = 0;
  constructor(private readonly inner: LiveDirectory) {}
  profile(uid: string) { return this.inner.profile(uid); }
  resolveHandle(handle: string) { return this.inner.resolveHandle(handle); }
  business(id: string) { return this.inner.business(id); }
  access(id: string, uid: string) { return this.inner.access(id, uid); }
  members(id: string) { return this.inner.members(id); }
  approverStanding(id: string, uids: string[]) { return this.inner.approverStanding(id, uids); }
  beginTreasuryFunding(i: Parameters<LiveDirectory['beginTreasuryFunding']>[0]) { return this.inner.beginTreasuryFunding(i); }
  completeTreasuryFunding(id: string, transferId: string) { return this.inner.completeTreasuryFunding(id, transferId); }
  failTreasuryFunding(id: string, reason: string) { return this.inner.failTreasuryFunding(id, reason); }
  pendingTreasuryFundings(limit: number, age: number) { return this.inner.pendingTreasuryFundings(limit, age); }
  treasuryPayout(transferId: string, businessId: string, recipientUid: string, units: string) { return this.inner.treasuryPayout(transferId, businessId, recipientUid, units); }
  openPayrollPayout(i: Parameters<LiveDirectory['openPayrollPayout']>[0]) { return this.inner.openPayrollPayout(i); }
  setPayrollPayoutProvider(payoutId: string, providerId: string) { return this.inner.setPayrollPayoutProvider(payoutId, providerId); }
  payrollPayoutStates(runId: string) { return this.inner.payrollPayoutStates(runId); }
  cancelPayrollPayout(payoutId: string) { return this.inner.cancelPayrollPayout(payoutId); }
  async enqueueEmail(job: Parameters<LiveDirectory['enqueueEmail']>[0]) {
    this.calls++;
    if (this.down) throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    return this.inner.enqueueEmail(job);
  }
}

let live: FlakyDirectory;
let team: Team;
let alerts: MemorySink;
let handoff: EmailHandoff;
let business: string;
let canonicalId: string;

async function outbox(kind?: string) {
  const { rows } = await dbs.liveAdmin.query("select payload from infra.outbox where topic = 'notify.email' and ($1::text is null or payload->>'kind' = $1) order by id", [kind ?? null]);
  return rows.map((r) => r.payload);
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  live = new FlakyDirectory(new PgLiveDirectory(dbs.bridge));
  alerts = new MemorySink();
  team = new Team(dbs.confidential, live, { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.obibajk.com', token });
  handoff = new EmailHandoff(dbs.confidential, live, alerts, { ...HANDOFF_DEFAULTS, now });
  await user(ADMIN, 'Abena Admin', 'abena', 'abena@kova.example');
  await user(MAKER, 'Kwame Maker', 'kwame', 'kwame@kova.example');
  await user(AMA, 'Ama Mensah', 'ama', 'old-snapshot@example.com', '+233200000001', true);
  await user(KOFI, 'Kofi Boateng', 'kofi', 'kofi@example.com', '+233200000002', false);
  await user(NOTAG, 'No Tag', null, 'notag@example.com');
  canonicalId = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Kova Audio', [[MAKER, 'payroll_maker']]);
  business = (await team.provision(caller(ADMIN, 'abena@kova.example'), canonicalId)).id;
  await handoff.drain();
}, 240_000);

afterAll(async () => {
  await dbs.stop();
});

describe('live identity bridge', () => {
  test('the bridge role can only call the narrow functions, never read users or write the outbox directly', async () => {
    await expect(dbs.bridge.query('select email from identity.users limit 1')).rejects.toThrow(/permission denied/);
    await expect(dbs.bridge.query("insert into infra.outbox(topic, payload) values ('notify.email', '{}')")).rejects.toThrow(/permission denied/);
    const reset = { uid: AMA, kind: 'PASSWORD_RESET', ref: null, dedupe: 'confidential:abuse:0001', data: {} };
    await expect(dbs.bridge.query('select bridge.enqueue_email($1::jsonb)', [JSON.stringify(reset)])).rejects.toThrow(/not allowed/);
    const direct = { email: 'x@example.com', kind: 'PAYROLL_PAID', ref: null, dedupe: 'confidential:abuse:0002', data: {} };
    await expect(dbs.bridge.query('select bridge.enqueue_email($1::jsonb)', [JSON.stringify(direct)])).rejects.toThrow(/addressed to a user/);
    const unknown = { uid: 'uid-nobody', kind: 'PAYROLL_PAID', ref: null, dedupe: 'confidential:abuse:0003', data: {} };
    await expect(dbs.bridge.query('select bridge.enqueue_email($1::jsonb)', [JSON.stringify(unknown)])).rejects.toThrow(/unknown user/);
    expect(await live.profile(AMA)).toEqual({ uid: AMA, handle: 'ama', displayName: 'Ama Mensah', active: true });
  });

  test('payroll uses the canonical business: provisioning is idempotent, member-only and follows the Obiba name', async () => {
    expect((await team.provision(caller(ADMIN), canonicalId)).id).toBe(business);
    expect((await team.provision(caller(MAKER), canonicalId)).role).toBe('payroll_maker');
    const rows = await dbs.confidential.query('select id, name from businesses where canonical_id = $1', [canonicalId]);
    expect(rows.rows).toEqual([{ id: business, name: 'Kova Audio' }]);
    const provisioned = await dbs.confidential.query("select count(*)::int as n from business_audit where action = 'business.provisioned' and business_id = $1", [business]);
    expect(provisioned.rows[0].n).toBe(1);
    await expect(team.provision(caller(KOFI), canonicalId)).rejects.toThrow('You do not have permission to do this');
    await expect(team.provision(caller(ADMIN), 'f'.repeat(24))).rejects.toThrow('You do not have permission to do this');
    await expect(team.provision(caller(ADMIN), 'not-a-business')).rejects.toThrow('Not found');
    await dbs.liveAdmin.query("update ops.businesses set name = 'Kova Audio Ltd' where business_id = $1", [canonicalId]);
    expect((await team.provision(caller(ADMIN), canonicalId)).name).toBe('Kova Audio Ltd');
    await dbs.liveAdmin.query("update ops.businesses set name = 'Kova Audio' where business_id = $1", [canonicalId]);
    await team.provision(caller(ADMIN), canonicalId);
    await expect(dbs.confidential.query("update businesses set canonical_id = $2 where id = $1", [business, 'e'.repeat(24)])).rejects.toThrow(/permanent/);
  });

  test('roles change in one place: removing a member in Obiba removes their payroll access at once', async () => {
    await setRole(dbs.liveAdmin, canonicalId, MAKER, null);
    await expect(team.invite(caller(MAKER, 'kwame@kova.example'), business, { name: 'Nobody', email: 'nobody@example.com' })).rejects.toThrow('You do not have permission to do this');
    await setRole(dbs.liveAdmin, canonicalId, MAKER, 'payroll_maker');
    const denied = await dbs.confidential.query("select actor_uid from business_audit where action = 'denied:employees.invite'");
    expect(denied.rows).toEqual([{ actor_uid: MAKER }]);
  });
});

describe('employee invitations', () => {
  let first: string;

  test('an email invitation is queued with the token, the database keeps only its hash', async () => {
    const issued = await team.invite(caller(MAKER), business, { name: 'Ama Mensah', email: '  AMA@Example.com ' });
    first = `tok${String(tokens).padStart(4, '0')}${'x'.repeat(36)}`;
    const stored = await dbs.confidential.query('select encode(token_hash, $1) as h from employee_invitations where id = $2', ['hex', issued.invitationId]);
    expect(stored.rows[0].h).not.toContain(first);
    expect(await handoff.drain()).toEqual({ handedOff: 1, retrying: 0, dead: 0 });
    const [mail] = await outbox('EMPLOYEE_INVITED');
    expect(mail).toEqual({ email: 'ama@example.com', kind: 'EMPLOYEE_INVITED', ref: null, dedupe: `confidential:invite:${issued.invitationId}`, data: expect.objectContaining({ businessName: 'Kova Audio', employeeName: 'Ama Mensah', token: first }) });
  });

  test('resending invalidates the earlier link and sends a new one', async () => {
    const issued = await team.resend(caller(MAKER), business, (await dbs.confidential.query("select id from employees where contact = 'ama@example.com'")).rows[0].id);
    await handoff.drain();
    const invites = await outbox('EMPLOYEE_INVITED');
    expect(invites).toHaveLength(2);
    expect(invites[1].dedupe).toBe(`confidential:invite:${issued.invitationId}`);
    await expect(team.accept(caller(AMA, 'ama@example.com'), first)).rejects.toThrow('This invitation is no longer valid');
  });

  test('acceptance needs the live verified email claim, not the stored email snapshot', async () => {
    const current = invites().then((x) => x[1].data.token as string);
    const tok = await current;
    await dbs.liveAdmin.query("update identity.users set email = 'ama@example.com' where uid = $1", [KOFI]);
    await expect(team.accept(caller(KOFI, 'kofi@example.com'), tok)).rejects.toThrow('Something went wrong (error code 4101)');
    await expect(team.accept(caller(AMA, 'ama@example.com', false), tok)).rejects.toThrow('Something went wrong (error code 4101)');
    const audit = await dbs.confidential.query("select count(*)::int as n from business_audit where action = 'invitation.contact_mismatch'");
    expect(audit.rows[0].n).toBe(2);
  });

  test('a matching verified email links the existing account once, even when accepted twice at the same time', async () => {
    const tok = (await invites())[1].data.token as string;
    const results = await Promise.allSettled([team.accept(caller(AMA, 'Ama@Example.com'), tok), team.accept(caller(AMA, 'ama@example.com'), tok)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value : null)).find(Boolean)).toEqual({ status: 'LINKED', businessId: canonicalId, businessName: 'Kova Audio', payoutReady: false });
    const employee = await dbs.confidential.query("select state, uid, handle from employees where contact = 'ama@example.com'");
    expect(employee.rows[0]).toEqual({ state: 'linked', uid: AMA, handle: 'ama' });
    await handoff.drain();
    expect(await outbox('EMPLOYEE_LINKED')).toEqual([expect.objectContaining({ uid: AMA, data: { businessName: 'Kova Audio', handle: 'ama' } })]);
    expect((await outbox('EMPLOYEE_ONBOARDED')).map((m) => m.uid).sort()).toEqual([ADMIN, MAKER]);
    expect((await outbox('EMPLOYEE_ACTION_REQUIRED')).map((m) => [m.uid, m.data.audience, m.data.reason])).toEqual([[AMA, 'EMPLOYEE', 'ACCOUNT_MISSING'], [ADMIN, 'ADMIN', 'ACCOUNT_MISSING']]);
  });

  test('cancelling an invitation notifies the invitee and kills the link', async () => {
    await team.invite(caller(MAKER), business, { name: 'Esi Owusu', email: 'esi@example.com' });
    await handoff.drain();
    const tok = (await outbox('EMPLOYEE_INVITED')).at(-1).data.token as string;
    const esi = (await dbs.confidential.query("select id from employees where contact = 'esi@example.com'")).rows[0].id;
    await team.withdraw(caller(MAKER), business, esi, 'CANCELLED');
    await handoff.drain();
    expect(await outbox('EMPLOYEE_INVITATION_WITHDRAWN')).toEqual([expect.objectContaining({ email: 'esi@example.com', data: { businessName: 'Kova Audio', reason: 'CANCELLED' } })]);
    await expect(team.accept(caller('uid-esi', 'esi@example.com'), tok)).rejects.toThrow('This invitation is no longer valid');
  });

  test('invitations are email only', async () => {
    await expect(team.invite(caller(ADMIN), business, { name: 'Kofi Boateng', email: '020 000 0002' })).rejects.toThrow('Enter a valid email address');
    await expect(dbs.confidential.query("insert into employees (id, business_id, name, contact_kind, contact, state, created_by, created_at) values (gen_random_uuid(), $1, 'K', 'phone', '+233200000002', 'invited', 'x', now())", [business])).rejects.toThrow(/check constraint/);
  });

  test('an account without a tag is told what to do and stays unlinked', async () => {
    await team.invite(caller(ADMIN), business, { name: 'No Tag', email: 'notag@example.com' });
    await handoff.drain();
    const tok = (await outbox('EMPLOYEE_INVITED')).at(-1).data.token as string;
    await expect(team.accept(caller(NOTAG, 'notag@example.com'), tok)).resolves.toEqual({ status: 'ACTION_REQUIRED', reason: 'TAG_MISSING' });
    await handoff.drain();
    expect((await outbox('EMPLOYEE_ACTION_REQUIRED')).filter((m) => m.data.reason === 'TAG_MISSING').map((m) => [m.uid, m.data.audience])).toEqual([[NOTAG, 'EMPLOYEE'], [ADMIN, 'ADMIN']]);
    expect((await dbs.confidential.query("select state from employees where contact = 'notag@example.com'")).rows[0].state).toBe('invited');
  });

  test('five wrong-account attempts revoke the invitation', async () => {
    await team.invite(caller(ADMIN), business, { name: 'Yaw', email: 'yaw@example.com' });
    await handoff.drain();
    const tok = (await outbox('EMPLOYEE_INVITED')).at(-1).data.token as string;
    for (let i = 0; i < 5; i++) await expect(team.accept(caller(KOFI, 'kofi@example.com'), tok)).rejects.toThrow('error code 4101');
    await expect(team.accept(caller('uid-yaw', 'yaw@example.com'), tok)).rejects.toThrow('This invitation is no longer valid');
  });

  test('removing a linked employee sends a security notice', async () => {
    const ama = (await dbs.confidential.query("select id from employees where contact = 'ama@example.com'")).rows[0].id;
    await team.remove(caller(ADMIN), business, ama);
    await handoff.drain();
    expect(await outbox('EMPLOYEE_UNLINKED')).toEqual([expect.objectContaining({ uid: AMA, data: { businessName: 'Kova Audio' } })]);
  });
});

describe('email hand-off to the existing email service', () => {
  test('email service downtime never blocks linking, retries with backoff, and never duplicates', async () => {
    live.down = true;
    const before = (await outbox()).length;
    await team.invite(caller(ADMIN), business, { name: 'Akos', email: 'akos@example.com' });
    expect(await handoff.drain()).toEqual({ handedOff: 0, retrying: 1, dead: 0 });
    expect(alerts.rules()).toContain('email_handoff_retrying');
    expect(await handoff.drain()).toEqual({ handedOff: 0, retrying: 0, dead: 0 });
    expect((await handoff.backlog()).pending).toBe(1);
    live.down = false;
    clock += HANDOFF_DEFAULTS.baseSeconds;
    expect(await handoff.drain()).toEqual({ handedOff: 1, retrying: 0, dead: 0 });
    expect(await handoff.drain()).toEqual({ handedOff: 0, retrying: 0, dead: 0 });
    expect((await outbox()).length).toBe(before + 1);
  });

  test('a job the live bridge refuses is dead-lettered and pages', async () => {
    await dbs.confidential.query(
      "insert into email_handoffs (dedupe_key, kind, job, state, next_attempt_at, created_at) values ('confidential:bad:00001', 'PAYROLL_PAID', $1, 'pending', to_timestamp($2), to_timestamp($2))",
      [JSON.stringify({ uid: 'uid-nobody', kind: 'PAYROLL_PAID', ref: null, dedupe: 'confidential:bad:00001', data: {} }), clock],
    );
    expect(await handoff.drain()).toEqual({ handedOff: 0, retrying: 0, dead: 1 });
    expect(alerts.fired.find((a) => a.rule === 'email_handoff_dead')).toMatchObject({ severity: 'page', metrics: { kind: 'PAYROLL_PAID', attempts: 1 } });
    expect((await handoff.backlog()).dead).toBe(1);
  });

  test('payout account binding is one-to-one and sends a security notice', async () => {
    await expect(team.bindPayoutAccount(AMA, 'GAMAACCOUNT', 'op-bind-0001')).resolves.toBe('bound');
    await expect(team.bindPayoutAccount(AMA, 'GAMAACCOUNT', 'op-bind-0001')).resolves.toBe('unchanged');
    await expect(team.bindPayoutAccount(KOFI, 'GAMAACCOUNT', 'op-bind-0002')).rejects.toThrow('Something went wrong (error code 4102)');
    await team.recordKeysUpdated(AMA, 'GAMAACCOUNT', 'op-rekey-0001');
    await handoff.drain();
    expect((await outbox('ACCOUNT_SECURITY_CHANGED')).map((m) => [m.uid, m.data.change])).toEqual([[AMA, 'PAYOUT_SET_UP'], [AMA, 'KEYS_UPDATED']]);
  });
});

async function invites() {
  return outbox('EMPLOYEE_INVITED');
}
