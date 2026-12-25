import { Keypair, Networks } from '@stellar/stellar-sdk';
import { MemorySink } from '../src/alerts';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { PgPendingLedger } from '../src/personal/pending';
import { PgRequestLedger } from '../src/personal/requests';
import { PERSONAL_DEFAULTS, PersonalAccounts, importAuditorKeys } from '../src/personal/service';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, Relayer } from '../src/relayer';
import { RpcPool } from '../src/rpc';
import { FakeChain, FakeFactory, FakeRpc } from './fakes';
import { FakePersonalChain, OTHER_TOKEN, TOKEN, addr, invocation, keypair, point, register, transfer, transferData } from './personal-fixtures';
import { commitmentHex, proveRequestAmount, randomScalar } from './request-prover';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const [SEND, BOB, DAN, EVE, CAROL] = ['uid-pp-send', 'uid-pp-bob', 'uid-pp-dan', 'uid-pp-eve', 'uid-pp-carol'];
const [SEND_KEY, BOB_KEY, CAROL_KEY, THIEF_KEY] = [keypair(41), keypair(42), keypair(43), keypair(44)];
const KEYS: Record<string, { spendingKey: string; viewingKey: string }> = {
  [SEND]: { spendingKey: point(), viewingKey: point() },
  [BOB]: { spendingKey: point(), viewingKey: point() },
  [CAROL]: { spendingKey: point(), viewingKey: point() },
};
const UNITS = 25_000_000n;

let dbs: TwoDatabases;
let clock = 1_950_000_000;
const now = () => clock;
const caller = (uid: string, email: string | null = null, emailVerified = true): VerifiedCaller => ({ uid, email, emailVerified, authTime: clock });

let chain: FakePersonalChain;
let relayer: Relayer;
let personal: PersonalAccounts;

async function activate(uid: string, kp: Keypair) {
  const setup = await personal.setup(caller(uid), { account: kp.publicKey(), ...KEYS[uid]! });
  await personal.register(caller(uid), await register(kp, setup.auditorId, KEYS[uid]!));
  await personal.provision();
  const { rows } = await dbs.confidential.query('select register_operation from personal_accounts where uid = $1', [uid]);
  await setJob(rows[0].register_operation, 'confirmed');
  chain.registered.set(kp.publicKey(), { spendingKey: KEYS[uid]!.spendingKey, viewingKey: KEYS[uid]!.viewingKey, spendable: point(), receiving: point(), auditorId: setup.auditorId });
  clock += 5;
  await personal.provision();
  expect((await personal.view(caller(uid)))?.state).toBe('active');
}

const setJob = (op: string, state: string) => dbs.confidential.query('update relay_jobs set state = $2, tx_hash = $3 where operation_id = $1', [op, state, 'e'.repeat(64)]);
const row = async (id: string) => (await dbs.liveAdmin.query('select * from ops.private_pending_payments where payment_id = $1', [id])).rows[0];
const events = async (id: string) => (await dbs.liveAdmin.query('select from_state, to_state, reason from ops.private_pending_payment_events where payment_id = $1 order by id', [id])).rows;
const outbox = async (dedupe: string) => (await dbs.liveAdmin.query("select payload from infra.outbox where topic = 'notify.email' and payload->>'dedupe' = $1", [dedupe])).rows.map((r) => r.payload);
const tokenOf = async (id: string, which: 'waiting' | 'reminder' = 'waiting') => (await outbox(`private-pending:${id}:${which}`))[0].data.token as string;
const notices = async (id: string) => (await dbs.liveAdmin.query('select uid, kind, title, body, href from ops.notifications where ref = $1 order by id', [id])).rows;
const jobCount = async () => (await dbs.confidential.query('select count(*)::int as n from relay_jobs')).rows[0].n as number;
const liveJournals = async () => (await dbs.liveAdmin.query('select count(*)::int as n from ledger.journals')).rows[0].n as number;
let seq = 0;
const cid = () => `pending-client-${String(++seq).padStart(4, '0')}`;

async function proven(paymentId: string, to: Keypair, o: { amount?: bigint; contract?: string } = {}) {
  const v = UNITS * 10n;
  const blind = randomScalar();
  const commitment = commitmentHex(v, blind);
  const data = transferData({ commitment });
  const request = o.contract
    ? await invocation(SEND_KEY, o.contract, 'confidential_transfer', [addr(SEND_KEY.publicKey()), addr(to.publicKey()), data])
    : await transfer(SEND_KEY, to.publicKey(), { data });
  const ctx = { passphrase: Networks.TESTNET, token: TOKEN, from: SEND_KEY.publicKey(), to: to.publicKey(), requestId: paymentId };
  return { request, proof: proveRequestAmount(ctx, commitment, o.amount ?? v, blind) };
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  let n = 0;
  for (const [uid, name, handle] of [[SEND, 'Ama Sender', 'ppsend'], [BOB, 'Bob Mensah', 'ppbob'], [DAN, 'Dan Ofori', 'ppdan'], [EVE, 'Eve Thief', 'ppeve']]) {
    await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, $2, $3, $4, $5)', [uid, name, handle, `${handle}@example.com`, `+23325${String(++n).padStart(7, '0')}`]);
  }
  chain = new FakePersonalChain();
  relayer = new Relayer(dbs.confidential, new RpcPool([new FakeRpc('a', new FakeChain())]), new FakeFactory(), new MemorySink(), {
    ...DEFAULT_OPTIONS, owner: 'w', source: Keypair.random().publicKey(), feeFloor: 0n, now,
    allow: { [TOKEN]: ['register', 'confidential_transfer', 'merge', 'withdraw'] }, bound: BOUND_FUNCTIONS, quotaPerHour: { user: 30, business: 50 },
  });
  personal = new PersonalAccounts(dbs.confidential, new PgLiveDirectory(dbs.bridge), chain, relayer,
    { ...PERSONAL_DEFAULTS, token: TOKEN, passphrase: Networks.TESTNET, groupId: 1, now }, new PgRequestLedger(dbs.bridge), new PgPendingLedger(dbs.bridge));
  await importAuditorKeys(dbs.confidential, [2000, 2001, 2002, 2003, 2004, 2005].map((auditorId) => ({ auditorId, point: point() })));
  await activate(SEND, SEND_KEY);
}, 300_000);

afterAll(async () => {
  await dbs?.stop();
});

describe('confidential payment to someone without a Confidential account', () => {
  const ids: string[] = [];

  test('a sender without an active Confidential account cannot create one', async () => {
    await expect(personal.createPending(caller(DAN), cid(), '@ppbob', UNITS.toString())).rejects.toThrow('Your private balance is not ready yet');
  });

  test('it waits in AWAITING_RECIPIENT_ENROLLMENT, emails a link with no amount or sender, and moves nothing', async () => {
    const [journals, jobs] = [await liveJournals(), await jobCount()];
    for (let i = 0; i < 4; i++) ids.push((await personal.createPending(caller(SEND), `bob-client-0000-${i}`, '@ppbob', UNITS.toString())).paymentId);
    const r = await row(ids[0]!);
    expect(r).toMatchObject({ state: 'AWAITING_RECIPIENT_ENROLLMENT', recipient_uid: BOB, recipient_account: null, operation_id: null });
    expect(Number(r.expires_at.getTime() / 1000)).toBe(clock + PERSONAL_DEFAULTS.pendingSeconds);
    expect(await events(ids[0]!)).toEqual([
      { from_state: null, to_state: 'CREATED', reason: 'sender_initiated' },
      { from_state: 'CREATED', to_state: 'AWAITING_RECIPIENT_ENROLLMENT', reason: 'recipient_not_enrolled' },
    ]);
    const [mail] = await outbox(`private-pending:${ids[0]}:waiting`);
    expect(mail).toMatchObject({ uid: BOB, kind: 'PRIVATE_PAYMENT_WAITING' });
    expect(Object.keys(mail.data).sort()).toEqual(['expiresAt', 'reminder', 'token']);
    expect(JSON.stringify(mail)).not.toContain(UNITS.toString());
    expect(JSON.stringify(mail)).not.toContain('Ama');
    expect(r.token_hash.toString('hex')).not.toContain(Buffer.from(mail.data.token).toString('hex'));
    expect([await liveJournals(), await jobCount()]).toEqual([journals, jobs]);
  });

  test('creation is idempotent per client request and refuses a changed amount', async () => {
    const again = await personal.createPending(caller(SEND), 'bob-client-0000-0', '@ppbob', UNITS.toString());
    expect(again.paymentId).toBe(ids[0]);
    await expect(personal.createPending(caller(SEND), 'bob-client-0000-0', '@ppbob', '1')).rejects.toThrow('error code 4204');
  });

  test('a forwarded link cannot be claimed by another person, and repeated tries revoke it', async () => {
    const token = await tokenOf(ids[3]!);
    for (let i = 0; i < 3; i++) await expect(personal.claimPending(caller(EVE, 'ppbob@example.com'), { token })).rejects.toThrow('error code 4211');
    await expect(personal.claimPending(caller(BOB), { token })).rejects.toThrow('This link is no longer valid');
    expect((await row(ids[3]!)).recipient_uid).toBe(BOB);
    await expect(personal.claimPending(caller(SEND), { paymentId: ids[0]! })).rejects.toThrow('This link is no longer valid');
  });

  test('the intended recipient without a Confidential account is asked to set up, and nothing reaches a public account', async () => {
    const [journals, jobs] = [await liveJournals(), await jobCount()];
    const out = await personal.claimPending(caller(BOB), { token: await tokenOf(ids[0]!) });
    expect(out).toEqual({ status: 'NEEDS_SETUP', paymentId: ids[0], state: 'AWAITING_RECIPIENT_ENROLLMENT' });
    expect((await row(ids[0]!)).state).toBe('AWAITING_RECIPIENT_ENROLLMENT');
    expect([await liveJournals(), await jobCount()]).toEqual([journals, jobs]);
  });

  test('activation moves it to AWAITING_RECIPIENT_CLAIM; the claim makes it ready, notifies the sender and spends the link', async () => {
    await activate(BOB, BOB_KEY);
    expect((await row(ids[0]!)).state).toBe('AWAITING_RECIPIENT_CLAIM');
    const token = await tokenOf(ids[0]!);
    const out = await personal.claimPending(caller(BOB), { token });
    expect(out).toEqual({ status: 'CLAIMED', paymentId: ids[0], state: 'READY_FOR_SETTLEMENT' });
    const r = await row(ids[0]!);
    expect(r).toMatchObject({ state: 'READY_FOR_SETTLEMENT', recipient_account: BOB_KEY.publicKey(), token_hash: null, operation_id: null });
    expect(r.expires_at.getTime() / 1000).toBeGreaterThanOrEqual(clock + PERSONAL_DEFAULTS.pendingSenderGraceSeconds);
    expect(await outbox(`private-pending:${ids[0]}:ready`)).toEqual([expect.objectContaining({ uid: SEND, kind: 'PRIVATE_PAYMENT_READY' })]);
    await expect(personal.claimPending(caller(BOB), { token })).rejects.toThrow('This link is no longer valid');
    await expect(personal.claimPending(caller(BOB), { paymentId: ids[0]! })).resolves.toMatchObject({ status: 'CLAIMED' });
    await expect(personal.createPending(caller(SEND), cid(), '@ppbob', UNITS.toString())).rejects.toThrow('This person can receive it now');
  });

  test('settlement needs a proof of the promised amount to the verified recipient on the confidential token', async () => {
    const id = ids[0]!;
    const target = await personal.pendingTarget(caller(SEND), id);
    expect(target).toMatchObject({ state: 'READY_FOR_SETTLEMENT', units: UNITS.toString(), recipient: { account: BOB_KEY.publicKey() } });
    await expect(personal.pendingTarget(caller(EVE), id)).rejects.toThrow('Payment not found');
    const wrongAmount = await proven(id, BOB_KEY, { amount: UNITS * 10n - 1n });
    await expect(personal.settlePending(caller(SEND), id, wrongAmount.request, wrongAmount.proof)).rejects.toThrow('error code 4209');
    const wrongPerson = await proven(id, THIEF_KEY);
    await expect(personal.settlePending(caller(SEND), id, wrongPerson.request, wrongPerson.proof)).rejects.toThrow('error code 4205');
    const publicRoute = await proven(id, BOB_KEY, { contract: OTHER_TOKEN });
    await expect(personal.settlePending(caller(SEND), id, publicRoute.request, publicRoute.proof)).rejects.toThrow('error code 4205');
    expect((await row(id)).state).toBe('READY_FOR_SETTLEMENT');
    const ok = await proven(id, BOB_KEY);
    const sent = await personal.settlePending(caller(SEND), id, ok.request, ok.proof);
    expect(sent).toMatchObject({ kind: 'transfer', state: 'queued' });
    expect(await row(id)).toMatchObject({ state: 'SETTLEMENT_PROCESSING', operation_id: sent.operationId });
    await expect(personal.settlePending(caller(SEND), id, ok.request, ok.proof)).resolves.toMatchObject({ operationId: sent.operationId });
    await expect(personal.cancelPending(caller(SEND), id)).rejects.toThrow('This payment is already being sent');
    const stored = JSON.stringify(await row(id));
    expect(stored).not.toContain(ok.proof);
  });

  test('it completes only after the transfer is confirmed, and repeated confirmations change nothing', async () => {
    const id = ids[0]!;
    const op = (await row(id)).operation_id;
    await personal.sweepPending();
    expect((await row(id)).state).toBe('SETTLEMENT_PROCESSING');
    await setJob(op, 'confirmed');
    await personal.sweepPending();
    expect(await row(id)).toMatchObject({ state: 'COMPLETED', tx_hash: 'e'.repeat(64) });
    await personal.sweepPending();
    const bridged = new PgPendingLedger(dbs.bridge);
    expect(await bridged.finish(op, 'COMPLETED', 'e'.repeat(64), 'settlement_confirmed', clock)).toBe('OK');
    expect(await bridged.finish(op, 'FAILED', null, 'transfer_failed', clock)).toBe('COMPLETED');
    expect((await events(id)).filter((e) => e.to_state === 'COMPLETED')).toHaveLength(1);
    expect(await outbox(`private-pending:${id}:closed`)).toEqual([expect.objectContaining({ uid: SEND, data: expect.objectContaining({ outcome: 'COMPLETED' }) })]);
    const told = await outbox(`private-pending:${id}:received`);
    expect(told).toEqual([expect.objectContaining({ uid: BOB, kind: 'PRIVATE_PAYMENT_RECEIVED' })]);
    expect(Object.keys(told[0].data)).toEqual(['at']);
    expect((await notices(id)).map((n) => [n.uid, n.kind])).toEqual([[BOB, 'PRIVATE_PAYMENT_INCOMING'], [SEND, 'PRIVATE_PAYMENT_READY'], [BOB, 'PRIVATE_PAYMENT_RECEIVED']]);
    expect(JSON.stringify(await notices(id))).not.toMatch(/Ama|25/);
  });

  test('a failed transfer fails the payment, and an unconfirmed one is held for recovery until it settles', async () => {
    const [failId, stuckId] = [ids[1]!, ids[2]!];
    for (const id of [failId, stuckId]) {
      await personal.claimPending(caller(BOB), { token: await tokenOf(id) });
      const p = await proven(id, BOB_KEY);
      await personal.settlePending(caller(SEND), id, p.request, p.proof);
    }
    await setJob((await row(failId)).operation_id, 'failed');
    await personal.sweepPending();
    expect(await row(failId)).toMatchObject({ state: 'FAILED', failure: 'transfer_failed' });
    clock += PERSONAL_DEFAULTS.pendingRecoverySeconds;
    await personal.sweepPending();
    expect(await row(stuckId)).toMatchObject({ state: 'RECOVERY_REQUIRED', failure: 'settlement_unconfirmed' });
    await expect(personal.cancelPending(caller(SEND), stuckId)).rejects.toThrow('This payment is already being sent');
    await setJob((await row(stuckId)).operation_id, 'confirmed');
    await personal.sweepPending();
    expect((await row(stuckId)).state).toBe('COMPLETED');
  });

  test('if the recipient account becomes unavailable before settlement, it goes back to waiting for setup', async () => {
    const id = (await personal.createPending(caller(SEND), cid(), '@ppdan', UNITS.toString())).paymentId;
    const token = await tokenOf(id);
    await dbs.liveAdmin.query("update identity.users set email = 'dan@example.com' where uid = $1", [DAN]);
    const danKey = keypair(45);
    KEYS[DAN] = { spendingKey: point(), viewingKey: point() };
    await activate(DAN, danKey);
    await personal.claimPending(caller(DAN), { token });
    const saved = chain.registered.get(danKey.publicKey())!;
    chain.registered.delete(danKey.publicKey());
    const p = await proven(id, danKey);
    await expect(personal.settlePending(caller(SEND), id, p.request, p.proof)).rejects.toThrow('This person cannot receive private payments yet');
    expect(await row(id)).toMatchObject({ state: 'AWAITING_RECIPIENT_ENROLLMENT', recipient_account: null, operation_id: null });
    chain.registered.set(danKey.publicKey(), saved);
    await expect(personal.claimPending(caller(DAN), { paymentId: id })).resolves.toMatchObject({ status: 'CLAIMED' });
    await expect(personal.cancelPending(caller(SEND), id)).resolves.toBe('CANCELLED');
  });

  test('an email recipient must prove that exact verified address, then the payment is bound to them', async () => {
    const id = (await personal.createPending(caller(SEND), cid(), 'Carol@Example.com', UNITS.toString())).paymentId;
    expect((await outbox(`private-pending:${id}:waiting`))[0]).toMatchObject({ email: 'carol@example.com' });
    const token = await tokenOf(id);
    await dbs.liveAdmin.query("insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, 'Carol Ama', 'ppcarol', 'carol@example.com', '+233259999999')", [CAROL]);
    await expect(personal.claimPending(caller(CAROL, 'carol@example.com', false), { token })).rejects.toThrow('error code 4211');
    await expect(personal.claimPending(caller(EVE, 'eve@example.com'), { token })).rejects.toThrow('error code 4211');
    await expect(personal.claimPending(caller(CAROL, 'CAROL@example.com'), { token })).resolves.toMatchObject({ status: 'NEEDS_SETUP' });
    expect((await row(id)).recipient_uid).toBe(CAROL);
    await activate(CAROL, CAROL_KEY);
    expect((await row(id)).state).toBe('AWAITING_RECIPIENT_CLAIM');
    await expect(personal.claimPending(caller(EVE, 'carol@example.com'), { paymentId: id })).rejects.toThrow('This link is no longer valid');
    await expect(personal.claimPending(caller(CAROL, 'carol@example.com'), { token })).resolves.toMatchObject({ status: 'CLAIMED', state: 'READY_FOR_SETTLEMENT' });
  });

  test('cancellation and expiry close it, stop the link and tell the sender', async () => {
    const cancelled = (await personal.createPending(caller(SEND), cid(), 'nobody1@example.com', UNITS.toString())).paymentId;
    const cancelledToken = await tokenOf(cancelled);
    await expect(personal.cancelPending(caller(EVE), cancelled)).rejects.toThrow('Payment not found');
    await expect(personal.cancelPending(caller(SEND), cancelled)).resolves.toBe('CANCELLED');
    await expect(personal.cancelPending(caller(SEND), cancelled)).resolves.toBe('CANCELLED');
    await expect(personal.claimPending(caller(EVE, 'nobody1@example.com'), { token: cancelledToken })).rejects.toThrow('This link is no longer valid');

    const expiring = (await personal.createPending(caller(SEND), cid(), 'nobody2@example.com', UNITS.toString())).paymentId;
    const expiringToken = await tokenOf(expiring);
    clock += PERSONAL_DEFAULTS.pendingSeconds;
    await personal.sweepPending();
    expect(await row(expiring)).toMatchObject({ state: 'EXPIRED', token_hash: null });
    expect(await outbox(`private-pending:${expiring}:closed`)).toEqual([expect.objectContaining({ data: expect.objectContaining({ outcome: 'EXPIRED' }) })]);
    await expect(personal.claimPending(caller(EVE, 'nobody2@example.com'), { token: expiringToken })).rejects.toThrow('This link is no longer valid');
    expect((await row(ids[3]!)).state).toBe('EXPIRED');
  });

  test('one reminder replaces the link and the old link stops working', async () => {
    const id = (await personal.createPending(caller(SEND), cid(), 'nobody3@example.com', UNITS.toString())).paymentId;
    const first = await tokenOf(id);
    clock += PERSONAL_DEFAULTS.pendingRemindSeconds;
    await personal.sweepPending();
    await personal.sweepPending();
    const reminders = await outbox(`private-pending:${id}:reminder`);
    expect(reminders).toHaveLength(1);
    expect(reminders[0].data.reminder).toBe(true);
    await expect(personal.claimPending(caller(EVE, 'nobody3@example.com'), { token: first })).rejects.toThrow('This link is no longer valid');
    await expect(personal.claimPending(caller(EVE, 'nobody3@example.com'), { token: reminders[0].data.token })).resolves.toMatchObject({ status: 'NEEDS_SETUP' });
  });

  test('the database refuses transitions outside the state machine and changes to the terms', async () => {
    const id = (await personal.createPending(caller(SEND), cid(), 'nobody4@example.com', UNITS.toString())).paymentId;
    await expect(dbs.liveAdmin.query("update ops.private_pending_payments set state = 'COMPLETED' where payment_id = $1", [id])).rejects.toThrow(/not allowed/);
    await expect(dbs.liveAdmin.query("update ops.private_pending_payments set state = 'READY_FOR_SETTLEMENT' where payment_id = $1", [id])).rejects.toThrow(/not allowed|check constraint/);
    await expect(dbs.liveAdmin.query('update ops.private_pending_payments set amount = 1 where payment_id = $1', [id])).rejects.toThrow(/terms are fixed/);
    await expect(dbs.liveAdmin.query('delete from ops.private_pending_payment_events where payment_id = $1', [id])).rejects.toThrow();
  });

  test('the bridge role cannot read or write the table directly', async () => {
    await expect(dbs.bridge.query('select * from ops.private_pending_payments')).rejects.toThrow(/permission denied/);
    await expect(personal.pendingPayments(caller(SEND))).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ direction: 'OUTGOING', counterparty: '@ppbob' })]));
    const incoming = await personal.pendingPayments(caller(BOB));
    expect(incoming.length).toBeGreaterThan(0);
    expect(incoming.every((p) => p.direction === 'INCOMING' && p.counterparty === '@ppsend')).toBe(true);
  });

  test('a ready payment reminds the sender once, and the sender still has the grace window to send it', async () => {
    const FRED = 'uid-pp-fred';
    KEYS[FRED] = { spendingKey: point(), viewingKey: point() };
    const id = (await personal.createPending(caller(SEND), cid(), 'fred@example.com', UNITS.toString())).paymentId;
    const token = await tokenOf(id);
    await dbs.liveAdmin.query("insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, 'Fred Boateng', 'ppfred', 'fred@example.com', '+233259999990')", [FRED]);
    clock += PERSONAL_DEFAULTS.pendingSeconds - 3_600;
    await personal.claimPending(caller(FRED, 'fred@example.com'), { token });
    await activate(FRED, keypair(46));
    await expect(personal.claimPending(caller(FRED, 'fred@example.com'), { paymentId: id })).resolves.toMatchObject({ status: 'CLAIMED' });
    clock += PERSONAL_DEFAULTS.pendingSenderRemindSeconds;
    await personal.sweepPending();
    await personal.sweepPending();
    expect(await outbox(`private-pending:${id}:ready-reminder`)).toEqual([expect.objectContaining({ uid: SEND, kind: 'PRIVATE_PAYMENT_READY' })]);
    expect((await row(id)).state).toBe('READY_FOR_SETTLEMENT');
    const p = await proven(id, keypair(46));
    await expect(personal.settlePending(caller(SEND), id, p.request, p.proof)).resolves.toMatchObject({ kind: 'transfer' });
  });
});
