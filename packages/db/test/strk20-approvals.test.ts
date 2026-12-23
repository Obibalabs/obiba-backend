import { createStrk20Approvals } from '../../starknet/src/strk20-custody';
import { createStrk20ApprovalStore } from '../../starknet/src/strk20-approval-store';
import { startDb, type Harness } from './harness';

jest.setTimeout(180_000);

let db: Harness;

beforeAll(async () => {
  db = await startDb();
});

afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  await db.admin.query('truncate starknet.strk20_approvals');
});

const challenge = (digest: string) => ({ digest, stage: 'SUBMIT', requestId: 'r-' + digest });

test('holds one open request per user and hands the next one the place', async () => {
  const store = createStrk20ApprovalStore(db.as.worker);
  await store.open('uid-1', challenge('0x1'), 60_000);
  expect(await store.pending('uid-1')).toMatchObject({ digest: '0x1', stage: 'SUBMIT' });
  await store.open('uid-1', challenge('0x2'), 60_000);
  expect(await store.pending('uid-1')).toMatchObject({ digest: '0x2' });
  expect(await store.outcome('0x1')).toEqual({ state: 'SUPERSEDED' });
  expect(await store.outcome('0x2')).toEqual({ state: 'PENDING' });
});

test('records the signature only for the challenge that was asked', async () => {
  const store = createStrk20ApprovalStore(db.as.worker);
  await store.open('uid-1', challenge('0x1'), 60_000);
  expect(await store.approve('uid-1', '0x2', ['0xaa'])).toBe(false);
  expect(await store.approve('uid-2', '0x1', ['0xaa'])).toBe(false);
  expect(await store.approve('uid-1', '0x1', ['0xaa', '0xbb'])).toBe(true);
  expect(await store.outcome('0x1')).toEqual({ state: 'APPROVED', signature: ['0xaa', '0xbb'] });
  expect(await store.approve('uid-1', '0x1', ['0xcc'])).toBe(false);
});

test('refuses a signature that is not made of field words', async () => {
  const store = createStrk20ApprovalStore(db.as.worker);
  await store.open('uid-1', challenge('0x1'), 60_000);
  await expect(store.approve('uid-1', '0x1', [])).rejects.toThrow();
  await expect(store.approve('uid-1', '0x1', ['nope'])).rejects.toThrow();
  await expect(store.approve('uid-1', '0x1', ['0xAA'])).rejects.toThrow();
  await expect(store.approve('uid-1', '0x1', Array.from({ length: 1025 }, () => '0xaa'))).rejects.toThrow();
});

test('takes a passkey signature, which carries the authenticator and client data inline', async () => {
  const store = createStrk20ApprovalStore(db.as.worker);
  await store.open('uid-1', challenge('0x1'), 60_000);
  const signature = Array.from({ length: 180 }, (_value, index) => '0x' + (index % 256).toString(16));
  expect(await store.approve('uid-1', '0x1', signature)).toBe(true);
  expect(await store.outcome('0x1')).toEqual({ state: 'APPROVED', signature });
});

test('a decline and an expiry are told apart from a missing request', async () => {
  const store = createStrk20ApprovalStore(db.as.worker);
  await store.open('uid-1', challenge('0x1'), 60_000);
  expect(await store.deny('uid-1')).toBe(true);
  expect(await store.outcome('0x1')).toEqual({ state: 'DENIED' });
  expect(await store.outcome('0x9')).toEqual({ state: 'GONE' });

  await store.open('uid-2', challenge('0x2'), 1_000);
  await db.admin.query(
    "update starknet.strk20_approvals set created_at = now() - interval '1 hour', expires_at = now() - interval '1 second' where digest = '0x2'");
  expect(await store.outcome('0x2')).toEqual({ state: 'EXPIRED' });
  expect(await store.pending('uid-2')).toBeNull();
  expect(await store.approve('uid-2', '0x2', ['0xaa'])).toBe(false);
  expect(await store.expire()).toBe(1);
  expect(await store.outcome('0x2')).toEqual({ state: 'EXPIRED' });
});

test('a waiting agent that restarts still sees the request and its answer', async () => {
  const store = createStrk20ApprovalStore(db.as.worker);
  const first = createStrk20Approvals(60_000, store, 25);
  const pending = first.request('uid-1', challenge('0x1'));
  await new Promise((resolve) => setTimeout(resolve, 50));

  const second = createStrk20Approvals(60_000, store, 25);
  expect(await second.list('uid-1')).toMatchObject({ digest: '0x1' });
  await second.approve('uid-1', '0x1', ['0xaa']);

  await expect(pending).resolves.toEqual(['0xaa']);
  expect(await store.outcome('0x1')).toEqual({ state: 'GONE' });
});

test('a decline on another agent frees the waiting one', async () => {
  const store = createStrk20ApprovalStore(db.as.worker);
  const waiting = createStrk20Approvals(60_000, store, 25);
  const pending = waiting.request('uid-1', challenge('0x1'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  await createStrk20Approvals(60_000, store, 25).deny('uid-1');
  await expect(pending).rejects.toThrow('STRK20 approval declined');
});

test('a request superseded on another agent frees the waiting one', async () => {
  const store = createStrk20ApprovalStore(db.as.worker);
  const waiting = createStrk20Approvals(60_000, store, 25);
  const pending = waiting.request('uid-1', challenge('0x1'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  void createStrk20Approvals(60_000, store, 25).request('uid-1', challenge('0x3')).catch(() => undefined);
  await expect(pending).rejects.toThrow();
  expect(await store.pending('uid-1')).toMatchObject({ digest: '0x3' });
});

test('an unanswered request times out and leaves nothing open', async () => {
  const store = createStrk20ApprovalStore(db.as.worker);
  const approvals = createStrk20Approvals(1_000, store, 25);
  await expect(approvals.request('uid-1', challenge('0x1'))).rejects.toThrow('STRK20 approval timed out');
  expect(await store.outcome('0x1')).toEqual({ state: 'GONE' });
});

test('no role but the worker can read a pending challenge', async () => {
  const store = createStrk20ApprovalStore(db.as.worker);
  await store.open('uid-1', challenge('0x1'), 60_000);
  for (const role of ['app', 'indexer', 'guardian', 'nobody'] as const) {
    await expect(db.as[role].query('select challenge from starknet.strk20_approvals')).rejects.toThrow();
  }
  await expect(db.as.ops.query('select challenge from starknet.strk20_approvals')).rejects.toThrow();
  const health = await db.as.ops.query('select digest, state from starknet.strk20_approval_health');
  expect(health.rowCount).toBe(1);
  expect(Object.keys(health.rows[0]!)).not.toContain('challenge');
});
