import { randomBytes } from 'node:crypto';
import { CommerceProceeds, CommerceTreasuryInbound } from '../src/business/treasury';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const OWNER = 'uid-cp-owner';
const PAYER = 'uid-cp-payer';
const BUSINESS = 'd4d4d4d4d4d4d4d4d4d4d4d4';
const PAYER_REF = 'pa:cp-payer-0001';
let dbs: TwoDatabases;
let payerAccount: string;
let clock = 1_960_000_000;
let n = 0;

async function asUser<T>(uid: string, sql: string, params: unknown[]): Promise<T> {
  const c = await dbs.liveAdmin.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('obiba.uid', $1, true)", [uid]);
    const r = await c.query(sql, params);
    await c.query('commit');
    return r.rows[0] as T;
  } catch (error) {
    await c.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}

const hex = () => randomBytes(12).toString('hex');
const units = async (ref: string) =>
  BigInt((await dbs.liveAdmin.query('select coalesce(max(b.posted - b.held), 0)::text as p from ledger.accounts a join ledger.balances b on b.account_id = a.id where a.ref = $1', [ref])).rows[0].p);
const desk = async () =>
  (await dbs.confidential.query('select t.available_units::text as a, t.reserved_units::text as r from business_treasury_accounts t join businesses b on b.id = t.business_id where b.canonical_id = $1', [BUSINESS])).rows[0] ?? null;

async function paid(usdc: number): Promise<string> {
  const checkout = hex();
  n += 1;
  await asUser(OWNER, "select ops.create_checkout($1, $2, $3, $4, null, '[]'::jsonb, 10.00, 11.86, $5, now() + interval '1 hour', null)", [
    BUSINESS,
    checkout,
    `CPTST${'ABCDEFGHJK'[n % 10]}`,
    `CP-${n}`,
    String(usdc),
  ]);
  const payment = hex();
  const out = await asUser<{ s: string }>(PAYER, 'select ops.pay_checkout_from_account($1, $2, $3, $4, $5, 100, 600, $6) as s', [
    checkout,
    payment,
    `OB-${n.toString(16).padStart(4, '0').toUpperCase()}-AAAA`,
    payerAccount,
    'Payer',
    String(usdc),
  ]);
  expect(out.s).toBe('OK');
  await dbs.liveAdmin.query("update ops.checkout_payments set release_at = now() - interval '1 second' where payment_id = $1", [payment]);
  return payment;
}

const refund = (payment: string, amount: string) =>
  asUser<{ s: string }>(OWNER, "select ops.refund_checkout_payment($1, $2, $3, 'customer_request', 0) as s", [hex(), payment, amount]).then((r) => r.s);

beforeAll(async () => {
  dbs = await startTwoDatabases();
  for (const [uid, handle, phone] of [[OWNER, 'cpowner', '+233260000011'], [PAYER, 'cppayer', '+233260000012']]) {
    await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164, account_name) values ($1, $2, $2, $3, $4, $2)', [uid, handle, `${handle}@example.com`, phone]);
    await dbs.liveAdmin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [`${handle}.obibajk.near`, uid]);
  }
  await dbs.liveAdmin.query(
    `insert into ops.businesses(business_id, owner_uid, owner_account, name, legal_name, category, city, support_email, prefix)
     values ($1, $2, 'cpowner.obibajk.near', 'Kumasi Shop', 'Kumasi Shop Ltd', 'Retail', 'Kumasi', 'help@kumasi.test', 'KS')`,
    [BUSINESS, OWNER],
  );
  await dbs.liveAdmin.query("insert into ops.business_members(business_id, uid, role, added_by) values ($1, $2, 'admin', $2)", [BUSINESS, OWNER]);
  payerAccount = (
    await dbs.liveAdmin.query(
      `insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
       values ($1, 'PUBLIC', 1, 'Main', 'ACTIVE', 'stellar', 'Stellar', 'USDC', 6, $2) returning id`,
      [PAYER, PAYER_REF],
    )
  ).rows[0].id;
  const wallet = await dbs.liveAdmin.query("select ledger.ensure_account('REAL', 'WALLET', $1, 'USDC') as id", [PAYER_REF]);
  const src = await dbs.liveAdmin.query("select ledger.ensure_account('REAL', 'CLEARING', 'test_source', 'USDC') as id");
  await dbs.liveAdmin.query("select ledger.post_real_journal('cp_seed', 'TEST', $1::jsonb, '{}'::jsonb)", [
    JSON.stringify([{ account_id: wallet.rows[0].id, amount: '20000000', currency: 'USDC' }, { account_id: src.rows[0].id, amount: '-20000000', currency: 'USDC' }]),
  ]);
}, 300_000);

afterAll(async () => {
  await dbs?.stop();
});

test('released proceeds reach the Business Treasury once and both ledgers agree', async () => {
  const payment = await paid(840_000);
  const proceeds = new CommerceProceeds(dbs.confidential, dbs.bridge, () => clock);
  const inbound = new CommerceTreasuryInbound(dbs.confidential, dbs.bridge, () => clock);
  expect(await proceeds.release()).toBe(1);
  expect(await proceeds.release()).toBe(0);
  expect(await inbound.run()).toBe(1);
  expect(await inbound.run()).toBe(0);
  expect(await desk()).toEqual({ a: '831600', r: '0' });
  expect(await units(`business_treasury:${BUSINESS}`)).toBe(831_600n);
  expect(await units(`commerce:${BUSINESS}`)).toBe(0n);
  const p = (await dbs.liveAdmin.query('select release_state, released_units::text from ops.checkout_payments where payment_id = $1', [payment])).rows[0];
  expect(p).toEqual({ release_state: 'RELEASED', released_units: '831600' });
});

test('a refund after release is paid from the Treasury exactly once', async () => {
  const payment = (await dbs.liveAdmin.query("select payment_id from ops.checkout_payments where business_id = $1 and release_state = 'RELEASED' order by created_at limit 1", [BUSINESS])).rows[0].payment_id;
  const before = await units(PAYER_REF);
  expect(await refund(payment, '5.00')).toBe('PENDING');
  const proceeds = new CommerceProceeds(dbs.confidential, dbs.bridge, () => clock);
  expect(await proceeds.refunds()).toBe(1);
  expect(await proceeds.refunds()).toBe(0);
  expect(await units(PAYER_REF)).toBe(before + 420_000n);
  expect(await desk()).toEqual({ a: String(831_600 - 415_800), r: '0' });
  expect(await units(`business_treasury:${BUSINESS}`)).toBe(831_600n - 415_800n);
  const r = (await dbs.liveAdmin.query("select state, treasury_transfer_id from ops.checkout_refunds where payment_id = $1 and source = 'TREASURY'", [payment])).rows[0];
  expect(r.state).toBe('COMPLETED');
  const t = (await dbs.confidential.query('select kind, direction, units::text, state from business_treasury_transfers where id = $1', [r.treasury_transfer_id])).rows[0];
  expect(t).toEqual({ kind: 'checkout_refund', direction: 'out', units: '415800', state: 'completed' });
});

test('a refund larger than the Treasury fails without touching either ledger', async () => {
  const payment = await paid(5_000_000);
  const proceeds = new CommerceProceeds(dbs.confidential, dbs.bridge, () => clock);
  await proceeds.release();
  await new CommerceTreasuryInbound(dbs.confidential, dbs.bridge, () => clock).run();
  await dbs.confidential.query(
    'update business_treasury_accounts set available_units = 1000 from businesses b where b.id = business_treasury_accounts.business_id and b.canonical_id = $1',
    [BUSINESS],
  );
  const payerBefore = await units(PAYER_REF);
  expect(await refund(payment, '10.00')).toBe('PENDING');
  expect(await proceeds.refunds()).toBe(0);
  expect(await desk()).toEqual({ a: '1000', r: '0' });
  expect(await units(PAYER_REF)).toBe(payerBefore);
  const r = (await dbs.liveAdmin.query("select state, failure from ops.checkout_refunds where payment_id = $1 and source = 'TREASURY'", [payment])).rows[0];
  expect(r).toEqual({ state: 'FAILED', failure: 'treasury_low' });
});

test('a crash after the ledger refund but before the Treasury closes settles once', async () => {
  await dbs.confidential.query(
    'update business_treasury_accounts set available_units = 10000000 from businesses b where b.id = business_treasury_accounts.business_id and b.canonical_id = $1',
    [BUSINESS],
  );
  const payment = await paid(1_000_000);
  const proceeds = new CommerceProceeds(dbs.confidential, dbs.bridge, () => clock);
  await proceeds.release();
  await new CommerceTreasuryInbound(dbs.confidential, dbs.bridge, () => clock).run();
  expect(await refund(payment, '10.00')).toBe('PENDING');
  const pending = (await dbs.bridge.query('select * from bridge.pending_treasury_refunds(10)')).rows[0];
  const internals = proceeds as unknown as { hold: (r: unknown) => Promise<{ id: string }>; complete: (a: string, b: string) => Promise<string> };
  const held = await internals.hold.call(proceeds, pending);
  expect(await internals.complete.call(proceeds, pending.refund_id, held.id)).toBe('OK');
  expect((await desk())!.r).toBe('990000');
  const payerAfterCrash = await units(PAYER_REF);
  clock += 120;
  expect(await proceeds.refunds()).toBe(1);
  expect(await desk()).toEqual({ a: String(10_000_000 + 990_000 - 990_000), r: '0' });
  expect(await units(PAYER_REF)).toBe(payerAfterCrash);
});
