import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { MemorySink } from '../src/alerts';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { NO_PROVER, Payroll } from '../src/business/payroll';
import { PayrollSchedules, type ScheduleInput } from '../src/business/schedules';
import { TEAM_DEFAULTS, Team } from '../src/business/team';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, Relayer } from '../src/relayer';
import { RpcPool } from '../src/rpc';
import { FakeChain, FakeFactory, FakeRpc } from './fakes';
import { startTwoDatabases, type TwoDatabases } from './live-db';
import { canonicalBusiness } from './canonical';

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 1));
const TREASURY = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();
const AMA_ACCT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 15)).publicKey();
const ESI_ACCT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 16)).publicKey();
const [ADMIN, MAKER, CHECKER, VIEWER, AMA, ESI, KOFI] = ['uid-s-admin', 'uid-s-maker', 'uid-s-checker', 'uid-s-viewer', 'uid-s-ama', 'uid-s-esi', 'uid-s-kofi'];

let dbs: TwoDatabases;
let clock = Date.UTC(2027, 0, 13, 9) / 1000;
const now = () => clock;
const caller = (uid: string, email: string | null = null): VerifiedCaller => ({ uid, email, emailVerified: true, authTime: clock });
let team: Team;
let payroll: Payroll;
let schedules: PayrollSchedules;
let business: string;
const employees: Record<string, string> = {};

const weekly: ScheduleInput = { frequency: 'weekly', firstPayDate: '2027-01-22', monthLast: false, prepareDays: 3, approveDays: 1, endsOn: null, maxPayments: null };

beforeAll(async () => {
  dbs = await startTwoDatabases();
  let n = 0;
  for (const [uid, name, handle] of [[ADMIN, 'Abena Admin', 'sabena'], [MAKER, 'Kwame Maker', 'skwame'], [CHECKER, 'Kojo Checker', 'skojo'], [VIEWER, 'Vida Viewer', 'svida'], [AMA, 'Ama Mensah', 'sama'], [ESI, 'Esi Owusu', 'sesi'], [KOFI, 'Kofi Boateng', 'skofi']]) {
    await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, $2, $3, $4, $5)', [uid, name, handle, `${handle}@example.com`, `+23329${String(++n).padStart(7, '0')}`]);
  }
  const live = new PgLiveDirectory(dbs.bridge);
  team = new Team(dbs.confidential, live, { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.obibajk.com' });
  const alerts = new MemorySink();
  const relayer = new Relayer(dbs.confidential, new RpcPool([new FakeRpc('a', new FakeChain())]), new FakeFactory(), alerts, {
    ...DEFAULT_OPTIONS, owner: 'w', source: TREASURY, feeFloor: 0n, now, allow: { [TOKEN]: ['confidential_transfer_batch'] }, bound: BOUND_FUNCTIONS, quotaPerHour: { user: 3, business: 50 },
  });
  payroll = new Payroll(team, relayer, NO_PROVER, alerts, { now, token: TOKEN, batchSize: 8, maxUnits: 100_000_000_000n });
  schedules = new PayrollSchedules(team, now);
  const canonicalId = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Kova Audio', [[MAKER, 'payroll_maker'], [CHECKER, 'payroll_checker'], [VIEWER, 'viewer']]);
  business = (await team.provision(caller(ADMIN), canonicalId)).id;
  for (const [uid, name, handle] of [[AMA, 'Ama Mensah', 'sama'], [ESI, 'Esi Owusu', 'sesi'], [KOFI, 'Kofi Boateng', 'skofi']] as const) {
    const tok = `${handle}${'t'.repeat(43 - handle.length)}`;
    const t = new Team(dbs.confidential, live, { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.obibajk.com', token: () => tok });
    employees[uid] = (await t.invite(caller(MAKER), business, { name, email: `${handle}@example.com` })).employeeId;
    await team.accept(caller(uid, `${handle}@example.com`), tok);
  }
  await team.bindPayoutAccount(AMA, AMA_ACCT, 'op-bind-sama-0001');
  await team.bindPayoutAccount(ESI, ESI_ACCT, 'op-bind-sesi-0001');
  await payroll.setTreasury(caller(ADMIN), business, TREASURY);
  for (const uid of [AMA, ESI, KOFI]) await payroll.setCompensation(caller(MAKER), business, employees[uid]!, '2500000000');
}, 300_000);

afterAll(async () => {
  await dbs.stop();
});

describe('payroll schedules', () => {
  test('a weekly schedule is saved once, shows its next dates and refuses stale or conflicting edits', async () => {
    await expect(schedules.save(caller(VIEWER), business, weekly, null)).rejects.toThrow('You do not have permission to do this');
    await expect(schedules.save(caller(MAKER), business, { ...weekly, firstPayDate: '2027-01-15' }, null)).rejects.toMatchObject({ code: 'INVALID_SCHEDULE', field: 'TOO_SOON' });
    const saved = await schedules.save(caller(MAKER), business, weekly, null);
    expect(saved).toMatchObject({ frequency: 'weekly', state: 'active', version: 1, timezone: 'Africa/Accra', today: '2027-01-13' });
    expect(saved.upcoming.slice(0, 2)).toEqual([
      { payDate: '2027-01-22', prepareOn: '2027-01-19', approveBy: '2027-01-21', adjusted: false, runId: null, runState: null },
      { payDate: '2027-01-29', prepareOn: '2027-01-26', approveBy: '2027-01-28', adjusted: false, runId: null, runState: null },
    ]);
    expect(saved.upcoming).toHaveLength(6);
    await expect(schedules.save(caller(ADMIN), business, weekly, null)).rejects.toMatchObject({ code: 'SCHEDULE_EXISTS' });
    const moved = await schedules.save(caller(ADMIN), business, { ...weekly, frequency: 'biweekly' }, 1);
    expect(moved.version).toBe(2);
    expect(moved.upcoming.map((u) => u.payDate).slice(0, 3)).toEqual(['2027-01-22', '2027-02-05', '2027-02-19']);
    await expect(schedules.save(caller(MAKER), business, weekly, 1)).rejects.toMatchObject({ code: 'STALE_SCHEDULE' });
    const paused = await schedules.setState(caller(MAKER), business, 'paused', 2);
    expect(paused).toMatchObject({ state: 'paused', version: 3 });
    const back = await schedules.save(caller(MAKER), business, weekly, 3);
    expect(back.state).toBe('paused');
    expect((await schedules.setState(caller(MAKER), business, 'active', 4)).state).toBe('active');
    expect(await schedules.get(caller(VIEWER), business)).toMatchObject({ frequency: 'weekly', version: 5 });
    const audit = await dbs.confidential.query("select action from business_audit where business_id = $1 and action like 'schedule.%' order by id", [business]);
    expect(audit.rows.map((r) => r.action)).toEqual(['schedule.created', 'schedule.updated', 'schedule.paused', 'schedule.updated', 'schedule.resumed']);
  });

  test('a monthly schedule on the 31st says which months move to their last day', async () => {
    const other = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Month End Ltd', [[MAKER, 'payroll_maker']]);
    const id = (await team.provision(caller(ADMIN), other)).id;
    const view = await schedules.save(caller(MAKER), id, { ...weekly, frequency: 'monthly', firstPayDate: '2027-01-31' }, null);
    expect(view.upcoming.slice(0, 4).map((u) => [u.payDate, u.adjusted])).toEqual([['2027-01-31', false], ['2027-02-28', true], ['2027-03-31', false], ['2027-04-30', true]]);
    await expect(schedules.save(caller(MAKER), id, { ...weekly, frequency: 'monthly', firstPayDate: '2027-02-27', monthLast: true }, view.version)).rejects.toMatchObject({ field: 'NOT_LAST_DAY' });
  });
});

describe('paying on a date', () => {
  test('a payroll for a schedule date is marked scheduled, linked to the schedule and only sent on its pay date', async () => {
    await expect(payroll.prepare(caller(MAKER), business, '2027-01-12')).rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'payDate' });
    const prepared = await payroll.prepare(caller(MAKER), business, '2027-01-22');
    expect(prepared).toMatchObject({ payDate: '2027-01-22', scheduled: true, payees: 2, notReady: [employees[KOFI]], alreadyPaid: [] });
    const view = await schedules.get(caller(MAKER), business);
    expect(view!.upcoming[0]).toMatchObject({ payDate: '2027-01-22', runId: prepared.runId, runState: 'pending_approval' });
    await payroll.decide(caller(CHECKER), business, prepared.runId, 'APPROVED', prepared.instructionHash);
    expect(await payroll.execute(prepared.runId)).toBe('skipped');
    expect((await dbs.confidential.query('select state from payroll_runs where id = $1', [prepared.runId])).rows[0].state).toBe('approved');
    clock = Date.UTC(2027, 0, 22, 0, 30) / 1000;
    expect(await payroll.execute(prepared.runId)).toBe('blocked');
    expect((await dbs.confidential.query('select blocked_reason from payroll_runs where id = $1', [prepared.runId])).rows[0].blocked_reason).toBe('prover_unavailable');
    clock = Date.UTC(2027, 0, 13, 9) / 1000;
  });

  test('a one-time payroll pays only the people and amounts chosen, and a second run that date pays only who is left', async () => {
    const first = await payroll.prepare(caller(MAKER), business, '2027-01-20', [{ employeeId: employees[AMA]!, units: '750000000' }]);
    expect(first).toMatchObject({ payees: 1, scheduled: false, alreadyPaid: [] });
    const items = await dbs.confidential.query('select employee_id, units::text from payroll_items where run_id = $1', [first.runId]);
    expect(items.rows).toEqual([{ employee_id: employees[AMA], units: '750000000' }]);
    const second = await payroll.prepare(caller(MAKER), business, '2027-01-20');
    expect(second).toMatchObject({ payees: 1, alreadyPaid: [employees[AMA]] });
    await expect(payroll.prepare(caller(MAKER), business, '2027-01-20')).rejects.toMatchObject({ code: 'ALREADY_PAID' });
    await expect(payroll.prepare(caller(MAKER), business, '2027-01-21', [{ employeeId: employees[KOFI]!, units: '1' }])).rejects.toMatchObject({ code: 'RECIPIENT_NOT_READY' });
    await expect(payroll.prepare(caller(MAKER), business, '2027-01-21', [{ employeeId: employees[AMA]!, units: '0' }])).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(dbs.confidential.query("update payroll_runs set period = '2027-01-23' where id = $1", [first.runId])).rejects.toThrow(/payroll_runs_period_check/);
  });

  test('a pay date outside the schedule is a one-time payroll and a paused schedule marks nothing as scheduled', async () => {
    const view = await schedules.get(caller(MAKER), business);
    await schedules.setState(caller(MAKER), business, 'paused', view!.version);
    const p = await payroll.prepare(caller(MAKER), business, '2027-01-29');
    expect(p.scheduled).toBe(false);
  });
});
