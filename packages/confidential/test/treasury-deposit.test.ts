import { randomBytes, randomUUID } from 'node:crypto';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { BusinessTreasuryService, DepositTreasuryInbound } from '../src/business/treasury';
import { canonicalBusiness } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

let dbs: TwoDatabases;
let treasury: BusinessTreasuryService;
const now = () => 1_900_000_000;
const OWNER = 'uid-dep-owner';
const SETTLEMENT = `G${'S'.repeat(55)}`;
const caller: VerifiedCaller = { uid: OWNER, email: null, emailVerified: true, authTime: now() };

async function units(ref: string): Promise<bigint> {
  const { rows } = await dbs.liveAdmin.query(
    "select coalesce(max(b.posted - b.held), 0)::text as v from ledger.accounts a join ledger.balances b on b.account_id = a.id where a.domain = 'REAL' and a.ref = $1",
    [ref],
  );
  return BigInt(rows[0].v);
}

async function bindDeposit(businessId: string | null): Promise<string> {
  const id = randomUUID();
  const c = await dbs.liveAdmin.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('obiba.uid', $1, true)", [OWNER]);
    await c.query(
      `insert into ops.deposits(id, uid, origin_asset, deposit_address, amount_in, min_amount_out, quote, status, privacy_mode, destination_chain,
         destination_network, destination_address, requires_shielding, business_id)
       values ($1, $2, 'USDC_BASE', $3, '5000000', 10000000, '{}'::jsonb, 'AWAITING_DEPOSIT', 'public', 'stellar', 'stellar-testnet', $4, false, $5)`,
      [id, OWNER, '0x' + randomBytes(20).toString('hex'), SETTLEMENT, businessId],
    );
    await c.query('commit');
  } finally {
    c.release();
  }
  return id;
}

const settle = (id: string, tx: string, stroops: string) =>
  dbs.liveAdmin.query('select * from ops.credit_verified_stellar_public_deposit($1, $2, $3::numeric, 1, $4, $5)', [id, tx, stroops, SETTLEMENT, 'USDC:issuer']);

beforeAll(async () => {
  dbs = await startTwoDatabases();
  await dbs.liveAdmin.query("insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, 'Ama Owner', 'depowner', 'dep@example.com', '+233260000101')", [OWNER]);
  const team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  treasury = new BusinessTreasuryService(team, 50_000_000_000n);
}, 300_000);

afterAll(async () => {
  await dbs?.stop();
});

it('lands an on-chain deposit started from the Business Treasury in that treasury, once, and lets it pay out', async () => {
  const biz = await canonicalBusiness(dbs.liveAdmin, OWNER, 'Kova Audio');
  const personal = `pa:${randomUUID()}`;
  await dbs.liveAdmin.query(
    `insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
     values ($1, 'PUBLIC', 1, 'Main', 'ACTIVE', 'stellar', 'Stellar', 'USDC', 6, $2)`,
    [OWNER, personal],
  );
  const id = await bindDeposit(biz);
  const tx = randomBytes(32).toString('hex');
  expect((await settle(id, tx, '120000000')).rows[0]).toMatchObject({ credited: true, credited_amount: '12000000' });
  expect((await settle(id, tx, '120000000')).rows[0]).toMatchObject({ duplicate: true });
  expect(await units(personal)).toBe(0n);

  const inbound = new DepositTreasuryInbound(dbs.confidential, dbs.bridge, now);
  await Promise.allSettled([inbound.run(), inbound.run()]);
  await inbound.run();
  expect(await inbound.run()).toBe(0);
  expect((await dbs.liveAdmin.query('select state from ops.treasury_deposits where deposit_id = $1', [id])).rows[0].state).toBe('COMPLETED');

  const summary = await treasury.summary(caller, biz);
  expect(summary.availableUnits).toBe('12000000');
  const deposit = summary.transfers.filter((t) => t.kind === 'deposit_to_business');
  expect(deposit).toHaveLength(1);
  expect(deposit[0]).toMatchObject({ direction: 'in', state: 'completed', units: '12000000', sourceLabel: 'On-chain deposit', clientId: `deposit:${id}` });
  expect(await units(`treasury_deposit:${biz}`)).toBe(0n);
  expect(await units(`business_treasury:${biz}`)).toBe(12_000_000n);

  const out = await treasury.createTransfer(caller, biz, { kind: 'business_to_personal', units: '5000000', clientId: 'dep-payout-0001' });
  expect(out.state).toBe('completed');
  expect(await units(personal)).toBe(5_000_000n);
  expect(await units(`business_treasury:${biz}`)).toBe(7_000_000n);
});

it('keeps an unbound deposit in the Personal Account', async () => {
  const id = await bindDeposit(null);
  await settle(id, randomBytes(32).toString('hex'), '30000000');
  const ref = (await dbs.liveAdmin.query("select ledger_ref from identity.personal_accounts where uid = $1 and slot = 1 and account_type = 'PUBLIC'", [OWNER])).rows[0].ledger_ref;
  expect(await units(ref)).toBe(8_000_000n);
  expect(await new DepositTreasuryInbound(dbs.confidential, dbs.bridge, now).run()).toBe(0);
});
