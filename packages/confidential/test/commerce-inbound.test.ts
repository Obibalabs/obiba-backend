import { CommerceTreasuryInbound } from '../src/business/treasury';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const OWNER = 'uid-ci-owner';
const BUSINESS = 'c3c3c3c3c3c3c3c3c3c3c3c3';
let dbs: TwoDatabases;
let clock = 1_960_000_000;

async function asUser<T>(uid: string, sql: string, params: unknown[]): Promise<T> {
  const c = await dbs.liveAdmin.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('obiba.uid', $1, true)", [uid]);
    const r = await c.query(sql, params);
    await c.query('commit');
    return r.rows[0] as T;
  } finally {
    c.release();
  }
}

const units = async (ref: string) =>
  BigInt((await dbs.liveAdmin.query("select coalesce(max(b.posted), 0)::text as p from ledger.accounts a join ledger.balances b on b.account_id = a.id where a.ref = $1", [ref])).rows[0].p);
const treasury = async () =>
  (await dbs.confidential.query('select t.available_units::text as a from business_treasury_accounts t join businesses b on b.id = t.business_id where b.canonical_id = $1', [BUSINESS])).rows[0]?.a ?? null;

beforeAll(async () => {
  dbs = await startTwoDatabases();
  await dbs.liveAdmin.query("insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, 'Ama Owner', 'ciowner', 'ci@example.com', '+233260000001')", [OWNER]);
  await dbs.liveAdmin.query("insert into chain.accounts(account_id, uid, status) values ('u-ciowner001.obibajk.near', $1, 'active')", [OWNER]);
  await dbs.liveAdmin.query(
    `insert into ops.businesses(business_id, owner_uid, owner_account, name, legal_name, category, city, support_email, prefix)
     values ($1, $2, 'u-ciowner001.obibajk.near', 'Kova Audio', 'Kova Audio Ltd', 'Retail', 'Accra', 'help@kova.test', 'KA')`,
    [BUSINESS, OWNER],
  );
  await dbs.liveAdmin.query("insert into ops.business_members(business_id, uid, role, added_by) values ($1, $2, 'admin', $2)", [BUSINESS, OWNER]);
  const biz = await dbs.liveAdmin.query("select ledger.ensure_account('REAL', 'WALLET', $1, 'USDC') as id", [`commerce:${BUSINESS}`]);
  const src = await dbs.liveAdmin.query("select ledger.ensure_account('REAL', 'CLEARING', 'test_source', 'USDC') as id");
  await dbs.liveAdmin.query("select ledger.post_real_journal('ci_seed', 'TEST', $1::jsonb, '{}'::jsonb)", [
    JSON.stringify([{ account_id: biz.rows[0].id, amount: '5000000', currency: 'USDC' }, { account_id: src.rows[0].id, amount: '-5000000', currency: 'USDC' }]),
  ]);
}, 300_000);

afterAll(async () => {
  await dbs?.stop();
});

test('a pending payout reaches the Business Treasury once and both ledgers agree', async () => {
  const out = await asUser<{ status: string; payout_id: string }>(OWNER, "select * from ops.payout_commerce('aaaaaaaaaaaaaaaaaaaaaaaa', $1, 'ci-client-0000001', 3000000)", [BUSINESS]);
  expect(out.status).toBe('OK');
  expect(await units(`commerce:${BUSINESS}`)).toBe(2_000_000n);
  expect(await units(`treasury_inbound:${BUSINESS}`)).toBe(3_000_000n);
  expect(await treasury()).toBeNull();

  const inbound = new CommerceTreasuryInbound(dbs.confidential, dbs.bridge, () => clock);
  expect(await inbound.run()).toBe(1);
  expect(await inbound.run()).toBe(0);
  expect(await treasury()).toBe('3000000');
  expect(await units(`treasury_inbound:${BUSINESS}`)).toBe(0n);
  expect(await units(`business_treasury:${BUSINESS}`)).toBe(3_000_000n);
  const row = (await dbs.liveAdmin.query("select state, treasury_transfer_id from ops.commerce_payouts where payout_id = 'aaaaaaaaaaaaaaaaaaaaaaaa'")).rows[0];
  expect(row.state).toBe('COMPLETED');
  const transfer = (await dbs.confidential.query('select kind, direction, units::text, state, client_id from business_treasury_transfers where id = $1', [row.treasury_transfer_id])).rows[0];
  expect(transfer).toEqual({ kind: 'commerce_to_business', direction: 'in', units: '3000000', state: 'completed', client_id: 'commerce:aaaaaaaaaaaaaaaaaaaaaaaa' });
  const treasuryIn = (await dbs.confidential.query("select coalesce(sum(t.units), 0)::text as s from business_treasury_transfers t join businesses b on b.id = t.business_id where b.canonical_id = $1 and t.kind = 'commerce_to_business'", [BUSINESS])).rows[0].s;
  expect(BigInt(treasuryIn)).toBe(await units(`business_treasury:${BUSINESS}`));
});

test('a crash after the treasury credit but before confirmation does not credit twice', async () => {
  await asUser(OWNER, "select * from ops.payout_commerce('bbbbbbbbbbbbbbbbbbbbbbbb', $1, 'ci-client-0000002', 1000000)", [BUSINESS]);
  const inbound = new CommerceTreasuryInbound(dbs.confidential, dbs.bridge, () => clock);
  const credit = (inbound as unknown as { credit: (r: unknown) => Promise<string> }).credit.bind(inbound);
  const pending = (await dbs.bridge.query('select * from bridge.pending_commerce_payouts(10)')).rows[0];
  const first = await credit(pending);
  expect(await treasury()).toBe('4000000');
  expect(await inbound.run()).toBe(1);
  expect(await treasury()).toBe('4000000');
  const row = (await dbs.liveAdmin.query("select state, treasury_transfer_id from ops.commerce_payouts where payout_id = 'bbbbbbbbbbbbbbbbbbbbbbbb'")).rows[0];
  expect(row).toEqual({ state: 'COMPLETED', treasury_transfer_id: first });
  expect(await units(`business_treasury:${BUSINESS}`)).toBe(4_000_000n);
});
