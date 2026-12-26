import { Keypair } from '@stellar/stellar-sdk';
import { randomUUID } from 'node:crypto';
import { MemorySink } from '../src/alerts';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { NO_PROVER, Payroll } from '../src/business/payroll';
import { Recipients } from '../src/business/recipients';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { BusinessTreasuryService } from '../src/business/treasury';
import { canonicalBusiness } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const OWNER = 'uid-move-owner';
const FUNDER = Keypair.random().publicKey();
const CUSTODY = '0x7771';
const clock = 1_900_000_000;
const now = () => clock;
const owner: VerifiedCaller = { uid: OWNER, email: null, emailVerified: true, authTime: clock };

let dbs: TwoDatabases;
let team: Team;
let treasury: BusinessTreasuryService;
let payroll: Payroll;
let recipients: Recipients;
let canonical: string;
let business: string;

const live = (sql: string, args: unknown[] = []) => dbs.liveAdmin.query(sql, args);
const ledger = async () => (await live(`select coalesce(sum(b.posted - b.held), 0)::text as v from ledger.accounts a join ledger.balances b on b.account_id = a.id
  where a.domain = 'REAL' and a.ref in ('business_treasury:' || $1, 'business_treasury_personal:' || $1)`, [canonical])).rows[0].v;
const mirror = async () => (await dbs.confidential.query('select available_units::text as available, reserved_units::text as reserved from business_treasury_accounts where business_id = $1', [business])).rows[0];

async function setUp(units: string, stellar = '0') {
  canonical = await canonicalBusiness(dbs.liveAdmin, OWNER, 'Move Fees Ltd ' + randomUUID().slice(0, 6), []);
  business = (await team.provision(owner, canonical)).id;
  const id = async (kind: string, ref: string) => (await live("select ledger.ensure_account('REAL', $1, $2, 'USDC') as id", [kind, ref])).rows[0].id;
  await live("select ledger.post_real_journal($1, 'DEPOSIT', $2::jsonb, '{}'::jsonb)", ['test_fund:' + randomUUID(), JSON.stringify([
    { account_id: await id('EXTERNAL', 'external:test'), amount: '-' + units, currency: 'USDC' },
    { account_id: await id('TREASURY', 'business_treasury_personal:' + canonical), amount: units, currency: 'USDC' }])]);
  await dbs.confidential.query(`insert into business_treasury_accounts (business_id, available_units, reserved_units, updated_at) values ($1, $2, 0, to_timestamp($3))
    on conflict (business_id) do update set available_units = excluded.available_units`, [business, units, clock]);
  await live("select ops.record_stellar_funder_status($1, $2, $3, 1000000000, null, 0)", [FUNDER, 'USDC:' + FUNDER, stellar]);
}

async function approvedRun(salary: string) {
  const wallet = Keypair.random().publicKey();
  const [employee] = await recipients.save(owner, canonical, [{ name: 'Stellar Contractor', wallet, network: 'stellar-testnet', asset: 'USDC' }], true);
  const prepared = await payroll.prepare(owner, business, '2030-03', [{ employeeId: employee!, units: salary + '0', expectedAccount: wallet }] as never, true, undefined, 'public');
  const { rows } = await dbs.confidential.query('select state from payroll_runs where id = $1', [prepared.runId]);
  if (rows[0].state === 'pending_approval') await payroll.decide(owner, business, prepared.runId, 'APPROVED', prepared.instructionHash, true);
  return prepared.runId;
}

async function start(runId: string) {
  expect(await payroll.execute(runId)).toBe('executing');
  await payroll.reconcile();
  return (await live('select payout_id from ops.payroll_payouts where run_id = $1', [runId])).rows[0]?.payout_id as string | undefined;
}

const tx = () => (randomUUID() + randomUUID()).replace(/-/g, '');
async function arrive(payout: string, fee: string) {
  const { id } = (await live('select id from ops.withdrawal_consolidations where withdrawal_id = $1', [payout])).rows[0];
  for (const [from, to, evidence] of [['START', 'BURN', {}], ['BURN', 'ATTEST', { burnTx: '0x' + tx().slice(1) }], ['ATTEST', 'MINT', { fee }]] as const) {
    expect((await live('select ops.advance_consolidation($1, $2, null, $3, null, $4::jsonb) as ok', [id, from, to, JSON.stringify(evidence)])).rows[0].ok).toBe(true);
  }
  expect((await live('select ops.settle_consolidation($1, $2) as s', [id, tx()])).rows[0].s).toBe('OK');
}
async function pay(payout: string) {
  const hash = tx();
  expect((await live("select ops.sign_stellar_withdrawal($1, $2, 'e', now()) as s", [payout, hash])).rows[0].s).toBe('OK');
  expect((await live('select ops.complete_stellar_withdrawal($1, $2, 1, 100) as s', [payout, hash])).rows[0].s).toBe('OK');
}
async function agrees(units: string) {
  expect(await ledger()).toBe(units);
  expect(await mirror()).toEqual({ available: units, reserved: '0' });
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  treasury = new BusinessTreasuryService(team, 50_000_000_000n);
  recipients = new Recipients(team, true);
  payroll = new Payroll(team, null as never, NO_PROVER, new MemorySink(), { now, token: 'C' + 'A'.repeat(55), batchSize: 8, maxUnits: 100_000_000_000n, funding: 'treasury' } as never);
  await live("insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, 'Owner', 'moveowner', 'moveowner@example.com', '+233249990001')", [OWNER]);
  for (const table of ['stellar_withdrawal_policy', 'starknet_withdrawal_policy']) {
    await live(`insert into ops.${table}(id, enabled, min_units, max_units, daily_units, funder_reserve_units, status_max_age_seconds) values (1, true, 1000000, 500000000, 5000000000, 0, 600)
      on conflict (id) do update set enabled = true, daily_units = 5000000000, funder_reserve_units = 0, status_max_age_seconds = 600`);
  }
  await live('update ops.consolidation_policy set daily_units = 5000000000');
  await live("select ops.record_starknet_funder_status($1, '0x4001', 'starknet-sepolia', 500000000, 1)", [CUSTODY]);
  await live("select ops.record_return_move_status('starknet-sepolia', 'stellar-testnet', $1, 14, true)", [CUSTODY]);
}, 240_000);

afterAll(async () => { await dbs?.stop(); });

it('charges a payroll exactly the fee that was spent and gives the rest back', async () => {
  await setUp('20000000');
  const run = await approvedRun('5000000');
  expect(await mirror()).toEqual({ available: '14985000', reserved: '5015000' });
  const payout = (await start(run))!;
  await arrive(payout, '7000');
  await pay(payout);
  await payroll.reconcile();
  await agrees('14993000');
});

it('charges no fee when Stellar already holds the money', async () => {
  await setUp('20000000', '50000000');
  const payout = (await start(await approvedRun('5000000')))!;
  expect((await live('select 1 from ops.withdrawal_consolidations where withdrawal_id = $1', [payout])).rowCount).toBe(0);
  await pay(payout);
  await payroll.reconcile();
  await agrees('15000000');
});

it('returns the salary and its fee when the move never started', async () => {
  await setUp('20000000');
  const payout = (await start(await approvedRun('5000000')))!;
  await live("select ops.stop_consolidation(id, 'route_unavailable', false) from ops.withdrawal_consolidations where withdrawal_id = $1", [payout]);
  await payroll.reconcile();
  await agrees('20000000');
});

it('keeps only the spent fee when the payment fails after the move', async () => {
  await setUp('20000000');
  const payout = (await start(await approvedRun('5000000')))!;
  await arrive(payout, '7000');
  await live("select ops.fail_stellar_withdrawal($1, 'no_trustline')", [payout]);
  await payroll.reconcile();
  await agrees('19993000');
});

it('still pays a business that holds exactly the salary', async () => {
  await setUp('5000000', '50000000');
  const payout = (await start(await approvedRun('5000000')))!;
  await pay(payout);
  await payroll.reconcile();
  await agrees('0');
});

it('waits, without a surprise charge, when no fee was approved and Stellar runs short after approval', async () => {
  await setUp('5000000', '50000000');
  const run = await approvedRun('5000000');
  await live("select ops.record_stellar_funder_status($1, $2, 0, 1000000000, null, 0)", [FUNDER, 'USDC:' + FUNDER]);
  expect(await start(run)).toBeUndefined();
  expect((await dbs.confidential.query('select stage from payroll_items where run_id = $1', [run])).rows[0].stage).toBe('waiting');
  expect(await ledger()).toBe('5000000');
});

it('settles a payroll reserved before fee ceilings were stored', async () => {
  await setUp('20000000', '50000000');
  const run = await approvedRun('5000000');
  await dbs.confidential.query('update payroll_items set fee_ceiling_units = null where run_id = $1', [run]);
  await dbs.confidential.query('update payroll_runs set reserved_units = 5000000 where id = $1', [run]);
  await dbs.confidential.query('update business_treasury_accounts set available_units = 15000000, reserved_units = 5000000 where business_id = $1', [business]);
  const payout = (await start(run))!;
  await pay(payout);
  await payroll.reconcile();
  await agrees('15000000');
});

it('charges a Treasury transfer the same way', async () => {
  await setUp('20000000');
  const sent = await treasury.createTransfer(owner, canonical, { kind: 'business_to_external', units: '5000000', clientId: 'move-fee-0001', network: 'stellar-testnet', destinationAddress: Keypair.random().publicKey() });
  expect(sent).toMatchObject({ state: 'processing', maxFeeUnits: '15000' });
  await arrive(sent.id, '7000');
  await pay(sent.id);
  await treasury.settleProcessingTransfers(20, 0);
  const after = (await dbs.confidential.query('select state, fee_units::text as "feeUnits" from business_treasury_transfers where id = $1', [sent.id])).rows[0];
  expect(after).toMatchObject({ state: 'completed', feeUnits: '7000' });
  await agrees('14993000');
});

it('refuses a payroll that cannot cover the fee it needs, before anything is reserved', async () => {
  await setUp('5000000');
  await expect(approvedRun('5000000')).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
  await agrees('5000000');
});

it('pays an exact balance when no fee is needed', async () => {
  await setUp('5000000', '50000000');
  const payout = (await start(await approvedRun('5000000')))!;
  await pay(payout);
  await payroll.reconcile();
  await agrees('0');
});

it('keeps both ledgers equal when Base is paid from Starknet', async () => {
  await live("select ops.record_forward_status('base-sepolia', 14, 60957)");
  await setUp('20000000');
  const wallet = '0x23e31eca3dc65f8d74589a8e2ce6786785943df3';
  const [employee] = await recipients.save(owner, canonical, [{ name: 'Base Contractor', wallet, network: 'base-sepolia', asset: 'USDC' }], true);
  const prepared = await payroll.prepare(owner, business, '2030-04', [{ employeeId: employee!, units: '50000000', expectedAccount: wallet }] as never, true, undefined, 'public');
  const { rows } = await dbs.confidential.query('select state from payroll_runs where id = $1', [prepared.runId]);
  if (rows[0].state === 'pending_approval') await payroll.decide(owner, business, prepared.runId, 'APPROVED', prepared.instructionHash, true);
  const payout = (await start(prepared.runId))!;
  const burn = '0x' + tx().slice(1);
  expect((await live("select ops.advance_forwarded_payout($1, 'QUEUED', 'SIGNED') as ok", [payout])).rows[0].ok).toBe(true);
  expect((await live("select ops.advance_forwarded_payout($1, 'SIGNED', 'SUBMITTED', $2) as ok", [payout, burn])).rows[0].ok).toBe(true);
  expect((await live('select ops.complete_forwarded_payout($1, $2, $3, 4999999) as s', [payout, burn, '0x' + tx()])).rows[0].s).toBe('SHORT');
  expect((await live('select ops.complete_forwarded_payout($1, $2, $3, 5000000) as s', [payout, burn, '0x' + tx()])).rows[0].s).toBe('OK');
  await payroll.reconcile();
  const fee = BigInt((await live('select actual_fee_units::text as f from ops.payroll_payouts where payout_id = $1', [payout])).rows[0].f);
  expect(fee > 0n && fee < 200_000n).toBe(true);
  await agrees((15_000_000n - fee).toString());
});
