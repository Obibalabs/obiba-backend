import { randomUUID } from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import { MemorySink } from '../src/alerts';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { NO_PROVER, Payroll, type RelaySubmitter } from '../src/business/payroll';
import { Recipients } from '../src/business/recipients';
import { addDays } from '../src/business/schedule';
import { PayrollSchedules, ScheduledPayrolls, type ScheduleInput, type SchedulePreparer } from '../src/business/schedules';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { BusinessTreasuryService } from '../src/business/treasury';
import { canonicalBusiness } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 21));
const uid = (name: string) => `uid-${name}-pf`;
let clock = 0;
const now = () => clock;
const at = (day: string, hour = 9) => { clock = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00Z`) / 1000; };
const caller = (name: string): VerifiedCaller => ({ uid: uid(name), email: null, emailVerified: true, authTime: clock });
const NO_RELAY: RelaySubmitter = { async submit() { throw new Error('no relay'); }, async job() { return undefined; } };

let dbs: TwoDatabases;
let team: Team;
let payroll: Payroll;
let schedules: PayrollSchedules;
let alerts: MemorySink;
let runner: ScheduledPayrolls;
let seq = 0;
let sourceAccount: string;
const conf = async (sql: string, params: unknown[] = []) => (await dbs.confidential.query(sql, params)).rows;
const live = async (sql: string, params: unknown[] = []) => (await dbs.liveAdmin.query(sql, params)).rows;
const base: ScheduleInput = { frequency: 'weekly', firstPayDate: '2041-01-01', monthLast: false, prepareDays: 0, approveDays: 0, endsOn: null, maxPayments: null, privacy: 'public' };

interface Shop { id: string; ama: string }

async function shop(): Promise<Shop> {
  const canonical = await canonicalBusiness(dbs.liveAdmin, uid('owner'), `Shop ${++seq}`, [[uid('checker'), 'payroll_checker']]);
  const id = (await team.provision(caller('owner'), canonical)).id;
  const [ama] = await new Recipients(team).save(caller('owner'), canonical, [{ name: 'Ama', tag: 'ama_pf' }], true);
  await new BusinessTreasuryService(team, 50_000_000_000n).fund(caller('owner'), canonical, { units: '1000000000', clientId: `fund-${randomUUID().slice(0, 8)}`, sourceAccountId: sourceAccount });
  return { id, ama: ama! };
}

async function start(s: Shop, input: Partial<ScheduleInput>) {
  const saved = await schedules.save(caller('owner'), s.id, { ...base, ...input, lines: [{ employeeId: s.ama, units: '10000000' }] }, null);
  return schedules.approve(caller('checker'), s.id, saved.version, saved.scheduleHash!);
}

async function tick(times = 1) {
  for (let i = 0; i < times; i += 1) {
    await runner.run();
    await payroll.executeDue();
    await payroll.reconcile();
  }
}

const paid = async (s: Shop) => (await conf("SELECT to_char(r.pay_date, 'YYYY-MM-DD') AS d FROM payroll_items i JOIN payroll_runs r ON r.id = i.run_id WHERE r.business_id = $1 AND i.state = 'settled' ORDER BY r.pay_date", [s.id])).map((r) => r.d);
const outcome = async (s: Shop, day: string) => (await conf('SELECT outcome FROM payroll_schedule_runs WHERE business_id = $1 AND pay_date = $2', [s.id, day]))[0]?.outcome;
const spent = async (s: Shop) => 1_000_000_000 - Number((await conf('SELECT available_units + reserved_units AS u FROM business_treasury_accounts WHERE business_id = $1', [s.id]))[0].u);

async function everyDay(from: string, to: string) {
  for (let day = from; day <= to; day = addDays(day, 1)) {
    at(day);
    await tick(2);
  }
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  let n = 0;
  for (const name of ['owner', 'checker', 'ama']) {
    await live("INSERT INTO identity.users (uid, display_name, handle, email, phone_e164, privacy_mode) VALUES ($1, $2, $2, $3, $4, 'public')", [uid(name), `${name}_pf`, `${name}_pf@example.com`, `+23325${String(++n).padStart(7, '0')}`]);
  }
  const ref = `pa:${randomUUID()}`;
  const [source] = await live(
    `INSERT INTO identity.personal_accounts (uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
     VALUES ($1, 'PUBLIC', 1, 'Main', 'ACTIVE', 'stellar', 'Stellar', 'USDC', 6, $2) RETURNING id`,
    [uid('owner'), ref],
  );
  await live(
    `SELECT ledger.post_journal_internal('REAL', $1, 'TEST_DEPOSIT', jsonb_build_array(
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', $2, 'USDC'), 'amount', '100000000000', 'currency', 'USDC'),
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', '-100000000000', 'currency', 'USDC')
     ), '{}'::jsonb)`,
    [`seed:${randomUUID()}`, ref],
  );
  sourceAccount = source.id;
  alerts = new MemorySink();
  team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  payroll = new Payroll(team, NO_RELAY, NO_PROVER, alerts, { now, token: TOKEN, batchSize: 8, maxUnits: 100_000_000_000n, funding: 'treasury' });
  schedules = new PayrollSchedules(team, now, { token: TOKEN, policy: payroll });
}, 300_000);
afterAll(async () => { await dbs?.stop(); });
beforeEach(async () => {
  runner = new ScheduledPayrolls(dbs.confidential, payroll, now, alerts);
  alerts.fired.length = 0;
  if (seq) await conf("UPDATE payroll_schedules SET state = 'paused'");
  at('2040-12-20');
});

const CASES: Array<[string, Partial<ScheduleInput>, string, string[]]> = [
  ['daily', { frequency: 'daily', firstPayDate: '2041-02-26' }, '2041-03-02', ['2041-02-26', '2041-02-27', '2041-02-28', '2041-03-01', '2041-03-02']],
  ['daily, prepared 3 days ahead', { frequency: 'daily', firstPayDate: '2041-02-26', prepareDays: 3, approveDays: 1 }, '2041-03-01', ['2041-02-26', '2041-02-27', '2041-02-28', '2041-03-01']],
  ['weekly', { frequency: 'weekly', firstPayDate: '2040-12-28', prepareDays: 3 }, '2041-01-13', ['2040-12-28', '2041-01-04', '2041-01-11']],
  ['weekly, prepared 14 days ahead', { frequency: 'weekly', firstPayDate: '2041-01-04', prepareDays: 14 }, '2041-01-20', ['2041-01-04', '2041-01-11', '2041-01-18']],
  ['biweekly', { frequency: 'biweekly', firstPayDate: '2040-12-28', prepareDays: 2 }, '2041-01-27', ['2040-12-28', '2041-01-11', '2041-01-25']],
  ['monthly on the 31st', { frequency: 'monthly', firstPayDate: '2041-01-31', prepareDays: 3 }, '2041-04-30', ['2041-01-31', '2041-02-28', '2041-03-31', '2041-04-30']],
  ['monthly on the last day', { frequency: 'monthly', firstPayDate: '2044-01-31', monthLast: true, prepareDays: 1 }, '2044-03-31', ['2044-01-31', '2044-02-29', '2044-03-31']],
  ['quarterly', { frequency: 'quarterly', firstPayDate: '2041-01-31', prepareDays: 3 }, '2041-07-31', ['2041-01-31', '2041-04-30', '2041-07-31']],
  ['yearly on 29 February', { frequency: 'yearly', firstPayDate: '2044-02-29', prepareDays: 3 }, '2046-03-01', ['2044-02-29', '2045-02-28', '2046-02-28']],
  ['every 10 days', { frequency: 'custom', intervalCount: 10, intervalUnit: 'day', firstPayDate: '2041-01-01' }, '2041-01-25', ['2041-01-01', '2041-01-11', '2041-01-21']],
  ['every 3 weeks', { frequency: 'custom', intervalCount: 3, intervalUnit: 'week', firstPayDate: '2041-01-01' }, '2041-02-15', ['2041-01-01', '2041-01-22', '2041-02-12']],
  ['every 2 months', { frequency: 'custom', intervalCount: 2, intervalUnit: 'month', firstPayDate: '2041-01-31' }, '2041-05-31', ['2041-01-31', '2041-03-31', '2041-05-31']],
  ['every 2 years', { frequency: 'custom', intervalCount: 2, intervalUnit: 'year', firstPayDate: '2041-01-05' }, '2043-01-06', ['2041-01-05', '2043-01-05']],
];

test.each(CASES)('%s payroll pays on every payday, once, for the exact amount', async (_name, input, until, expected) => {
  const s = await shop();
  await start(s, input);
  if (Date.parse(until) - Date.parse(input.firstPayDate!) > 100 * 86_400_000) {
    for (const day of expected) await everyDay(addDays(day, -4), addDays(day, 1));
  } else {
    await everyDay(addDays(input.firstPayDate!, -(input.prepareDays ?? 0) - 1), until);
  }
  expect(await paid(s)).toEqual(expected);
  expect(await spent(s)).toBe(expected.length * 1_000_000);
}, 180_000);

test('a schedule stops after its number of payments or its end date', async () => {
  const counted = await shop();
  await start(counted, { frequency: 'daily', firstPayDate: '2041-01-01', maxPayments: 2 });
  const dated = await shop();
  await start(dated, { frequency: 'daily', firstPayDate: '2041-01-01', endsOn: '2041-01-03' });
  await everyDay('2040-12-31', '2041-01-06');
  expect(await paid(counted)).toEqual(['2041-01-01', '2041-01-02']);
  expect(await paid(dated)).toEqual(['2041-01-01', '2041-01-02', '2041-01-03']);
});

test('paydays missed while the service was down are paid when it returns, but not days from a pause or before approval', async () => {
  const s = await shop();
  const approved = await start(s, { frequency: 'daily', firstPayDate: '2041-01-01' });
  await everyDay('2041-01-01', '2041-01-02');
  at('2041-01-05');
  await tick(2);
  expect(await paid(s)).toEqual(['2041-01-01', '2041-01-02', '2041-01-03', '2041-01-04', '2041-01-05']);
  const paused = await schedules.setState(caller('owner'), s.id, 'paused', approved.version);
  await everyDay('2041-01-06', '2041-01-07');
  at('2041-01-08');
  await schedules.setState(caller('owner'), s.id, 'active', paused.version);
  await tick(3);
  expect((await paid(s)).slice(5)).toEqual(['2041-01-08']);

  const late = await shop();
  const saved = await schedules.save(caller('owner'), late.id, { ...base, frequency: 'daily', firstPayDate: '2041-01-08', lines: [{ employeeId: late.ama, units: '10000000' }] }, null);
  at('2041-01-10');
  await schedules.approve(caller('checker'), late.id, saved.version, saved.scheduleHash!);
  await tick(3);
  expect(await paid(late)).toEqual(['2041-01-10']);
});

test('a crash while preparing is picked up again and never pays twice', async () => {
  const s = await shop();
  await start(s, { frequency: 'yearly', firstPayDate: '2041-01-10' });
  at('2041-01-10');
  await conf("INSERT INTO payroll_schedule_runs (business_id, pay_date, outcome, at) VALUES ($1, '2041-01-10', 'preparing', to_timestamp($2))", [s.id, clock]);
  await tick();
  expect(await paid(s)).toEqual([]);
  clock += 301;
  await tick(2);
  expect(await paid(s)).toEqual(['2041-01-10']);

  const after = await shop();
  await start(after, { frequency: 'yearly', firstPayDate: '2041-01-11', prepareDays: 1 });
  await runner.run();
  await conf("UPDATE payroll_schedule_runs SET outcome = 'preparing', run_id = NULL WHERE business_id = $1", [after.id]);
  clock += 301;
  await runner.run();
  expect(await outcome(after, '2041-01-11')).toBe('approved');
  at('2041-01-11');
  await tick(3);
  expect(await paid(after)).toEqual(['2041-01-11']);
  expect(await spent(after)).toBe(1_000_000);
});

test('a temporary failure is retried the same day with one warning, and one broken business never stops the others', async () => {
  const a = await shop();
  const b = await shop();
  for (const s of [a, b]) await start(s, { frequency: 'monthly', firstPayDate: '2041-01-10' });
  at('2041-01-10');
  let down = true;
  const flaky = new Proxy(payroll, {
    get(target, key) {
      if (key === 'prepareScheduled') return async (...args: Parameters<SchedulePreparer['prepareScheduled']>) => {
        if (down && args[2] === a.id) throw new Error('connection lost');
        return target.prepareScheduled(...args);
      };
      if (key === 'notifyScheduledFailure') return async (id: string, day: string) => {
        await target.notifyScheduledFailure(id, day);
        throw new Error('mail queue lost');
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  runner = new ScheduledPayrolls(dbs.confidential, flaky, now, alerts);
  await tick(2);
  expect(await outcome(a, '2041-01-10')).toBe('FAILED');
  expect(await paid(b)).toEqual(['2041-01-10']);
  clock += 601;
  await tick();
  clock += 601;
  down = false;
  await tick(2);
  expect(await paid(a)).toEqual(['2041-01-10']);
  expect(alerts.fired.filter((f) => f.rule === 'scheduled_payroll_error')).toHaveLength(1);
});

test('editing a running schedule keeps its payday, its count and its place in the cycle', async () => {
  const s = await shop();
  const approved = await start(s, { frequency: 'monthly', firstPayDate: '2041-01-31', prepareDays: 3, maxPayments: 4 });
  await everyDay('2041-01-28', '2041-02-01');
  at('2041-02-26');
  await tick();
  const input = { ...base, frequency: 'monthly', firstPayDate: '2041-01-31', prepareDays: 3, maxPayments: 4, lines: [{ employeeId: s.ama, units: '20000000' }] };
  await expect(schedules.save(caller('owner'), s.id, { ...input, firstPayDate: '2041-02-20' }, approved.version)).rejects.toMatchObject({ code: 'INVALID_SCHEDULE' });
  const edited = await schedules.save(caller('owner'), s.id, input, approved.version);
  expect(edited.upcoming.map((u) => u.payDate)).toEqual(['2041-02-28', '2041-03-31', '2041-04-30']);
  await schedules.approve(caller('checker'), s.id, edited.version, edited.scheduleHash!);
  await everyDay('2041-02-26', '2041-03-01');
  for (const day of ['2041-03-31', '2041-04-30', '2041-05-31']) await everyDay(addDays(day, -4), addDays(day, 1));
  expect(await paid(s)).toEqual(['2041-01-31', '2041-02-28', '2041-03-31', '2041-04-30']);
  expect(await spent(s)).toBe(7_000_000);
});

test('an edit between preparing and the very first payday does not lose that payday', async () => {
  const s = await shop();
  const approved = await start(s, { frequency: 'monthly', firstPayDate: '2041-06-15', prepareDays: 5, maxPayments: 2 });
  at('2041-06-12');
  const input = { ...base, frequency: 'monthly', firstPayDate: '2041-06-15', prepareDays: 5, maxPayments: 2, lines: [{ employeeId: s.ama, units: '20000000' }] };
  await expect(schedules.save(caller('owner'), s.id, { ...input, firstPayDate: '2041-06-14' }, approved.version)).rejects.toMatchObject({ code: 'INVALID_SCHEDULE', field: 'TOO_SOON' });
  const edited = await schedules.save(caller('owner'), s.id, input, approved.version);
  await schedules.approve(caller('checker'), s.id, edited.version, edited.scheduleHash!);
  await everyDay('2041-06-12', '2041-06-16');
  await everyDay('2041-07-10', '2041-07-16');
  await everyDay('2041-08-10', '2041-08-16');
  expect(await paid(s)).toEqual(['2041-06-15', '2041-07-15']);
});

test('payrolls due today start even when many are waiting for a later time zone', async () => {
  at('2041-01-10', 2);
  const s = await shop();
  await start(s, { frequency: 'daily', firstPayDate: '2041-01-10' });
  const west: Shop[] = [];
  for (let i = 0; i < 6; i += 1) {
    const w = await shop();
    await conf("UPDATE businesses SET timezone = 'America/Los_Angeles' WHERE id = $1", [w.id]);
    await start(w, { frequency: 'daily', firstPayDate: '2041-01-10', prepareDays: 1 });
    west.push(w);
  }
  await runner.run();
  await conf('UPDATE payroll_runs SET decided_at = to_timestamp($2) WHERE business_id = $1', [s.id, clock + 60]);
  await tick(2);
  expect(await paid(s)).toEqual(['2041-01-10']);
  expect(await paid(west[0]!)).toEqual([]);
  at('2041-01-10', 12);
  await tick(2);
  expect(await paid(west[0]!)).toEqual(['2041-01-10']);
});
