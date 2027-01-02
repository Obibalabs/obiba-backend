import pino from 'pino';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { DepositPoller, Reconciler } from '../src/core';
import { AccountWatcher } from '../src/watcher';

const TOKEN = 'usdc.test.near';
const KNOWN = 'K'.repeat(44);
const MISSED = 'M'.repeat(44);
const log = pino({ level: 'silent' });
const spec = [{ token: TOKEN, decimals: 6, currency: 'USDC' }];
let db: Harness;
let seq = 0;
const chain = new Map<string, string>();
const rpc = { finalBlock: async () => ({ height: 10_000n }), view: async (_t: string, _m: string, a: { account_id: string }) => chain.get(a.account_id) ?? '0' } as never;
const status = async (id: string) => (await db.admin.query('select status from chain.accounts where account_id = $1', [id])).rows[0].status;
const reconciler = (rescan: ((id: string) => Promise<number>) | null = null) => new Reconciler(db.as.worker, rpc, spec, log, async () => Date.now(), rescan);

async function account(): Promise<string> {
  seq += 1;
  const name = `rec${String(seq).padStart(5, '0')}`;
  const id = `${name}.obibajk.near`;
  await db.admin.query("insert into identity.users(uid, display_name, email, account_name) values ($1, 'Ama', $1 || '@example.com', $1)", [name]);
  await db.admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [id, name]);
  return id;
}

async function record(to: string, amount: string, receipt = `r${(seq += 1)}`.padEnd(44, 'A')) {
  await db.as.indexer.query(
    "insert into chain.events(receipt_id, log_index, block_height, kind, token, from_account, to_account, amount, tx_hash, raw) values ($1, 0, 10, 'ft_transfer', $2, 'x.near', $3, $4, $1, '{}') on conflict do nothing", [receipt, TOKEN, to, amount]);
  const ids = [];
  for (const [kind, ref] of [['WALLET', `wallet:${to}`], ['EXTERNAL', 'external:x.near']]) ids.push((await db.as.indexer.query("select ledger.ensure_account('REAL', $1, $2, 'USDC') as id", [kind, ref])).rows[0].id);
  await db.as.indexer.query("select ledger.post_real_journal($1, 'chain_transfer', $2::jsonb, $3::jsonb)", [
    `evt:${receipt}:0`, JSON.stringify([{ account_id: ids[0], amount, currency: 'USDC' }, { account_id: ids[1], amount: `-${amount}`, currency: 'USDC' }]), JSON.stringify({ token: TOKEN, receipt_id: receipt, log_index: 0 })]);
}

beforeAll(async () => { db = await startDb(); }, 240_000);
afterAll(async () => { await db?.stop(); });
beforeEach(async () => {
  chain.clear();
  await db.admin.query("update chain.accounts set status = 'pending_deletion' where status in ('active', 'frozen')").catch(() => db.admin.query('delete from chain.accounts'));
});

test('every account is checked in turn, not only the first ones by name', async () => {
  const ids = [await account(), await account(), await account()];
  chain.set(ids[2]!, '7');
  const r = reconciler();
  expect((await r.reconcile(2)).mismatched).toEqual([]);
  expect((await r.reconcile(2)).mismatched).toEqual([ids[2]]);
});

test('a payment that was missed is found again before the account is paused', async () => {
  const id = await account();
  chain.set(id, '5000000');
  const asked: string[] = [];
  const r = reconciler(async (a) => { asked.push(a); return 1; });
  expect(await r.reconcile()).toMatchObject({ late: [id], mismatched: [] });
  expect(await status(id)).toBe('active');
  await record(id, '5000000');
  expect(await r.reconcile()).toMatchObject({ late: [], mismatched: [] });
  expect(asked).toEqual([id]);
  expect((await db.admin.query('select mismatched_since from ops.reconciliation_state where account_id = $1', [id])).rows[0].mismatched_since).toBeNull();
});

test('a difference that stays unexplained pauses the account after thirty minutes', async () => {
  const id = await account();
  chain.set(id, '5000000');
  const r = reconciler(async () => 1);
  await r.reconcile();
  await db.admin.query("update ops.reconciliation_state set mismatched_since = now() - interval '31 minutes' where account_id = $1", [id]);
  expect((await r.reconcile()).mismatched).toEqual([id]);
  expect(await status(id)).toBe('frozen');
});

test('an account paused by the check opens again once the records match', async () => {
  const id = await account();
  chain.set(id, '5000000');
  expect((await reconciler().reconcile()).mismatched).toEqual([id]);
  expect(await status(id)).toBe('frozen');
  await record(id, '5000000');
  expect((await reconciler().reconcile()).recovered).toEqual([id]);
  expect(await status(id)).toBe('active');
  expect((await db.admin.query("select count(*)::int as n from audit.log where action = 'ledger.matched' and target = $1", [id])).rows[0].n).toBe(1);
});

test('an account paused by staff is never opened by the check', async () => {
  const id = await account();
  await reconciler().reconcile();
  await db.admin.query("update chain.accounts set status = 'frozen' where account_id = $1", [id]);
  const r = await reconciler().reconcile();
  expect(r).toMatchObject({ checked: 0, recovered: [] });
  expect(await status(id)).toBe('frozen');
});

test('the same arrival recorded twice is credited once', async () => {
  const id = await account();
  await record(id, '5000000', 'same'.padEnd(44, 'A'));
  await record(id, '5000000', 'same'.padEnd(44, 'A'));
  chain.set(id, '5000000');
  expect((await reconciler().reconcile()).mismatched).toEqual([]);
});

test('a rescan queues only what was never recorded, and a paused account is still watched', async () => {
  const id = await account();
  await db.admin.query("insert into chain.ingested_txs(tx_hash, sender) values ($1, 'x.near') on conflict do nothing", [KNOWN]);
  await db.admin.query("update chain.accounts set status = 'frozen' where account_id = $1", [id]);
  const jobs: string[] = [];
  const watched: string[] = [];
  const redis = { exists: async () => 0, zremrangebyscore: async () => 0, zrange: async () => [], get: async () => null, set: async () => 'OK', hget: async () => '1', hset: async () => 1 } as never;
  const w = new AccountWatcher(
    db.as.worker,
    { accountTxs: async (a: string, since: number) => { watched.push(a); return since ? [] : [{ hash: KNOWN, height: 1 }, { hash: MISSED, height: 2 }]; }, signers: async (h: string[]) => new Map(h.map((x) => [x, 'x.near'])) } as never,
    { add: async (_t: string, j: { tx_hash: string }) => void jobs.push(j.tx_hash) } as never, redis, { take: async () => true } as never, { batch: 5, maxCallsPerMinute: 40 }, log);
  expect(await w.rescan(id)).toBe(1);
  expect(jobs).toEqual([MISSED]);
  watched.length = 0;
  await w.tick();
  expect(watched).toContain(id);
});

test('deposit checks go round everyone waiting, not only the oldest', async () => {
  const id = await account();
  for (let i = 0; i < 5; i++) {
    await db.admin.query(
      `insert into ops.deposits(uid, account_id, origin_asset, deposit_address, amount_in, min_amount_out, quote, status, deadline)
       values ($1, $2, 'USDC_BASE', $3, '1', 1, '{}', 'AWAITING_DEPOSIT', now() + interval '1 hour')`, [id.split('.')[0], id, `addr-${i}`]);
  }
  const asked: string[] = [];
  const poller = new DepositPoller(db.as.worker, { status: async (a: string) => { asked.push(a); return { status: 'PENDING_DEPOSIT' }; } } as never, 'intents.near', log);
  for (let i = 0; i < 8; i++) await poller.pollBatch(2);
  expect(new Set(asked).size).toBe(5);
});
