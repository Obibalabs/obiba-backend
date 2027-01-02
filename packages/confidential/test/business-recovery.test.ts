import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { MemorySink } from '../src/alerts';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { NO_PROVER, Payroll, type RelaySubmitter } from '../src/business/payroll';
import { Recipients } from '../src/business/recipients';
import { PayrollSchedules, ScheduledPayrolls, type ScheduleInput } from '../src/business/schedules';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { BusinessTreasuryService } from '../src/business/treasury';
import { canonicalBusiness, setRole } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 61));
const WALLET = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 62)).publicKey();
const [OWNER, CHECKER, SECOND, HELPER] = ['uid-br-owner', 'uid-br-checker', 'uid-br-second', 'uid-br-helper'];
const DAY = 86_400;
const start = Math.floor(Date.now() / 1000);
let clock = start;
const now = () => clock;
const caller = (uid: string): VerifiedCaller => ({ uid, email: null, emailVerified: true, authTime: clock });
const NO_RELAY: RelaySubmitter = { async submit() { throw new Error('unused'); }, async job() { return undefined; } };

let dbs: TwoDatabases;
let team: Team;
let treasury: BusinessTreasuryService;
let payroll: Payroll;
let schedules: PayrollSchedules;
let runner: ScheduledPayrolls;
let canonical: string;
let business: string;
let wally: string;

const live = async (sql: string, p: unknown[] = []) => (await dbs.liveAdmin.query(sql, p)).rows;
const conf = async (sql: string, p: unknown[] = []) => (await dbs.confidential.query(sql, p)).rows;
const runState = async (id: string) => (await conf('SELECT state, blocked_reason FROM payroll_runs WHERE id = $1', [id]))[0];
const money = async () => (await conf('SELECT available_units::text AS a, reserved_units::text AS r FROM business_treasury_accounts WHERE business_id = $1', [business]))[0];
const day = (at: number) => new Date(at * 1000).toISOString().slice(0, 10);
let month = 0;
const period = () => `2033-${String(++month).padStart(2, '0')}`;

async function recovery(uid: string, status: string, at = clock): Promise<string> {
  await live("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active') on conflict (uid) do nothing", [`u-${Buffer.from(uid).toString('hex').slice(-10)}.obibajk.near`, uid]);
  const id = (await live(
    "insert into ops.recoveries(uid, account_id, new_public_key, status, method, created_at, updated_at) select $1, account_id, $2, $3, 'TOTP', to_timestamp($4), to_timestamp($4) from chain.accounts where uid = $1 returning id",
    [uid, `ed25519:${'2'.repeat(43)}`, status, at],
  ))[0].id;
  return id;
}
const move = (id: string, status: string, at = clock) => live('update ops.recoveries set status = $2, updated_at = to_timestamp($3) where id = $1', [id, status, at]);
const clearRecoveries = () => live('delete from ops.recoveries');
const prepare = (config?: Parameters<Payroll['prepare']>[7]) =>
  payroll.prepare(caller(OWNER), business, period(), [{ employeeId: wally, units: '10000000', expectedAccount: WALLET }], true, undefined, 'public', config);
const approve = (uid: string, run: { runId: string; instructionHash: string }) => payroll.decide(caller(uid), business, run.runId, 'APPROVED', run.instructionHash, true);

beforeAll(async () => {
  dbs = await startTwoDatabases();
  let n = 0;
  for (const uid of [OWNER, CHECKER, SECOND, HELPER]) {
    await live("insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, 'A', $2, $3, $4)", [uid, uid.replace(/^uid-br-/, 'br'), `${uid}@example.com`, `+23320${String(++n).padStart(7, '0')}`]);
  }
  team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  treasury = new BusinessTreasuryService(team, 50_000_000_000n);
  payroll = new Payroll(team, NO_RELAY, NO_PROVER, new MemorySink(), { now, token: TOKEN, batchSize: 8, maxUnits: 100_000_000_000n, funding: 'treasury' });
  schedules = new PayrollSchedules(team, now, { token: TOKEN, policy: payroll });
  runner = new ScheduledPayrolls(dbs.confidential, payroll, now);
  canonical = await canonicalBusiness(dbs.liveAdmin, OWNER, 'Kova Audio', [[CHECKER, 'admin'], [SECOND, 'payroll_checker']]);
  await live("update ops.business_members set added_at = now() - interval '60 days'");
  business = (await team.provision(caller(OWNER), canonical)).id;
  wally = (await new Recipients(team).save(caller(OWNER), canonical, [{ name: 'Wally', wallet: WALLET, network: 'stellar-testnet', asset: 'USDC' }], true))[0]!;
  await treasury.fund(caller(OWNER), canonical, { units: '1', clientId: 'x', sourceAccountId: 'x' }).catch(() => undefined);
  await conf("INSERT INTO business_treasury_accounts (business_id, available_units, reserved_units, updated_at) VALUES ($1, 100000000, 0, now()) ON CONFLICT (business_id) DO UPDATE SET available_units = 100000000", [business]);
}, 300_000);
afterAll(() => dbs?.stop());
beforeEach(async () => { clock += 60; await clearRecoveries(); });

test('someone in the middle of recovery can look but cannot approve, send or manage', async () => {
  const run = await prepare();
  const id = await recovery(CHECKER, 'PENDING_TIMELOCK');
  const access = await new PgLiveDirectory(dbs.bridge).access(canonical, CHECKER);
  expect(access!.role).toBe('admin');
  expect(access!.actions.every((a) => a.endsWith('.view'))).toBe(true);
  expect(access!.actions).toContain('payroll.view');
  await expect(approve(CHECKER, run)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const out = { kind: 'business_to_external' as const, units: '1000000', clientId: 'held-1', network: 'stellar-testnet', destinationAddress: WALLET };
  await expect(treasury.createTransfer(caller(CHECKER), canonical, out)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(treasury.decideTransfer(caller(CHECKER), canonical, '00000000-0000-4000-8000-000000000000', 'APPROVED', 'x')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await move(id, 'COMPLETED');
  clock += 1;
  await approve(CHECKER, run);
  expect(await payroll.execute(run.runId)).toBe('executing');
});

test('a payroll approved on a stolen device waits during recovery, is never paid after it, and the money is freed', async () => {
  const before = await money();
  const run = await prepare();
  await approve(CHECKER, run);
  clock += 60;
  const id = await recovery(CHECKER, 'PENDING_TIMELOCK');
  expect(await payroll.execute(run.runId)).toBe('skipped');
  expect((await runState(run.runId)).state).toBe('approved');
  await move(id, 'COMPLETED');
  expect(await payroll.execute(run.runId)).toBe('blocked');
  expect(await runState(run.runId)).toEqual({ state: 'blocked', blocked_reason: 'approval_invalid' });
  expect(await money()).toEqual(before);
});

test('a recovery that was cancelled leaves the approval in place', async () => {
  const run = await prepare();
  await approve(CHECKER, run);
  const id = await recovery(CHECKER, 'PENDING_TIMELOCK');
  expect(await payroll.execute(run.runId)).toBe('skipped');
  await move(id, 'CANCELLED');
  expect(await payroll.execute(run.runId)).toBe('executing');
});

test('one of two approvals made before a recovery has to be given again', async () => {
  const run = await prepare({ requiredApprovals: 2, approverUids: [CHECKER, SECOND] } as never);
  await approve(CHECKER, run);
  clock += 60;
  await recovery(CHECKER, 'COMPLETED');
  clock += 60;
  await approve(SECOND, run);
  expect((await runState(run.runId)).state).toBe('pending_approval');
  await approve(CHECKER, run);
  expect((await runState(run.runId)).state).toBe('approved');
  expect(await payroll.execute(run.runId)).toBe('executing');
});

test('a recurring payroll stops after its approver recovers and starts again once approved with the new passkey', async () => {
  const pay = day(clock + 4 * DAY);
  const rule: ScheduleInput = { frequency: 'weekly', firstPayDate: pay, monthLast: false, prepareDays: 3, approveDays: 1, endsOn: null, maxPayments: null, privacy: 'public', publicConfirmed: true, lines: [{ employeeId: wally, units: '10000000', expectedAccount: WALLET }] } as ScheduleInput;
  const before = await money();
  const saved = await schedules.save(caller(OWNER), business, rule, null);
  await schedules.approve(caller(CHECKER), business, saved.version, saved.scheduleHash!, true);
  clock += DAY + 60;
  expect(await runner.run()).toBe(1);
  const first = (await conf("SELECT run_id FROM payroll_schedule_runs WHERE business_id = $1 AND outcome = 'approved'", [business]))[0].run_id;
  clock += 60;
  const id = await recovery(CHECKER, 'SUBMITTED');
  expect(await runner.run()).toBe(0);
  expect((await schedules.get(caller(OWNER), business))!.approved).toBe(true);
  await move(id, 'COMPLETED');
  clock += 3 * DAY;
  expect(await payroll.execute(first)).toBe('skipped');
  expect(await runner.run()).toBe(0);
  expect((await runState(first)).state).toBe('cancelled');
  expect(await money()).toEqual(before);
  const lapsed = (await schedules.get(caller(OWNER), business))!;
  expect(lapsed).toMatchObject({ approved: false, approvedBy: null });
  expect(await runner.run()).toBe(0);
  await schedules.approve(caller(CHECKER), business, lapsed.version, lapsed.scheduleHash!, true);
  expect(await runner.run()).toBe(1);
  const again = (await conf("SELECT run_id FROM payroll_schedule_runs WHERE business_id = $1 AND outcome = 'approved'", [business]))[0].run_id;
  expect(again).not.toBe(first);
  expect(await payroll.execute(again)).toBe('executing');
  clock = start + 3600;
});

test('a helper added from the stolen device gets no power until the owner confirms them', async () => {
  const directory = new PgLiveDirectory(dbs.bridge);
  await setRole(dbs.liveAdmin, canonical, HELPER, 'admin');
  await live('update ops.business_members set added_by = $2 where uid = $1', [HELPER, OWNER]);
  expect((await directory.access(canonical, HELPER))!.actions).toContain('treasury.manage');
  await recovery(OWNER, 'COMPLETED', Math.floor(Date.now() / 1000) + 5);
  expect((await directory.access(canonical, HELPER))!.actions).not.toContain('treasury.manage');
  expect((await directory.access(canonical, CHECKER))!.actions).toContain('treasury.manage');
  await live("update ops.recoveries set updated_at = now() - interval '1 minute'");
  const c = await dbs.liveAdmin.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('obiba.uid', $1, true)", [OWNER]);
    await c.query('select * from ops.set_business_member($1, $2, $3)', [canonical, 'brhelper', 'admin']);
    await c.query('commit');
  } finally {
    c.release();
  }
  expect((await directory.access(canonical, HELPER))!.actions).toContain('treasury.manage');
});
