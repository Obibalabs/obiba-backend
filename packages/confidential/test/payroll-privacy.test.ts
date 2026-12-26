import { randomUUID } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { buildSchema, parse, validate } from 'graphql';
import { authBy as authWith } from './auth';
import { MemorySink } from '../src/alerts';
import { TYPE_DEFS } from '../src/business/api';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { instructionHash, NO_PROVER, Payroll, routeFor, type BatchInput, type BatchProver } from '../src/business/payroll';
import { TEAM_DEFAULTS, Team } from '../src/business/team';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, Relayer } from '../src/relayer';
import { RpcPool } from '../src/rpc';
import type { InvocationRequest } from '../src/soroban';
import { FakeChain, FakeFactory, FakeRpc } from './fakes';
import { startTwoDatabases, type TwoDatabases } from './live-db';
import { canonicalBusiness } from './canonical';

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 11));
const TREASURY = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 13)).publicKey();
const AMA_ACCT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 15)).publicKey();
const ESI_ACCT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 16)).publicKey();
const [ADMIN, MAKER, CHECKER, AMA, ESI, KOFI] = ['uid-v-admin', 'uid-v-maker', 'uid-v-checker', 'uid-v-ama', 'uid-v-esi', 'uid-v-kofi'];

let dbs: TwoDatabases;
let clock = 1_810_000_000;
const now = () => clock;
const caller = (uid: string, email: string | null = null): VerifiedCaller => ({ uid, email, emailVerified: true, authTime: clock });

class FakeProver implements BatchProver {
  calls: BatchInput[] = [];
  failOn = new Set<number>();
  async prove(input: BatchInput): Promise<InvocationRequest> {
    this.calls.push(input);
    if (this.failOn.delete(input.batch)) throw new Error('prover crashed');
    return { contract: TOKEN, fn: 'confidential_transfer_batch', args: [`proof-${input.runId}-${input.batch}`], auth: [authWith(TREASURY, TOKEN, 'confidential_transfer_batch')] };
  }
}

let team: Team;
let relayer: Relayer;
let alerts: MemorySink;
let business: string;
let employees: Record<string, string>;
let month = 0;
const nextPeriod = () => `2025-${String(++month).padStart(2, '0')}`;

function payroll(prover: BatchProver, batchSize = 8) {
  return new Payroll(team, relayer, prover, alerts, { now, token: TOKEN, batchSize, maxUnits: 100_000_000_000n });
}

async function freshRun(p: Payroll) {
  const prepared = await p.prepare(caller(MAKER), business, nextPeriod());
  await p.decide(caller(CHECKER), business, prepared.runId, 'APPROVED', prepared.instructionHash);
  return prepared;
}

const q = async (sql: string, params: unknown[] = []) => (await dbs.confidential.query(sql, params)).rows;

async function relayed(runId: string) {
  return q("select operation_id, request->>'fn' as fn, request->>'contract' as contract from relay_jobs where operation_id like $1 order by operation_id", [`payroll-${runId}-%`]);
}

async function withoutTrigger<T>(table: string, trigger: string, work: () => Promise<T>): Promise<T> {
  await dbs.confidential.query(`alter table ${table} disable trigger ${trigger}`);
  try {
    return await work();
  } finally {
    await dbs.confidential.query(`alter table ${table} enable trigger ${trigger}`);
  }
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  await dbs.liveAdmin.query("alter table identity.users add column if not exists privacy_mode text not null default 'public' check (privacy_mode in ('public', 'confidential'))");
  let n = 0;
  for (const [uid, name, handle, mode] of [[ADMIN, 'Abena Admin', 'vabena', 'confidential'], [MAKER, 'Kwame Maker', 'vkwame', 'public'], [CHECKER, 'Kojo Checker', 'vkojo', 'public'], [AMA, 'Ama Mensah', 'vama', 'confidential'], [ESI, 'Esi Owusu', 'vesi', 'public'], [KOFI, 'Kofi Boateng', 'vkofi', 'confidential']]) {
    await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164, privacy_mode) values ($1, $2, $3, $4, $5, $6)', [uid, name, handle, `${handle}@example.com`, `+23327${String(++n).padStart(7, '0')}`, mode]);
  }
  const live = new PgLiveDirectory(dbs.bridge);
  alerts = new MemorySink();
  team = new Team(dbs.confidential, live, { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.obibajk.com' });
  relayer = new Relayer(dbs.confidential, new RpcPool([new FakeRpc('a', new FakeChain())]), new FakeFactory(), alerts, {
    ...DEFAULT_OPTIONS, owner: 'w', source: TREASURY, feeFloor: 0n, now,
    allow: { [TOKEN]: ['register', 'confidential_transfer_batch'] }, bound: BOUND_FUNCTIONS, quotaPerHour: { user: 3, business: 500 },
  });
  const canonicalId = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Kova Audio', [[MAKER, 'payroll_maker'], [CHECKER, 'payroll_checker']]);
  business = (await team.provision(caller(ADMIN), canonicalId)).id;
  employees = {};
  for (const [uid, name, handle] of [[AMA, 'Ama Mensah', 'vama'], [ESI, 'Esi Owusu', 'vesi'], [KOFI, 'Kofi Boateng', 'vkofi']] as const) {
    const tok = `${handle}${'t'.repeat(43 - handle.length)}`;
    const t = new Team(dbs.confidential, live, { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.obibajk.com', token: () => tok });
    const issued = await t.invite(caller(MAKER), business, { name, email: `${handle}@example.com` });
    await team.accept(caller(uid, `${handle}@example.com`), tok);
    employees[uid] = issued.employeeId;
  }
  await team.bindPayoutAccount(AMA, AMA_ACCT, 'op-bind-vama-0001');
  await team.bindPayoutAccount(ESI, ESI_ACCT, 'op-bind-vesi-0001');
  await payroll(NO_PROVER).setTreasury(caller(ADMIN), business, TREASURY);
  for (const uid of [AMA, ESI, KOFI]) await payroll(NO_PROVER).setCompensation(caller(MAKER), business, employees[uid]!, '1500000000');
}, 300_000);

afterAll(async () => {
  await dbs.stop();
});

describe('sender privacy decides payment privacy', () => {
  test('a business is confidential from creation and can change it later without touching past payrolls', async () => {
    expect((await q('select privacy_mode from businesses where id = $1', [business]))[0].privacy_mode).toBe('confidential');
    const prepared = await payroll(new FakeProver()).prepare(caller(MAKER), business, nextPeriod());
    await dbs.confidential.query("update businesses set privacy_mode = 'public' where id = $1", [business]);
    expect((await q('select privacy_mode from businesses where id = $1', [business]))[0].privacy_mode).toBe('public');
    expect((await q('select privacy from payroll_runs where id = $1', [prepared.runId]))[0].privacy).toBe('confidential');
    expect(await q('select distinct privacy from payroll_items where run_id = $1', [prepared.runId])).toEqual([{ privacy: 'confidential' }]);
    await dbs.confidential.query("update businesses set privacy_mode = 'confidential' where id = $1", [business]);
    await expect(dbs.confidential.query("update businesses set name = 'Kova Audio Ltd' where id = $1", [business])).resolves.toBeDefined();
    await dbs.confidential.query("update businesses set name = 'Kova Audio' where id = $1", [business]);
  });

  test('a confidential business pays a public personal account and a confidential one through the confidential route only', async () => {
    const live = await dbs.liveAdmin.query('select uid, privacy_mode from identity.users where uid = any($1) order by uid', [[AMA, ESI]]);
    expect(live.rows).toEqual([{ uid: AMA, privacy_mode: 'confidential' }, { uid: ESI, privacy_mode: 'public' }]);
    const prover = new FakeProver();
    const p = payroll(prover);
    const run = await freshRun(p);
    expect(run.privacy).toBe('confidential');
    expect(run.notReady).toEqual([employees[KOFI]]);
    const items = await q('select employee_id, privacy, route, recipient_kind, asset, verified_at is not null as verified from payroll_items where run_id = $1 order by employee_id', [run.runId]);
    expect(items).toHaveLength(2);
    for (const i of items) expect(i).toMatchObject({ privacy: 'confidential', route: 'stellar_confidential', recipient_kind: 'obiba_account', asset: 'USDC', verified: true });
    expect(new Set(items.map((i) => i.employee_id))).toEqual(new Set([employees[AMA], employees[ESI]]));
    await expect(p.execute(run.runId)).resolves.toBe('executing');
    expect([...prover.calls[0]!.recipients].sort()).toEqual([AMA_ACCT, ESI_ACCT].sort());
    expect(await relayed(run.runId)).toEqual([{ operation_id: `payroll-${run.runId}-0`, fn: 'confidential_transfer_batch', contract: TOKEN }]);
    const audit = await q('select action from business_audit where subject = $1 order by id', [run.runId]);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['payroll.prepared', 'payroll.route.stellar_confidential']));
  });

  test('a recipient who has not set up a confidential account is left out, never paid publicly', async () => {
    const p = payroll(new FakeProver());
    const run = await freshRun(p);
    expect(run.notReady).toEqual([employees[KOFI]]);
    expect(await q('select 1 from payroll_items where run_id = $1 and employee_id = $2', [run.runId, employees[KOFI]])).toEqual([]);
    await expect(dbs.liveAdmin.query("update identity.users set privacy_mode = 'public' where uid = $1", [AMA])).rejects.toThrow('privacy mode is permanent');
    await expect(p.execute(run.runId)).resolves.toBe('executing');
    expect((await q('select distinct privacy from payroll_items where run_id = $1', [run.runId])).map((r) => r.privacy)).toEqual(['confidential']);
  });

  test('a public sender cannot prepare payroll because no public payroll route exists', async () => {
    const id = randomUUID();
    const open = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Open Books', [[MAKER, 'payroll_maker']]);
    await dbs.confidential.query("insert into businesses (id, canonical_id, name, privacy_mode, treasury_account, created_by, created_at) values ($1, $2, 'Open Books', 'public', null, $3, to_timestamp($4))", [id, open, ADMIN, clock]);
    expect((await team.provision(caller(MAKER), open)).id).toBe(id);
    await expect(payroll(new FakeProver()).prepare(caller(MAKER), id, nextPeriod())).rejects.toThrow('Public payroll is not available yet');
    expect(await q('select 1 from payroll_runs where business_id = $1', [id])).toEqual([]);
    expect(routeFor('public')).toBeNull();
    expect(routeFor('confidential')).toBe('stellar_confidential');
    expect(routeFor('shielded')).toBeNull();
  });
});

describe('the database holds the decision', () => {
  test('run privacy, item privacy and route cannot be edited, and a public item cannot exist', async () => {
    const p = payroll(new FakeProver());
    const prepared = await p.prepare(caller(MAKER), business, nextPeriod());
    await expect(dbs.confidential.query("update payroll_runs set privacy = 'public' where id = $1", [prepared.runId])).rejects.toThrow('payment privacy is permanent');
    for (const set of ["privacy = 'public'", "route = 'near_public'", "recipient_kind = 'external_wallet'", "asset = 'USDT'", 'verified_at = now()']) {
      await expect(dbs.confidential.query(`update payroll_items set ${set} where run_id = $1`, [prepared.runId])).rejects.toThrow('payment privacy is permanent');
    }
    await withoutTrigger('payroll_items', 'payroll_items_route_permanent', async () => {
      await expect(dbs.confidential.query("update payroll_items set route = 'near_public' where run_id = $1", [prepared.runId])).rejects.toThrow('payroll_items_supported_route');
    });
    await expect(dbs.confidential.query(
      "insert into payroll_items (run_id, employee_id, uid, account, units, state, privacy, route, recipient_kind, asset, verified_at) values ($1, $2, $3, $4, 1, 'pending', 'public', 'near_public', 'obiba_account', 'USDC', now())",
      [prepared.runId, employees[KOFI], KOFI, 'kofi.near'],
    )).rejects.toThrow('payroll_items_run_privacy');
    const publicRun = randomUUID();
    await dbs.confidential.query("insert into payroll_runs (id, business_id, period, state, instruction_hash, payees, prepared_by, prepared_at, privacy) values ($1, $2, '2030-01', 'pending_approval', $3, 1, $4, now(), 'public')", [publicRun, business, 'a'.repeat(64), MAKER]);
    await expect(dbs.confidential.query(
      "insert into payroll_items (run_id, employee_id, uid, account, units, state, privacy, route, recipient_kind, asset, verified_at) values ($1, $2, $3, $4, 1, 'pending', 'confidential', 'stellar_confidential', 'obiba_account', 'USDC', now())",
      [publicRun, employees[KOFI], KOFI, AMA_ACCT],
    )).rejects.toThrow('payroll_items_run_privacy');
    await expect(dbs.confidential.query(
      "insert into payroll_items (run_id, employee_id, uid, account, units, state, privacy, route, recipient_kind, asset, verified_at) values ($1, $2, $3, $4, 1, 'pending', 'public', 'near_public', 'obiba_account', 'USDC', now())",
      [publicRun, employees[KOFI], KOFI, 'kofi.near'],
    )).rejects.toThrow('payroll_items_supported_route');
    await p.decide(caller(CHECKER), business, prepared.runId, 'REJECTED', prepared.instructionHash);
  });

  test('a privacy change after preparing is caught at approval and at execution', async () => {
    const p = payroll(new FakeProver());
    const prepared = await p.prepare(caller(MAKER), business, nextPeriod());
    await dbs.confidential.query("update businesses set privacy_mode = 'public' where id = $1", [business]);
    try {
      await expect(p.decide(caller(CHECKER), business, prepared.runId, 'APPROVED', prepared.instructionHash)).rejects.toThrow('Something went wrong (error code 4202)');
    } finally {
      await dbs.confidential.query("update businesses set privacy_mode = 'confidential' where id = $1", [business]);
    }
    expect(alerts.fired.filter((a) => a.rule === 'payroll_privacy_mismatch').map((a) => a.metrics.stage)).toContain('approve');
    await p.decide(caller(CHECKER), business, prepared.runId, 'APPROVED', prepared.instructionHash);

    await dbs.confidential.query("update businesses set privacy_mode = 'public' where id = $1", [business]);
    try {
      await expect(p.execute(prepared.runId)).resolves.toBe('blocked');
    } finally {
      await dbs.confidential.query("update businesses set privacy_mode = 'confidential' where id = $1", [business]);
    }
    expect((await q('select state, blocked_reason from payroll_runs where id = $1', [prepared.runId]))[0]).toEqual({ state: 'blocked', blocked_reason: 'privacy_mismatch' });
    expect(await relayed(prepared.runId)).toEqual([]);
    expect(await q('select 1 from payroll_entitlements where run_id = $1', [prepared.runId])).toEqual([]);
  });

  test('an approved run whose stored route was rewritten is refused before anything is relayed', async () => {
    const prover = new FakeProver();
    const p = payroll(prover);
    const run = await freshRun(p);
    await withoutTrigger('payroll_items', 'payroll_items_route_permanent', async () => {
      await dbs.confidential.query('alter table payroll_items drop constraint payroll_items_supported_route');
      try {
        await dbs.confidential.query("update payroll_items set route = 'near_public' where run_id = $1", [run.runId]);
        await expect(p.execute(run.runId)).resolves.toBe('blocked');
      } finally {
        await dbs.confidential.query("update payroll_items set route = 'stellar_confidential' where run_id = $1", [run.runId]);
        await dbs.confidential.query("alter table payroll_items add constraint payroll_items_supported_route check ((privacy, route, recipient_kind, asset) in (('confidential', 'stellar_confidential', 'obiba_account', 'USDC')))");
      }
    });
    expect((await q('select blocked_reason from payroll_runs where id = $1', [run.runId]))[0].blocked_reason).toBe('instruction_mismatch');
    expect(prover.calls).toEqual([]);
    expect(await relayed(run.runId)).toEqual([]);
  });

  test('a public run that reaches execution is blocked: there is no public route to fall back to', async () => {
    const id = randomUUID();
    await dbs.confidential.query("insert into businesses (id, name, privacy_mode, treasury_account, created_by, created_at) values ($1, 'Open Ledger', 'public', $2, $3, to_timestamp($4))", [id, Keypair.random().publicKey(), ADMIN, clock]);
    const treasury = (await q('select treasury_account from businesses where id = $1', [id]))[0].treasury_account;
    const runId = randomUUID();
    const hash = instructionHash({ businessId: id, period: '2030-02', token: TOKEN, treasury, privacy: 'public' }, []);
    await dbs.confidential.query("insert into payroll_runs (id, business_id, period, state, instruction_hash, payees, prepared_by, prepared_at, decided_by, decided_at, privacy) values ($1, $2, '2030-02', 'approved', $3, 1, $4, now(), $5, now(), 'public')", [runId, id, hash, MAKER, CHECKER]);
    const prover = new FakeProver();
    await expect(payroll(prover).execute(runId)).resolves.toBe('blocked');
    expect((await q('select blocked_reason from payroll_runs where id = $1', [runId]))[0].blocked_reason).toBe('route_unavailable');
    expect(prover.calls).toEqual([]);
    expect(await relayed(runId)).toEqual([]);
  });
});

describe('retries, failures and workers keep the payment confidential', () => {
  test('a retry after a prover crash keeps the same confidential route for every batch', async () => {
    const prover = new FakeProver();
    prover.failOn.add(1);
    const p = payroll(prover, 1);
    const run = await freshRun(p);
    await expect(p.execute(run.runId)).resolves.toBe('executing');
    expect((await q('select state from payroll_runs where id = $1', [run.runId]))[0].state).toBe('approved');
    expect(alerts.fired.map((a) => a.rule)).toContain('payroll_partially_submitted');
    await expect(p.execute(run.runId)).resolves.toBe('executing');
    expect((await q('select state from payroll_runs where id = $1', [run.runId]))[0].state).toBe('executing');
    const jobs = await relayed(run.runId);
    expect(jobs).toHaveLength(2);
    for (const j of jobs) expect(j).toMatchObject({ fn: 'confidential_transfer_batch', contract: TOKEN });
    expect((await q('select distinct privacy, route from payroll_items where run_id = $1', [run.runId]))).toEqual([{ privacy: 'confidential', route: 'stellar_confidential' }]);
  });

  test('a failed confidential batch ends as failed and frees the entitlement; nothing else is sent', async () => {
    const p = payroll(new FakeProver());
    const run = await freshRun(p);
    await p.execute(run.runId);
    await dbs.confidential.query("update relay_jobs set state = 'failed' where operation_id = $1", [`payroll-${run.runId}-0`]);
    await p.reconcile();
    await p.reconcile();
    expect((await q('select state from payroll_runs where id = $1', [run.runId]))[0].state).toBe('failed');
    expect((await q('select distinct state, privacy from payroll_items where run_id = $1', [run.runId]))).toEqual([{ state: 'failed', privacy: 'confidential' }]);
    expect(await relayed(run.runId)).toEqual([{ operation_id: `payroll-${run.runId}-0`, fn: 'confidential_transfer_batch', contract: TOKEN }]);
    expect(await q('select 1 from payroll_entitlements where run_id = $1', [run.runId])).toEqual([]);
  });

  test('settlement is refused for an operation that is not a confidential batch on the token', async () => {
    const p = payroll(new FakeProver());
    const run = await freshRun(p);
    await p.execute(run.runId);
    const op = `payroll-${run.runId}-0`;
    await dbs.confidential.query("update relay_jobs set state = 'confirmed', tx_hash = $2, request = jsonb_set(request, '{fn}', '\"transfer\"') where operation_id = $1", [op, 'e'.repeat(64)]);
    await dbs.confidential.query("insert into chain_events (id, stream, ledger, contract, topics, value, tx_hash, closed_at, source) values ($1, 'token', 10, $2, '[]', '', $3, $4, 'primary')", [`ev-${op}`, TOKEN, 'e'.repeat(64), clock]);
    expect(await p.reconcile()).toBe(0);
    expect((await q('select distinct state from payroll_items where run_id = $1', [run.runId]))).toEqual([{ state: 'submitted' }]);
    expect(alerts.fired.filter((a) => a.rule === 'payroll_privacy_mismatch').map((a) => a.metrics.stage)).toContain('settle');
  });

  test('two workers executing the same approved run at once relay each confidential batch once', async () => {
    const prover = new FakeProver();
    const run = await freshRun(payroll(prover));
    const results = await Promise.all([payroll(prover).execute(run.runId), payroll(prover).execute(run.runId)]);
    expect(results).toContain('executing');
    const jobs = await relayed(run.runId);
    expect(jobs).toEqual([{ operation_id: `payroll-${run.runId}-0`, fn: 'confidential_transfer_batch', contract: TOKEN }]);
    expect((await q('select state from payroll_runs where id = $1', [run.runId]))[0].state).toBe('executing');
  });

  test('settled history keeps the route it was paid with', async () => {
    const p = payroll(new FakeProver());
    const run = await freshRun(p);
    await p.execute(run.runId);
    const op = `payroll-${run.runId}-0`;
    await dbs.confidential.query("update relay_jobs set state = 'confirmed', tx_hash = $2 where operation_id = $1", [op, 'f'.repeat(64)]);
    await dbs.confidential.query("insert into chain_events (id, stream, ledger, contract, topics, value, tx_hash, closed_at, source) values ($1, 'token', 11, $2, '[]', '', $3, $4, 'primary')", [`ev-${op}`, TOKEN, 'f'.repeat(64), clock]);
    expect(await p.reconcile()).toBe(2);
    expect((await q('select state, privacy from payroll_runs where id = $1', [run.runId]))[0]).toEqual({ state: 'settled', privacy: 'confidential' });
    await expect(dbs.confidential.query("update payroll_items set privacy = 'public' where run_id = $1", [run.runId])).rejects.toThrow('payment privacy is permanent');
    const audit = await q("select action, subject from business_audit where subject = $1 and action like 'payroll.%' order by id", [run.runId]);
    expect(audit.map((a) => a.action)).toEqual(['payroll.prepared', 'payroll.route.stellar_confidential', 'payroll.approved', 'payroll.submitted', 'payroll.batch_settled', 'payroll.settled']);
  });
});

describe('no caller can choose payment privacy', () => {
  test('the API schema has no privacy input on any business mutation and rejects one if sent', () => {
    const schema = buildSchema(TYPE_DEFS);
    const mutations = schema.getMutationType()!.getFields();
    for (const field of Object.values(mutations)) {
      for (const arg of field.args) expect(arg.name).not.toMatch(/privacy|route|confidential|public/i);
    }
    for (const doc of [
      'mutation { preparePayroll(businessId: "b", period: "2026-01", privacy: "public") { runId } }',
      'mutation { decidePayroll(businessId: "b", runId: "r", decision: APPROVED, instructionHash: "h", privacy: "public") }',
      'mutation { provisionBusiness(businessId: "b", privacy: "public") }',
      'mutation { setCompensation(businessId: "b", employeeId: "e", units: "1", route: "near_public") }',
    ]) {
      expect(validate(schema, parse(doc)).map((e) => e.message).join(' ')).toMatch(/Unknown argument/);
    }
  });
});
