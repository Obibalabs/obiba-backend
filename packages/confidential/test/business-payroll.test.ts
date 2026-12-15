import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { authBy as authWith } from './auth';
import { EmailNotifier } from '../../../apps/worker/src/email/notifier';
import { PREVIEW_BRAND } from '../../../apps/worker/src/email/fixtures';
import { ResendMailer } from '../../../apps/worker/src/mailer';
import { MemorySink } from '../src/alerts';
import { EmailHandoff, HANDOFF_DEFAULTS } from '../src/business/handoff';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { NO_PROVER, Payroll, RelayBindings, type BatchInput, type BatchProver } from '../src/business/payroll';
import { TEAM_DEFAULTS, Team } from '../src/business/team';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, RelayRejected, Relayer } from '../src/relayer';
import { RpcPool } from '../src/rpc';
import type { InvocationRequest } from '../src/soroban';
import { FakeChain, FakeFactory, FakeRpc } from './fakes';
import { startTwoDatabases, type TwoDatabases } from './live-db';
import { canonicalBusiness } from './canonical';

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 1));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 2));
const TREASURY = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();
const STRANGER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey();
const AMA_ACCT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)).publicKey();
const ESI_ACCT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6)).publicKey();
const [ADMIN, MAKER, CHECKER, VIEWER, AMA, ESI, KOFI] = ['uid-p-admin', 'uid-p-maker', 'uid-p-checker', 'uid-p-viewer', 'uid-p-ama', 'uid-p-esi', 'uid-p-kofi'];

let dbs: TwoDatabases;
let clock = 1_800_000_000;
const now = () => clock;
const caller = (uid: string, email: string | null = null): VerifiedCaller => ({ uid, email, emailVerified: true, authTime: clock });

function authBy(account: string, contract = TOKEN, fn = 'confidential_transfer_batch'): string {
  return authWith(account, contract, fn);
}

class FakeProver implements BatchProver {
  calls: BatchInput[] = [];
  signer = TREASURY;
  fn = 'confidential_transfer_batch';
  contract = TOKEN;
  async prove(input: BatchInput): Promise<InvocationRequest> {
    this.calls.push(input);
    return { contract: this.contract, fn: this.fn, args: [`proof-${input.runId}-${input.batch}`], auth: [authBy(this.signer)] };
  }
}

let team: Team;
let relayer: Relayer;
let handoff: EmailHandoff;
let alerts: MemorySink;
let business: string;
let employees: Record<string, string>;

async function outbox(kind: string) {
  await handoff.drain();
  const { rows } = await dbs.liveAdmin.query("select id, payload from infra.outbox where payload->>'kind' = $1 order by id", [kind]);
  return rows.map((r) => ({ ...r.payload, outboxId: r.id }));
}

function payroll(prover: BatchProver, batchSize = 8) {
  return new Payroll(team, relayer, prover, alerts, { now, token: TOKEN, batchSize, maxUnits: 100_000_000_000n });
}

async function confirm(operationId: string, txHash: string, indexed: boolean) {
  await dbs.confidential.query("update relay_jobs set state = 'confirmed', tx_hash = $2 where operation_id = $1", [operationId, txHash]);
  if (indexed) {
    await dbs.confidential.query(
      "insert into chain_events (id, stream, ledger, contract, topics, value, tx_hash, closed_at, source) values ($1, 'token', 10, $2, '[]', '', $3, $4, 'primary')",
      [`ev-${txHash}`, TOKEN, txHash, clock],
    );
  }
}

async function freshRun(p: Payroll, period: string) {
  const prepared = await p.prepare(caller(MAKER), business, period);
  await p.decide(caller(CHECKER), business, prepared.runId, 'APPROVED', prepared.instructionHash);
  return prepared;
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  let n = 0;
  for (const [uid, name, handle] of [[ADMIN, 'Abena Admin', 'pabena'], [MAKER, 'Kwame Maker', 'pkwame'], [CHECKER, 'Kojo Checker', 'pkojo'], [VIEWER, 'Vida Viewer', 'pvida'], [AMA, 'Ama Mensah', 'pama'], [ESI, 'Esi Owusu', 'pesi'], [KOFI, 'Kofi Boateng', 'pkofi']]) {
    await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, $2, $3, $4, $5)', [uid, name, handle, `${handle}@example.com`, `+23325${String(++n).padStart(7, '0')}`]);
  }
  const live = new PgLiveDirectory(dbs.bridge);
  alerts = new MemorySink();
  team = new Team(dbs.confidential, live, { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.obibajk.com' });
  handoff = new EmailHandoff(dbs.confidential, live, alerts, { ...HANDOFF_DEFAULTS, now });
  const chain = new FakeChain();
  relayer = new Relayer(dbs.confidential, new RpcPool([new FakeRpc('a', chain)]), new FakeFactory(), alerts, {
    ...DEFAULT_OPTIONS, owner: 'w', source: TREASURY, feeFloor: 0n, now,
    allow: { [TOKEN]: ['register', 'merge', 'confidential_transfer_batch', 'rekey'] }, bound: BOUND_FUNCTIONS, quotaPerHour: { user: 3, business: 50 },
  });
  const canonicalId = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Kova Audio', [[MAKER, 'payroll_maker'], [CHECKER, 'payroll_checker'], [VIEWER, 'viewer']]);
  business = (await team.provision(caller(ADMIN), canonicalId)).id;
  employees = {};
  for (const [uid, name, handle] of [[AMA, 'Ama Mensah', 'pama'], [ESI, 'Esi Owusu', 'pesi'], [KOFI, 'Kofi Boateng', 'pkofi']] as const) {
    const tok = `${handle}${'t'.repeat(43 - handle.length)}`;
    const t = new Team(dbs.confidential, live, { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.obibajk.com', token: () => tok });
    const issued = await t.invite(caller(MAKER), business, { name, email: `${handle}@example.com` });
    await team.accept(caller(uid, `${handle}@example.com`), tok);
    employees[uid] = issued.employeeId;
  }
  await team.bindPayoutAccount(AMA, AMA_ACCT, 'op-bind-ama-0001');
  await team.bindPayoutAccount(ESI, ESI_ACCT, 'op-bind-esi-0001');
  await payroll(NO_PROVER).setTreasury(caller(ADMIN), business, TREASURY);
  for (const uid of [AMA, ESI, KOFI]) await payroll(NO_PROVER).setCompensation(caller(MAKER), business, employees[uid]!, '2500000000');
  await handoff.drain();
}, 300_000);

afterAll(async () => {
  await dbs.stop();
});

describe('payroll preparation and approval', () => {
  test('one authorised person can prepare and approve by default, without asking anyone else', async () => {
    const p = payroll(NO_PROVER);
    const before = (await outbox('PAYROLL_APPROVAL_REQUIRED')).length;
    expect(await p.approvalPolicy(dbs.confidential, business, MAKER)).toEqual({ approvalsRequired: 1, selfApprove: true });
    const prepared = await p.prepare(caller(MAKER), business, '2026-04');
    expect((await outbox('PAYROLL_APPROVAL_REQUIRED')).length).toBe(before);
    await p.decide(caller(MAKER), business, prepared.runId, 'APPROVED', prepared.instructionHash);
    expect((await dbs.confidential.query('select state, decided_by from payroll_runs where id = $1', [prepared.runId])).rows[0]).toEqual({ state: 'approved', decided_by: MAKER });
  });

  test('a second approval applies only when it is switched on and another approver exists', async () => {
    const p = payroll(NO_PROVER);
    await expect(p.setApprovals(caller(MAKER), business, 2)).rejects.toThrow('You do not have permission to do this');
    await expect(p.setApprovals(caller(ADMIN), business, 3)).rejects.toThrow('Choose one or two approvals');
    await p.setApprovals(caller(ADMIN), business, 2);
    expect(await p.approvalPolicy(dbs.confidential, business, MAKER)).toEqual({ approvalsRequired: 2, selfApprove: false });
    await p.setApprovals(caller(ADMIN), business, 1);
    expect(await p.approvalPolicy(dbs.confidential, business, MAKER)).toEqual({ approvalsRequired: 1, selfApprove: true });
    const audit = (await dbs.confidential.query("select action from business_audit where business_id = $1 and action like 'payroll.approvals.%' order by id", [business])).rows.map((r) => r.action);
    expect(audit).toEqual(['payroll.approvals.two', 'payroll.approvals.one']);
  });

  test('only the maker role sets pay and prepares; with two approvals on, the checker is asked to approve', async () => {
    const p = payroll(NO_PROVER);
    await p.setApprovals(caller(ADMIN), business, 2);
    await expect(p.setCompensation(caller(VIEWER), business, employees[AMA]!, '1')).rejects.toThrow('You do not have permission to do this');
    await expect(p.prepare(caller(CHECKER), business, '2026-12')).rejects.toThrow('You do not have permission to do this');
    const prepared = await p.prepare(caller(MAKER), business, '2026-12');
    expect(prepared).toMatchObject({ payees: 2, notReady: [employees[KOFI]] });
    const asks = await outbox('PAYROLL_APPROVAL_REQUIRED');
    expect(asks.map((m) => [m.uid, m.data.payees, m.data.period])).toEqual([[CHECKER, 2, 'December 2026']]);
    await expect(p.prepare(caller(MAKER), business, '2026-12')).rejects.toThrow('Everyone on this payroll is already paid for this date');
    await expect(p.decide(caller(VIEWER), business, prepared.runId, 'APPROVED', prepared.instructionHash)).rejects.toThrow('You do not have permission to do this');
    await expect(p.decide(caller(MAKER), business, prepared.runId, 'APPROVED', prepared.instructionHash)).rejects.toThrow('Someone else must approve a payroll you prepared');
    await expect(p.decide(caller(CHECKER), business, prepared.runId, 'APPROVED', 'f'.repeat(64))).rejects.toThrow('This payroll changed. Review it again');

    await dbs.confidential.query('update payroll_items set units = 9999999999 where run_id = $1 and employee_id = $2', [prepared.runId, employees[AMA]]);
    await expect(p.decide(caller(CHECKER), business, prepared.runId, 'APPROVED', prepared.instructionHash)).rejects.toThrow('Something went wrong (error code 4201)');
    expect(alerts.fired.find((a) => a.rule === 'payroll_instruction_mismatch')?.severity).toBe('page');
    await dbs.confidential.query('update payroll_items set units = 2500000000 where run_id = $1', [prepared.runId]);

    await p.decide(caller(CHECKER), business, prepared.runId, 'REJECTED', prepared.instructionHash);
    const decided = (await outbox('PAYROLL_DECIDED')).filter((m) => m.data.runId === prepared.runId);
    expect(decided.map((m) => [m.uid, m.data.decision]).sort()).toEqual([[ADMIN, 'REJECTED'], [MAKER, 'REJECTED']]);
    expect((await dbs.confidential.query('select count(*)::int as n from payroll_entitlements where run_id = $1', [prepared.runId])).rows[0].n).toBe(0);
    await p.setApprovals(caller(ADMIN), business, 1);
  });
});

describe('confidential execution', () => {
  test('without a business prover an approved payroll is blocked, nothing is relayed, and admins are told', async () => {
    const p = payroll(NO_PROVER);
    const run = await freshRun(p, '2026-11');
    await expect(p.execute(run.runId)).resolves.toBe('blocked');
    expect((await dbs.confidential.query('select state, blocked_reason from payroll_runs where id = $1', [run.runId])).rows[0]).toEqual({ state: 'blocked', blocked_reason: 'prover_unavailable' });
    expect((await dbs.confidential.query('select count(*)::int as n from relay_jobs')).rows[0].n).toBe(0);
    expect((await outbox('PAYROLL_FAILED')).filter((m) => m.data.runId === run.runId).map((m) => m.uid).sort()).toEqual([ADMIN, MAKER]);
  });

  test('a prover that returns anything but a confidential batch on the token, or signs as someone else, is refused', async () => {
    for (const [mutate, reason, period] of [
      [(f: FakeProver) => { f.fn = 'transfer'; }, 'not_confidential', '2026-10'],
      [(f: FakeProver) => { f.contract = OTHER; }, 'not_confidential', '2026-09'],
      [(f: FakeProver) => { f.signer = STRANGER; }, 'relay_refused', '2026-08'],
    ] as const) {
      const f = new FakeProver();
      mutate(f);
      const p = payroll(f);
      const run = await freshRun(p, period);
      await expect(p.execute(run.runId)).resolves.toBe('blocked');
      expect((await dbs.confidential.query('select blocked_reason from payroll_runs where id = $1', [run.runId])).rows[0].blocked_reason).toBe(reason);
    }
    expect((await dbs.confidential.query('select count(*)::int as n from relay_jobs')).rows[0].n).toBe(0);
  });

  test('employees are told they were paid only after the relayer confirms and the indexer sees the transaction', async () => {
    const prover = new FakeProver();
    const p = payroll(prover);
    const run = await freshRun(p, '2026-07');
    await expect(p.execute(run.runId)).resolves.toBe('executing');
    expect(prover.calls).toHaveLength(1);
    expect(prover.calls[0]).toMatchObject({ treasury: TREASURY, units: [2_500_000_000n, 2_500_000_000n] });
    expect([...prover.calls[0]!.recipients].sort()).toEqual([AMA_ACCT, ESI_ACCT].sort());
    const job = await relayer.job(`payroll-${run.runId}-0`);
    expect(job).toMatchObject({ state: 'queued', caller: { kind: 'business', id: business, account: TREASURY } });

    expect(await p.reconcile()).toBe(0);
    await confirm(`payroll-${run.runId}-0`, 'a'.repeat(64), false);
    expect(await p.reconcile()).toBe(0);
    expect((await outbox('PAYROLL_PAID')).filter((m) => m.data.runId === run.runId)).toEqual([]);

    await confirm(`payroll-${run.runId}-0`, 'a'.repeat(64), true);
    expect(await p.reconcile()).toBe(2);
    expect(await p.reconcile()).toBe(0);
    const paid = (await outbox('PAYROLL_PAID')).filter((m) => m.data.runId === run.runId);
    expect(paid.map((m) => m.uid).sort()).toEqual([AMA, ESI].sort());
    for (const m of paid) expect(Object.keys(m.data).sort()).toEqual(['businessName', 'period', 'runId']);
    expect((await outbox('PAYROLL_SETTLED')).filter((m) => m.data.runId === run.runId).map((m) => m.uid).sort()).toEqual([ADMIN, CHECKER, MAKER]);
    expect((await dbs.confidential.query('select state from payroll_runs where id = $1', [run.runId])).rows[0].state).toBe('settled');

    const calls: Array<{ to: string; subject: string; html: string }> = [];
    const mailer = new ResendMailer('re_test_key_0123456789', 'Obiba <no-reply@auth.obibajk.finance>', 'hello@obibajk.com', (async (_u: string, init: { body: string }) => {
      const b = JSON.parse(init.body);
      calls.push({ to: b.to[0], subject: b.subject, html: b.html });
      return { ok: true, status: 200, json: async () => ({ id: `re_paid_${calls.length}` }) };
    }) as never);
    const quiet = { info: () => undefined, error: () => undefined, warn: () => undefined, debug: () => undefined } as never;
    const notifier = new EmailNotifier(dbs.liveAdmin, mailer, PREVIEW_BRAND, null, quiet);
    for (const m of paid) await expect(notifier.deliver(m, `outbox-${m.outboxId}`)).resolves.toBe('sent');
    expect(calls.map((c) => [c.to, c.subject]).sort()).toEqual([['pama@example.com', 'Your pay from Kova Audio has arrived'], ['pesi@example.com', 'Your pay from Kova Audio has arrived']]);
    for (const c of calls) expect(c.html).not.toMatch(/2,?500|2500000000/);
  });

  test('a failed batch frees only its employees to be paid again, and both sides are told', async () => {
    const p = payroll(new FakeProver(), 1);
    const run = await freshRun(p, '2026-06');
    await p.execute(run.runId);
    const ops = (await dbs.confidential.query('select employee_id, operation_id, uid from payroll_items where run_id = $1 order by batch', [run.runId])).rows;
    await confirm(ops[0].operation_id, 'b'.repeat(64), true);
    await dbs.confidential.query("update relay_jobs set state = 'failed' where operation_id = $1", [ops[1].operation_id]);
    await p.reconcile();
    expect((await dbs.confidential.query('select state from payroll_runs where id = $1', [run.runId])).rows[0].state).toBe('partially_failed');
    const left = await dbs.confidential.query('select employee_id from payroll_entitlements where run_id = $1', [run.runId]);
    expect(left.rows).toEqual([{ employee_id: ops[0].employee_id }]);
    const failed = (await outbox('PAYROLL_FAILED')).filter((m) => m.data.runId === run.runId);
    expect(failed.filter((m) => m.data.audience === 'EMPLOYEE').map((m) => m.uid)).toEqual([ops[1].uid]);
    expect(failed.filter((m) => m.data.audience === 'ADMIN').map((m) => m.uid).sort()).toEqual([ADMIN, CHECKER, MAKER]);
  });

  test('a team change after approval blocks execution', async () => {
    const p = payroll(new FakeProver());
    const run = await freshRun(p, '2026-05');
    await dbs.confidential.query("update payout_accounts set account = $2 where uid = $1", [ESI, STRANGER]);
    await expect(p.execute(run.runId)).resolves.toBe('blocked');
    expect((await dbs.confidential.query('select blocked_reason from payroll_runs where id = $1', [run.runId])).rows[0].blocked_reason).toBe('team_changed');
    await dbs.confidential.query("update payout_accounts set account = $2 where uid = $1", [ESI, ESI_ACCT]);
  });
});

describe('relayer caller binding', () => {
  const batch = (signer: string): InvocationRequest => ({ contract: TOKEN, fn: 'confidential_transfer_batch', args: ['p'], auth: [authBy(signer)] });
  const rekey = (signer: string, n: number): InvocationRequest => ({ contract: TOKEN, fn: 'rekey', args: [`r${n}`], auth: [authBy(signer, TOKEN, 'rekey')] });

  test('batch payroll and rekey need a bound caller whose account signed every authorization', async () => {
    await expect(relayer.submit('op-bind-batch-1', batch(TREASURY))).rejects.toThrow('caller may not relay confidential_transfer_batch');
    await expect(relayer.submit('op-bind-batch-2', batch(TREASURY), { kind: 'user', id: AMA, account: TREASURY })).rejects.toThrow(RelayRejected);
    await expect(relayer.submit('op-bind-batch-3', batch(STRANGER), { kind: 'business', id: business, account: TREASURY })).rejects.toThrow(RelayRejected);
    await expect(relayer.submit('op-bind-rekey-1', rekey(ESI_ACCT, 1), { kind: 'user', id: AMA, account: AMA_ACCT })).rejects.toThrow('caller may not relay rekey');
    await expect(relayer.submit('op-bind-rekey-2', rekey(AMA_ACCT, 2), { kind: 'user', id: AMA, account: AMA_ACCT })).resolves.toMatchObject({ state: 'queued' });
    await expect(relayer.submit('op-bind-rekey-2', rekey(AMA_ACCT, 2), { kind: 'user', id: ESI, account: AMA_ACCT })).rejects.toThrow('operation id already used by another caller');
  });

  test('each user has an hourly relay quota', async () => {
    const merge = (n: number): InvocationRequest => ({ contract: TOKEN, fn: 'merge', args: [`m${n}`], auth: [authBy(KOFI_ACCT)] });
    const me = { kind: 'user' as const, id: KOFI, account: KOFI_ACCT };
    for (let i = 0; i < 3; i++) await relayer.submit(`op-quota-${i}-kofi`, merge(i), me);
    await expect(relayer.submit('op-quota-3-kofi', merge(3), me)).rejects.toThrow('quota exceeded');
    await expect(relayer.submit('op-quota-0-kofi', merge(0), me)).resolves.toMatchObject({ operationId: 'op-quota-0-kofi' });
    clock += 3601;
    await expect(relayer.submit('op-quota-3-kofi', merge(3), me)).resolves.toMatchObject({ state: 'queued' });
  });

  test('a user or business treasury may relay payment calls only when they are signed by its own account', async () => {
    const register = { contract: TOKEN, fn: 'register', args: ['k2'], auth: [authBy(KOFI_ACCT, TOKEN, 'register')] };
    await expect(relayer.submit('op-unbound-register', register, { kind: 'user', id: KOFI, account: null })).rejects.toThrow('caller may not relay register');
    await expect(relayer.submit('op-other-register', register, { kind: 'user', id: AMA, account: AMA_ACCT })).rejects.toThrow('caller may not relay register');
    const merge = { contract: TOKEN, fn: 'merge', args: ['m'], auth: [authBy(KOFI_ACCT)] };
    await expect(relayer.submit('op-other-merge', merge, { kind: 'user', id: AMA, account: AMA_ACCT })).rejects.toThrow('caller may not relay merge');
    await expect(relayer.submit('op-business-merge', merge, { kind: 'business', id: 'b', account: AMA_ACCT })).rejects.toThrow('caller may not relay merge');
    await expect(relayer.submit('op-business-merge-none', merge, { kind: 'business', id: 'b', account: null })).rejects.toThrow('caller may not relay merge');
    await expect(relayer.submit('op-business-register', register, { kind: 'business', id: 'b', account: AMA_ACCT })).rejects.toThrow('caller may not relay register');
    await expect(relayer.submit('op-treasury-merge', merge, { kind: 'business', id: 'b', account: KOFI_ACCT })).resolves.toMatchObject({ state: 'queued' });
    await expect(relayer.submit('op-treasury-register', register, { kind: 'business', id: 'b', account: KOFI_ACCT })).resolves.toMatchObject({ state: 'queued' });
  });

  test('a confirmed register relayed for a signed-in user binds that account as their payout account', async () => {
    const op = 'op-register-kofi-1';
    await relayer.submit(op, { contract: TOKEN, fn: 'register', args: ['k'], auth: [authBy(KOFI_ACCT, TOKEN, 'register')] }, { kind: 'user', id: KOFI, account: KOFI_ACCT });
    await dbs.confidential.query("update relay_jobs set state = 'confirmed', tx_hash = $2 where operation_id = $1", [op, 'c'.repeat(64)]);
    await dbs.confidential.query("update relay_jobs set state = 'confirmed', tx_hash = $1 where operation_id = 'op-bind-rekey-2'", ['d'.repeat(64)]);
    expect(await new RelayBindings(dbs.confidential, team, now).sweep()).toBe(2);
    expect(await new RelayBindings(dbs.confidential, team, now).sweep()).toBe(0);
    expect((await dbs.confidential.query('select account from payout_accounts where uid = $1', [KOFI])).rows[0].account).toBe(KOFI_ACCT);
    expect((await outbox('ACCOUNT_SECURITY_CHANGED')).map((m) => [m.uid, m.data.change])).toEqual(expect.arrayContaining([[KOFI, 'PAYOUT_SET_UP'], [AMA, 'KEYS_UPDATED']]));
  });
});

const KOFI_ACCT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
