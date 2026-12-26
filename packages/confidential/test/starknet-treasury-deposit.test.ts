import { randomUUID } from 'node:crypto';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { BusinessTreasuryService, DepositTreasuryInbound } from '../src/business/treasury';
import { canonicalBusiness } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

let dbs: TwoDatabases;
let treasury: BusinessTreasuryService;
const now = () => 1_900_000_000;
const OWNER = 'uid-sn-treasury-owner';
const CUSTODY = '0x' + '7'.repeat(63) + '1';
const NETWORK = 'starknet-sepolia';
const caller: VerifiedCaller = { uid: OWNER, email: null, emailVerified: true, authTime: now() };

let personalRef: string;
let personalAccountId: string;
let starknetAccountId: string;

async function units(ref: string): Promise<bigint> {
  const { rows } = await dbs.liveAdmin.query(
    `select coalesce(max(b.posted - b.held), 0)::text as v from ledger.accounts a
      join ledger.balances b on b.account_id = a.id where a.domain = 'REAL' and a.ref = $1`,
    [ref],
  );
  return BigInt(rows[0].v);
}

async function bindDeposit(businessId: string | null): Promise<string> {
  const { rows } = await dbs.liveAdmin.query(
    `insert into starknet.deposit_tracking (account_id, tx_hash, sender, mode, amount_units, status, business_id)
     values ($1, $2, '0x555', 'PUBLIC_ONLY', 300000000, 'COMPLETED', $3) returning id`,
    [starknetAccountId, '0x' + randomUUID().replace(/-/g, ''), businessId],
  );
  return rows[0].id as string;
}

async function drawInto(businessId: string | null, depositId: string | null, amount = 300_000_000n, txHash = '0xb' + randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 31), expected = 'CONFIRMED'): Promise<string> {
  const operationId = randomUUID();
  await dbs.liveAdmin.query(
    `insert into starknet.operations (id, account_id, owner_uid, account_class, idempotency_key, onchain_op_id, operation_type,
       asset_contract, public_amount_units, destination_address, call_payload, status, tx_hash)
     values ($1, $2, $3, 'PERSONAL', $4, $5, 'PUBLIC_TRANSFER', '0x4001', $6, $7, '[]'::jsonb, 'CONFIRMED', $8)`,
    [operationId, starknetAccountId, OWNER, 'network-draw:' + operationId, '0x' + operationId.replace(/-/g, ''),
      amount.toString(), CUSTODY, txHash],
  );
  const drawId = randomUUID();
  const c = await dbs.liveAdmin.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('obiba.uid', $1, true)", [OWNER]);
    const { rows } = await c.query('select * from ops.open_network_draw($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)', [
      drawId, starknetAccountId, operationId, amount.toString(), amount.toString(), CUSTODY, NETWORK,
      businessId ? null : personalAccountId, businessId, depositId,
    ]);
    expect(rows[0].status).toBe('OK');
    await c.query('commit');
  } finally {
    c.release();
  }
  const settled = await dbs.liveAdmin.query('select * from ops.settle_network_draws(10)');
  expect(settled.rows.some((row) => row.draw_id === drawId && row.state === expected)).toBe(true);
  return drawId;
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  await dbs.liveAdmin.query(
    "insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, 'Kofi Owner', 'snowner', 'sn@example.com', '+233260000202')",
    [OWNER],
  );
  personalRef = 'pa:' + randomUUID();
  personalAccountId = (
    await dbs.liveAdmin.query(
      `insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
       values ($1, 'PUBLIC', 1, 'Main', 'ACTIVE', 'stellar-testnet', 'Stellar', 'USDC', 6, $2) returning id`,
      [OWNER, personalRef],
    )
  ).rows[0].id;
  starknetAccountId = randomUUID();
  await dbs.liveAdmin.query(
    `insert into starknet.accounts (id, owner_uid, business_id, account_class, smart_account_address, stark_public_key,
       passkey_x, passkey_y, asset_contract, gateway_contract, ledger_contract, public_balance_units, status, gateway_admitted, can_receive, passkey_enabled)
     values ($1, $2, null, 'PERSONAL', $3, '0x0', '0x11', '0x12', '0x4001', '0x4002', '0x4003', 900000000, 'ACTIVE', true, true, true)`,
    [starknetAccountId, OWNER, '0x' + randomUUID().replace(/-/g, '')],
  );
  await dbs.liveAdmin.query(
    `insert into ops.starknet_funder_status (id, account, usdc_contract, network, usdc_units, strk_units, checked_at, updated_at)
     values (1, $1, '0x4001', $2, 1000000000, 5000000000000000, now(), now())
     on conflict (id) do update set checked_at = now()`,
    [CUSTODY, NETWORK],
  );
  await dbs.liveAdmin.query('insert into ops.network_draw_policy(id, enabled) values (1, true) on conflict (id) do update set enabled = true');
  const team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  treasury = new BusinessTreasuryService(team, 50_000_000_000n);
}, 300_000);

afterAll(async () => {
  await dbs?.stop();
});

it('lands a network deposit bound to a business in that treasury exactly once', async () => {
  const biz = await canonicalBusiness(dbs.liveAdmin, OWNER, 'Kova Audio');
  const depositId = await bindDeposit(biz);
  const drawId = await drawInto(biz, depositId);

  expect(await units(personalRef)).toBe(0n);
  expect(await units(`treasury_deposit:${biz}`)).toBe(300_000_000n);

  const inbound = new DepositTreasuryInbound(dbs.confidential, dbs.bridge, now);
  await Promise.allSettled([inbound.run(), inbound.run()]);
  await inbound.run();
  expect(await inbound.run()).toBe(0);
  expect((await dbs.liveAdmin.query('select state from ops.network_treasury_deposits where draw_id = $1', [drawId])).rows[0].state).toBe('COMPLETED');

  const summary = await treasury.summary(caller, biz);
  expect(summary.availableUnits).toBe('300000000');
  const deposits = summary.transfers.filter((t) => t.kind === 'deposit_to_business');
  expect(deposits).toHaveLength(1);
  expect(deposits[0]).toMatchObject({
    direction: 'in', state: 'completed', units: '300000000', sourceLabel: 'On-chain deposit', clientId: `deposit:${drawId}`,
  });
  expect(await units(`treasury_deposit:${biz}`)).toBe(0n);
  expect(await units(`business_treasury:${biz}`)).toBe(300_000_000n);

  const out = await treasury.createTransfer(caller, biz, { kind: 'business_to_personal', units: '120000000', clientId: 'sn-dep-payout-0001' });
  expect(out.state).toBe('completed');
  expect(await units(personalRef)).toBe(120_000_000n);
  expect(await units(`business_treasury:${biz}`)).toBe(180_000_000n);
});

it('keeps an unbound network deposit in the personal balance', async () => {
  const before = await units(personalRef);
  await drawInto(null, await bindDeposit(null), 200_000_000n);
  expect(await units(personalRef)).toBe(before + 200_000_000n);
  expect(await new DepositTreasuryInbound(dbs.confidential, dbs.bridge, now).run()).toBe(0);
});

it('refuses to bind a deposit to a business the owner cannot manage', async () => {
  await dbs.liveAdmin.query(
    "insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, 'Other Owner', 'snother', 'snother@example.com', '+233260000303')",
    ['uid-sn-other-owner'],
  );
  const other = await canonicalBusiness(dbs.liveAdmin, 'uid-sn-other-owner', 'Other Shop');
  await expect(bindDeposit(other)).rejects.toThrow(/deposit_business_forbidden/);
});

it('sends a move that reuses a counted transaction to review without blocking the others', async () => {
  const tx = '0xc' + 'd'.repeat(62);
  const before = await units(personalRef);
  await drawInto(null, null, 1_000_000n, tx);
  const reused = await drawInto(null, null, 1_000_000n, tx, 'REVIEW');
  await drawInto(null, null, 1_000_000n);
  expect((await dbs.liveAdmin.query('select state, failure_code from ops.network_draws where draw_id = $1', [reused])).rows[0]).toEqual({
    state: 'REVIEW', failure_code: 'chain_tx_already_claimed',
  });
  expect((await units(personalRef)) - before).toBe(2_000_000n);
});
