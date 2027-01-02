import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDb, type Harness } from './harness';

jest.setTimeout(90_000);
const sql = (f: string) => readFileSync(join(__dirname, '../migrations', f), 'utf8');
const UID = 'uid-fees-00001';
const ACCOUNT = 'u-fees000001.obibajk.near';
const USDC = 'nep141:usdc.near';
const withFee = { quoteRequest: { originAsset: USDC, appFees: [{ recipient: 'fees.near', fee: 100 }] }, quote: {} };
let db: Harness;
let n = 0;

beforeAll(async () => {
  db = await startDb();
  await db.admin.query("insert into identity.users(uid, display_name, email, merchant) values ($1, 'Fee Payer', 'f@example.com', true)", [UID]);
  await db.admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [ACCOUNT, UID]);
  await db.admin.query("insert into ops.savings_earn_signers(uid, public_key, signer_id) values ($1, $2, $3)", [UID, `ed25519:${'A'.repeat(44)}`, 'a'.repeat(64)]);
});
afterAll(() => db?.stop());

const charge = async (source: string, id: string) => (await db.as.ops.query('select kind, rail, asset, base_units::text as base, bps, fee_units::text as fee, state from ops.fee_charges where source = $1 and source_id = $2', [source, id])).rows;

async function withdrawal(units: string, quote: object, destination = 'USDC_BASE'): Promise<string> {
  const op = (++n).toString(16).padStart(32, '0');
  const deposit = n.toString(16).padStart(64, '0');
  await db.admin.query("insert into ops.prepared_ops(op_id, uid, account_id, kind, receiver, amount, expires_at_ns, canonical, needs_guardian, status) values ($1, $2, $3, 'Transfer', $4, $5, 9999999999999999999, '{}', false, 'PREPARED')", [op, UID, ACCOUNT, deposit, units]);
  return (await db.admin.query<{ id: string }>("insert into ops.withdrawals(uid, account_id, op_id, destination, recipient, deposit_address, amount_in, amount_out, min_amount_out, quote, status) values ($1, $2, $3, $4, 'someone.near', $5, $6, '1', '1', $7, 'PREPARED') returning id", [UID, ACCOUNT, op, destination, deposit, units, JSON.stringify(quote)])).rows[0]!.id;
}
const to = (id: string, status: string) => db.as.worker.query('update ops.withdrawals set status = $2 where id = $1', [id, status]);

test('a withdrawal earns its fee once, only when the money arrived', async () => {
  const id = await withdrawal('50000000', withFee);
  expect(await charge('withdrawal', id)).toEqual([{ kind: 'WITHDRAWAL', rail: 'INTENTS', asset: USDC, base: '50000000', bps: 100, fee: '500000', state: 'PENDING' }]);
  for (const s of ['SUBMITTED', 'SENT', 'PROCESSING', 'VERIFYING', 'REVIEW_REQUIRED']) {
    await to(id, s);
    expect((await charge('withdrawal', id))[0]).toMatchObject({ state: 'PENDING' });
  }
  await to(id, 'COMPLETED');
  await to(id, 'COMPLETED');
  const rows = await charge('withdrawal', id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ state: 'EARNED', fee: '500000' });
});

test.each(['FAILED', 'REFUNDED'])('a withdrawal that ends %s earns nothing', async (end) => {
  const id = await withdrawal('50000000', withFee);
  await to(id, end);
  expect((await charge('withdrawal', id))[0]).toMatchObject({ state: 'VOID' });
});

test('the provider\'s own fee is never counted as Obiba revenue', async () => {
  const provider = { recipient: '5880ad2b362620fadf759cbceb1cd5737ce8c6ed7fb8e9942881e6731f9247dd', fee: 20 };
  const both = await withdrawal('50000000', { quoteRequest: { originAsset: USDC, appFees: [provider, { recipient: 'fees.near', fee: 100 }] } });
  expect(await charge('withdrawal', both)).toMatchObject([{ bps: 100, fee: '500000' }]);
  const only = await withdrawal('50000000', { quoteRequest: { originAsset: USDC, appFees: [provider] } });
  expect(await charge('withdrawal', only)).toEqual([]);
});

test('rounds like the provider, and quotes without a fee record none', async () => {
  const tiny = await withdrawal('199', withFee);
  expect((await charge('withdrawal', tiny))[0]).toMatchObject({ fee: '2' });
  const treasury = await withdrawal('50000000', { quoteRequest: { originAsset: USDC, appFees: [] } }, 'TREASURY');
  await to(treasury, 'COMPLETED');
  expect(await charge('withdrawal', treasury)).toEqual([]);
});

async function confidential(verb: string, quote: object): Promise<string> {
  const id = randomUUID();
  await db.admin.query("update ops.savings_earn_operations set state = 'EXPIRED' where state not in ('CONFIRMED', 'FAILED', 'EXPIRED', 'SUPERSEDED')");
  await db.admin.query(
    `insert into ops.savings_earn_operations(id, uid, request_key, verb, state, origin_key, origin_asset_id, destination_asset_id, amount_units, quoted_out_units, min_out_units, decimals, recipient_address, refund_address, deposit_address, signed_quote_json, requested_deadline, quote_deadline)
     values ($1, $2, $3, $4, 'AWAITING_AUTHORIZATION', 'BALANCE', $5, 'x', '20000000', '1', '1', 6, 'r', 'r', 'd', $6, now(), now())`,
    [id, UID, randomUUID(), verb, USDC, JSON.stringify(quote)],
  );
  return id;
}

test('a confidential withdrawal is charged once; Earn, adding, sending and moving are never charged', async () => {
  const id = await confidential('WITHDRAW', withFee);
  await db.admin.query("update ops.savings_earn_operations set state = 'SUBMITTED' where id = $1", [id]);
  expect((await charge('confidential', id))[0]).toMatchObject({ state: 'PENDING', fee: '200000' });
  await db.admin.query("update ops.savings_earn_operations set state = 'CONFIRMED' where id = $1", [id]);
  expect(await charge('confidential', id)).toMatchObject([{ state: 'EARNED', fee: '200000' }]);
  const failed = await confidential('WITHDRAW', withFee);
  await db.admin.query("update ops.savings_earn_operations set state = 'FAILED' where id = $1", [failed]);
  expect((await charge('confidential', failed))[0]).toMatchObject({ state: 'VOID' });
  for (const verb of ['ADD', 'EARN_ON', 'EARN_OFF', 'MOVE']) {
    const free = await confidential(verb, withFee);
    await db.admin.query("update ops.savings_earn_operations set state = 'CONFIRMED' where id = $1", [free]);
    expect(await charge('confidential', free)).toEqual([]);
  }
});

test('a business payment records what the contract kept, and nothing until it is paid', async () => {
  const id = 'ab'.repeat(16);
  await db.admin.query("insert into ops.invoices(invoice_id, merchant_uid, merchant_account, token, amount, fee_bps, expires_at_ns, signature, status) values ($1, $2, $3, 'usdc.near', 199, 100, 9999999999999999999, 'sig', 'OPEN')", [id, UID, ACCOUNT]);
  await db.admin.query("update ops.invoices set status = 'PAYING' where invoice_id = $1", [id]);
  expect(await charge('invoice', id)).toEqual([]);
  await db.admin.query(`update ops.invoices set status = 'PAID', paid_event = '{"fee":"1"}' where invoice_id = $1`, [id]);
  await db.admin.query("update ops.invoices set status = 'PAID' where invoice_id = $1", [id]);
  expect(await charge('invoice', id)).toEqual([{ kind: 'BUSINESS_COLLECTION', rail: 'CONTRACT', asset: 'usdc.near', base: '199', bps: 100, fee: '1', state: 'EARNED' }]);
});

test('a fee change needs two different admins, is logged, and applies only to new payments', async () => {
  const old = await withdrawal('10000', withFee);
  const propose = async (bps: number, who: string) => (await db.as.ops.query<{ id: string }>("select ops.propose_fee_change('WITHDRAWAL', $1, 'Lower the fee', $2) as id", [bps, who])).rows[0]!.id;
  const decide = async (id: string, yes: boolean, who: string) => (await db.as.ops.query<{ s: string }>('select ops.decide_fee_change($1, $2, $3) as s', [id, yes, who])).rows[0]!.s;
  const now = async () => (await db.as.app.query<{ b: number }>("select ops.fee_bps('WITHDRAWAL') as b")).rows[0]!.b;
  await expect(propose(100, 'a@x.com')).rejects.toThrow('FEE_UNCHANGED');
  await expect(propose(301, 'a@x.com')).rejects.toThrow();
  const id = await propose(75, 'a@x.com');
  await expect(propose(50, 'b@x.com')).rejects.toThrow(/one_open/);
  expect(await decide(id, true, 'A@x.com')).toBe('SAME_PERSON');
  expect(await now()).toBe(100);
  const both = await Promise.all([decide(id, true, 'b@x.com'), decide(id, true, 'c@x.com')]);
  expect(both.sort()).toEqual(['ALREADY_DECIDED', 'OK']);
  expect(await now()).toBe(75);
  expect((await charge('withdrawal', old))[0]).toMatchObject({ bps: 100 });
  const rejected = await propose(0, 'a@x.com');
  expect(await decide(rejected, false, 'a@x.com')).toBe('OK');
  expect(await now()).toBe(75);
  const log = (await db.admin.query("select action, outcome from audit.log where action like 'fee.%' order by id")).rows;
  expect(log).toEqual([{ action: 'fee.propose', outcome: 'ALLOWED' }, { action: 'fee.approve', outcome: 'DENIED' }, { action: 'fee.approve', outcome: 'ALLOWED' }, { action: 'fee.propose', outcome: 'ALLOWED' }, { action: 'fee.reject', outcome: 'ALLOWED' }]);
});

test('nobody can edit policies or revenue directly, and only staff can change fees', async () => {
  await expect(db.as.ops.query("insert into ops.fee_policies(kind, bps, reason, proposed_by, approved_by) values ('WITHDRAWAL', 1, 'xxx', 'a', 'b')")).rejects.toThrow(/permission denied/);
  await expect(db.as.ops.query("update ops.fee_charges set state = 'EARNED'")).rejects.toThrow(/permission denied/);
  await expect(db.as.app.query("select ops.propose_fee_change('WITHDRAWAL', 1, 'xxx', 'a')")).rejects.toThrow(/permission denied/);
  await expect(db.as.app.query("select ops.settle_fee('withdrawal', 'x', true)")).rejects.toThrow(/permission denied/);
  await expect(db.as.worker.query("select ops.open_intents_fee('withdrawal', 'x', 'u', 1, '{}')")).rejects.toThrow(/permission denied/);
  await expect(db.admin.query('update ops.fee_policies set bps = 0')).rejects.toThrow('FEE_POLICY_IS_APPEND_ONLY');
});

test('can be removed and added again', async () => {
  await db.admin.query(sql('0149_fee_engine.rollback.sql'));
  expect((await db.admin.query("select to_regclass('ops.fee_charges') as t")).rows[0].t).toBeNull();
  await db.as.migrator.query(sql('0149_fee_engine.sql'));
  const id = await withdrawal('100', withFee);
  expect(await charge('withdrawal', id)).toHaveLength(1);
});
