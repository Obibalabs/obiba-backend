import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import pino from 'pino';
import { CONSOLIDATION_NETWORKS, SettlementError, type SettlementVerifiers } from '@obiba/intents';
import { EVENT_KEYS, selectorFor } from '@obiba/starknet-service';
import { StarknetWithdrawalWorker, submissionRefused } from '../src/starknet-withdrawals';
import { StellarWithdrawals } from '../src/stellar-withdrawals';
import { WithdrawalOrderWorker } from '../src/withdrawal-orders';
import { ApprovalMissing } from '../src/consolidation-chain';
import { realBusiness } from '../../../packages/starknet/test/business-fixture';
import { WithdrawalConsolidations } from '../src/consolidations';

const PG_URL = process.env.STARKNET_PG_TEST_URL;
const describePg = PG_URL ? describe : describe.skip;
const log = pino({ level: 'silent' });
const STELLAR_FUNDER = 'GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR';
const DEPOSIT = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ';
const CUSTODY = '0x7771';
const POOL = '0x9001';
const TOKEN = '0x4001';
const RECIPIENT = '0x0' + '5'.repeat(63);
const EVM = '0x1111111111111111111111111111111111111111';
const REAL_MESSAGE = '0x000000010000001b0000001941edb414d3d139b1b2b8e05b7865ce739bd853e26d954e6cae5b6e4ba2473c4ada6f9ee0786c812344d82817ef19b648b4af120f8bd10bf658e6b99eacff24b804bdde1e09a4b09a2f95d893d94a967b7717eb85a3f6deca8c080ee01fbc33700000000000000000000000000000000000000000000000000000000000000000000003e8000007d0000000015045cd5ec0729a768fd5ad02505852df4f028dce830e5ac52209ba48483b2f0100fc4d75e0b09aa2fed66fd5d5a310eb9a354df752ce27b796d0fe37d39cc384000000000000000000000000000000000000000000000000000000000007a120944bf37c260b450bed4ec583a855de93f8b6d2bcdb833f067cc0ca8563414b40000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';
const hex = () => '0x1' + randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 30);

describePg('Withdrawal orders', () => {
  const admin = new Pool({ connectionString: PG_URL });
  const app = new Pool({ connectionString: PG_URL, options: '-c role=obiba_app' });
  const work = new Pool({ connectionString: PG_URL, options: '-c role=obiba_worker' });
  const payroll = new Pool({ connectionString: PG_URL, options: '-c role=obiba_confidential_bridge' });
  let uid: string;
  let main: string;
  let ledgerRef: string;
  let starknet: string;
  let accountAddress: string;
  const receipts = new Map<string, unknown>();
  const reader = { getTransactionReceipt: async (tx: string) => (receipts.get(tx) ?? null) as never };

  const asUser = async <T>(run: (c: PoolClient) => Promise<T>, as = uid): Promise<T> => {
    const c = await app.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('obiba.uid', $1, true)", [as]);
      const out = await run(c);
      await c.query('commit');
      return out;
    } catch (err) {
      await c.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  };

  const paid = (tx: string, from: string, to: string, units: bigint, over: Record<string, unknown> = {}) =>
    receipts.set(tx, {
      blockNumber: 900, finalityStatus: 'ACCEPTED_ON_L2', executionStatus: 'SUCCEEDED',
      events: [{ fromAddress: TOKEN, keys: [EVENT_KEYS.Transfer, from, to], data: ['0x' + units.toString(16), '0x0'] }], ...over,
    });

  const fund = async (units: bigint, ref = ledgerRef) => {
    const id = async (kind: string, ref: string) =>
      (await admin.query<{ id: string }>("select ledger.ensure_account('REAL', $1, $2, 'USDC') as id", [kind, ref])).rows[0]!.id;
    await admin.query("select ledger.post_real_journal($1, 'DEPOSIT', $2::jsonb, '{}'::jsonb)", ['test_fund:' + randomUUID(), JSON.stringify([
      { account_id: await id('EXTERNAL', 'external:test'), amount: (-units).toString(), currency: 'USDC' },
      { account_id: await id('WALLET', ref), amount: units.toString(), currency: 'USDC' },
    ])]);
  };

  const wallet = async () => (await admin.query<{ posted: string; held: string }>(
    `select coalesce(sum(b.posted), 0)::text as posted, coalesce(sum(b.held), 0)::text as held from ledger.accounts a
       join ledger.balances b on b.account_id = a.id where a.domain = 'REAL' and a.ref = $1 and a.currency = 'USDC'`, [ledgerRef])).rows[0]!;

  const networkUnits = async () => (await admin.query<{ v: string }>('select public_balance_units::text as v from starknet.accounts where id = $1', [starknet])).rows[0]!.v;

  const starknetTarget = { key: 'USDC_STARKNET_DIRECT', symbol: 'USDC', networkName: 'Starknet Sepolia', decimals: 6, assetId: null, token: TOKEN, issuer: null, native: false };
  const evmTarget = { key: 'USDC_BASE_SEPOLIA', symbol: 'USDC', networkName: 'Base Sepolia', decimals: 6, assetId: 'nep141:base-test', token: '0x' + '3'.repeat(40), issuer: null, native: false, confirmations: 6 };

  const open = async (over: Record<string, unknown> = {}) => {
    const order = {
      order_id: randomUUID(), client_ref: randomUUID().replace(/-/g, ''), source_kind: 'PUBLIC', source_account_id: main, provider_id: null,
      execution: 'LEDGER_PAYOUT', payout_rail: 'starknet_direct', source_network: 'starknet-sepolia', amount: '5000000', network: 'starknet-sepolia',
      recipient: RECIPIENT, memo: null, custody_address: null, expected_out: '5000000', min_out: '5000000', target: starknetTarget, ...over,
    };
    const row = await asUser(async (c) => (await c.query<{ status: string; withdrawal: Record<string, unknown> | null }>(
      'select * from ops.open_withdrawal_order($1::jsonb)', [JSON.stringify(order)])).rows[0]!);
    return { ...row, order };
  };
  const routed = (over: Record<string, unknown> = {}) => open({ payout_rail: 'intents', source_network: 'stellar-testnet', network: 'base-sepolia', recipient: EVM,
    target: evmTarget, expected_out: '4990000', min_out: '4940100', ...over });
  const savings = (over: Record<string, unknown> = {}) => open({ source_kind: 'SAVINGS', provider_id: 'starknet-strk20', execution: 'SAVINGS_DIRECT', payout_rail: null, ...over });

  const state = async (id: unknown) => (await admin.query<{ state: string; failure: string | null; source_tx: string | null; destination_tx: string | null; received: string | null }>(
    'select state, failure, source_tx, destination_tx, received from ops.withdrawal_orders where order_id = $1', [id])).rows[0]!;
  const payout = async (id: unknown) => (await admin.query('select * from ops.personal_withdrawals where order_id = $1', [id])).rows[0]!;

  const publicOperation = async (units: bigint, recipient = RECIPIENT) => {
    const id = randomUUID();
    await admin.query(`insert into starknet.operations (id, account_id, owner_uid, account_class, idempotency_key, onchain_op_id, operation_type,
        asset_contract, public_amount_units, destination_address, call_payload, status)
      values ($1, $2, $3, 'PERSONAL', $4, $5, 'PUBLIC_TRANSFER', $6, $7, $8, '[]'::jsonb, 'QUEUED')`,
      [id, starknet, uid, 'withdrawal:' + id, '0x' + id.replace(/-/g, ''), TOKEN, units.toString(), recipient]);
    return id;
  };
  const relayed = (id: string, status: string, tx: string | null) =>
    admin.query('update starknet.operations set status = $2, tx_hash = $3, block_number = 900 where id = $1', [id, status, tx]);
  const strk20 = async (orderId: unknown, units: bigint, destination: string) => {
    const id = randomUUID();
    await admin.query(`insert into starknet.strk20_operations (id, account_id, request_key, direction, amount_units, max_gas_fee, max_pool_fee, reservation_expires_at, destination_address)
      values ($1, $2, $3, 'WITHDRAW', $4, 0, 0, now() + interval '10 minutes', $5)`, [id, starknet, orderId, units.toString(), destination.replace(/^0x0+/, '0x')]);
    return id;
  };
  const bind = (orderId: unknown, operation: string) => asUser(async (c) =>
    (await c.query<{ s: string }>('select ops.bind_withdrawal_savings_operation($1, $2) as s', [orderId, operation])).rows[0]!.s);
  const starknetPublic = async () => BigInt((await admin.query<{ posted: string }>(
    `select coalesce(sum(b.posted), 0)::text as posted from ledger.accounts a join ledger.balances b on b.account_id = a.id
      where a.domain = 'REAL' and a.currency = 'USDC' and a.ref = $1`, ['starknet:' + starknet])).rows[0]!.posted);
  const strk20Confirmed = (id: string, tx: string) => admin.query(
    `update starknet.strk20_operations set state = 'RECONCILED', transaction_hash = $2, submission_nonce = '0x1', proof_block_number = 1, proof_block_hash = '0x1',
       l2_confirmed_at = now(), l2_confirmed_block = 900 where id = $1`, [id, tx]);

  const quote = (over: Record<string, unknown> = {}) => ({ amountOut: '4990000', minAmountOut: '4940100', depositAddress: DEPOSIT, depositMemo: '1234', deadline: new Date(Date.now() + 3_600_000).toISOString(), ...over });
  const worker = (router: jest.Mock | null = null) => new WithdrawalOrderWorker(work, log, {
    starknetReaders: [reader, reader], starknetToken: TOKEN, poolAddress: POOL, router: router ? { quoteRoute: router } : null, originAsset: 'nep141:stellar-usdc', paused: async () => false,
  });

  beforeEach(async () => {
    uid = 'uid-wd-' + randomUUID().slice(0, 8);
    ledgerRef = 'pa:' + randomUUID();
    starknet = randomUUID();
    accountAddress = '0x1' + randomUUID().replace(/-/g, '');
    receipts.clear();
    await admin.query('update ops.withdrawal_orders set withdrawal_id = null');
    await admin.query('delete from ops.withdrawal_consolidations');
    await admin.query('delete from ops.personal_withdrawals');
    await admin.query('delete from ops.withdrawal_orders');
    await admin.query('delete from ops.consolidation_status');
    await admin.query('update ops.consolidation_policy set enabled = true, daily_units = 5000000000');
    for (const table of ['stellar_withdrawal_policy', 'starknet_withdrawal_policy']) {
      await admin.query(`insert into ops.${table}(id, enabled, min_units, max_units, daily_units, funder_reserve_units, status_max_age_seconds)
        values (1, true, 1000000, 500000000, 5000000000, 0, 600) on conflict (id) do update set enabled = true, min_units = 1000000, max_units = 500000000,
        daily_units = 5000000000, funder_reserve_units = 0, status_max_age_seconds = 600`);
    }
    await admin.query(`insert into ops.starknet_funder_status (id, account, usdc_contract, network, usdc_units, strk_units, checked_at, updated_at)
      values (1, $1, $2, 'starknet-sepolia', 1000000000, 5000000000000000, now(), now()) on conflict (id) do update set account = excluded.account, usdc_units = excluded.usdc_units, checked_at = now()`, [CUSTODY, TOKEN]);
    await admin.query(`insert into ops.stellar_funder_status (id, account, asset, usdc_units, route_asset, route_usdc_units, native_stroops, checked_at)
      values (1, $1, $2, 1000000000, $2, 1000000000, 1000000000, now()) on conflict (id) do update set account = excluded.account, usdc_units = excluded.usdc_units,
      route_asset = excluded.route_asset, route_usdc_units = excluded.route_usdc_units, checked_at = now()`, [STELLAR_FUNDER, 'USDC:' + STELLAR_FUNDER]);
    await admin.query("insert into identity.users (uid, display_name, phone_e164, email) values ($1, 'Withdraw Tester', $2, $3)",
      [uid, '+2332' + Math.floor(Math.random() * 1e8).toString().padStart(8, '0'), uid + '@example.test']);
    main = (await admin.query<{ id: string }>(`insert into identity.personal_accounts (uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
      values ($1, 'PUBLIC', 1, 'Main', 'ACTIVE', 'stellar-testnet', 'Stellar', 'USDC', 6, $2) returning id`, [uid, ledgerRef])).rows[0]!.id;
    await admin.query(`insert into starknet.accounts (id, owner_uid, business_id, account_class, smart_account_address, stark_public_key, passkey_x, passkey_y, asset_contract,
        gateway_contract, ledger_contract, public_balance_units, status, gateway_admitted, can_receive, passkey_enabled)
      values ($1, $2, null, 'PERSONAL', $3, '0x0', '0x11', '0x12', $4, '0x4002', '0x4003', 30000000, 'ACTIVE', true, true, true)`, [starknet, uid, accountAddress, TOKEN]);
  });

  afterAll(async () => {
    await Promise.all([admin.end(), app.end(), work.end(), payroll.end()]);
  });

  test('a public same-network withdrawal leaves the account once and completes only on a matching receipt', async () => {
    await fund(30_000_000n, 'starknet:' + starknet);
    const operation = await publicOperation(5_000_000n);
    const opened = await open({ execution: 'ACCOUNT_TRANSFER', payout_rail: null, starknet_account_id: starknet, starknet_operation_id: operation });
    expect(opened).toMatchObject({ status: 'OK', withdrawal: { state: 'SOURCE_PENDING' } });
    const id = opened.order.order_id;
    const tx = hex();
    await relayed(operation, 'CONFIRMED', tx);
    await worker().run();
    expect((await state(id)).state).toBe('SOURCE_PENDING');
    paid(tx, accountAddress, RECIPIENT, 5_000_000n);
    await Promise.all([worker().run(), worker().run()]);
    await worker().run();
    expect(await state(id)).toMatchObject({ state: 'COMPLETED', destination_tx: tx, received: '5' });
    expect(await networkUnits()).toBe('25000000');
    expect((await admin.query('select count(*)::int as n from ledger.journals where op_ref = $1', ['withdrawal_order_source:' + id])).rows[0].n).toBe(1);
  });

  test('Savings money is confirmed from its own receipt without waiting for the Savings sync', async () => {
    const { order } = await savings();
    const operation = await strk20(order.order_id, 5_000_000n, RECIPIENT);
    expect(await bind(order.order_id, operation)).toBe('OK');
    const tx = hex();
    await admin.query(`update starknet.strk20_operations set state = 'SUBMITTED', transaction_hash = $2, submission_nonce = '0x1',
      proof_block_number = 1, proof_block_hash = '0x1' where id = $1`, [operation, tx]);
    await worker().run();
    expect((await state(order.order_id)).state).toBe('SOURCE_PENDING');
    paid(tx, POOL, '0x6666', 5_000_000n);
    await worker().run();
    expect((await state(order.order_id)).state).toBe('SOURCE_PENDING');
    paid(tx, POOL, RECIPIENT, 5_000_000n);
    await worker().run();
    expect(await state(order.order_id)).toMatchObject({ state: 'COMPLETED', destination_tx: tx, received: '5' });
  });

  test('the relay can read the withdrawals and deposits it has to finish when postgres owns the tables', async () => {
    const row = await combined();
    const [stellar] = partsOf(row);
    await relay(stellar);
    const c = await admin.connect();
    try {
      await c.query('begin');
      await c.query("do $$ begin if not exists (select 1 from pg_roles where rolname = 'obiba_migrator') then create role obiba_migrator; end if; end $$");
      await c.query('grant usage, create on schema ops, bridge to obiba_migrator');
      await c.query('grant select on ops.personal_account_transfers to obiba_migrator');
      await c.query('alter function bridge.open_confidential_withdrawals(integer) owner to obiba_migrator');
      await c.query('drop policy if exists bridge_read on ops.withdrawal_orders');
      await c.query('drop policy if exists bridge_read on ops.network_treasury_deposits');
      await c.query('drop policy if exists bridge_complete on ops.network_treasury_deposits');
      await c.query('revoke all on ops.withdrawal_orders from obiba_migrator');
      await c.query('savepoint before');
      await c.query('set local role obiba_confidential_bridge');
      await expect(c.query('select * from bridge.open_confidential_withdrawals(20)')).rejects.toThrow('permission denied');
      await c.query('rollback to savepoint before');
      await c.query(readFileSync(join(__dirname, '../../../packages/db/migrations/0115_bridge_reads_withdrawals_and_deposits.sql'), 'utf8'));
      await c.query('set local role obiba_confidential_bridge');
      const { rows } = await c.query<{ transfer_id: string }>('select transfer_id from bridge.open_confidential_withdrawals(20)');
      expect(rows).toHaveLength(1);
    } finally {
      await c.query('rollback');
      c.release();
    }
  });

  test('a receipt that pays someone else goes to review and never completes', async () => {
    const operation = await publicOperation(5_000_000n);
    const { order } = await open({ execution: 'ACCOUNT_TRANSFER', payout_rail: null, starknet_account_id: starknet, starknet_operation_id: operation });
    const tx = hex();
    await relayed(operation, 'CONFIRMED', tx);
    paid(tx, accountAddress, '0x6666', 5_000_000n);
    await worker().run();
    expect(await state(order.order_id)).toMatchObject({ state: 'REVIEW', failure: 'outcome_unknown', destination_tx: null });
  });

  test('a reverted transfer fails and leaves the balance alone', async () => {
    const operation = await publicOperation(5_000_000n);
    const { order } = await open({ execution: 'ACCOUNT_TRANSFER', payout_rail: null, starknet_account_id: starknet, starknet_operation_id: operation });
    await relayed(operation, 'REVERTED', hex());
    await worker().run();
    expect((await state(order.order_id)).state).toBe('FAILED');
    expect(await networkUnits()).toBe('30000000');
  });

  test('an operation for another recipient or amount cannot back an order', async () => {
    const wrong = await publicOperation(5_000_000n, '0x1234');
    expect((await open({ execution: 'ACCOUNT_TRANSFER', payout_rail: null, starknet_account_id: starknet, starknet_operation_id: wrong })).status).toBe('INVALID');
    const small = await publicOperation(4_000_000n);
    expect((await open({ execution: 'ACCOUNT_TRANSFER', payout_rail: null, starknet_account_id: starknet, starknet_operation_id: small })).status).toBe('INVALID');
  });

  test('money already leaving on-chain cannot be withdrawn twice', async () => {
    const first = await publicOperation(20_000_000n);
    expect((await open({ execution: 'ACCOUNT_TRANSFER', payout_rail: null, amount: '20000000', expected_out: '20000000', min_out: '20000000', starknet_account_id: starknet, starknet_operation_id: first })).status).toBe('OK');
    const second = await publicOperation(20_000_000n);
    expect((await open({ execution: 'ACCOUNT_TRANSFER', payout_rail: null, amount: '20000000', expected_out: '20000000', min_out: '20000000', starknet_account_id: starknet, starknet_operation_id: second })).status).toBe('INSUFFICIENT_FUNDS');
  });

  test('a repeated request returns the same withdrawal and holds the money once', async () => {
    await fund(20_000_000n);
    const client_ref = randomUUID().replace(/-/g, '');
    const results = await Promise.all([open({ client_ref }), open({ client_ref }), open({ client_ref })]);
    expect(results.map((r) => r.status)).toEqual(['OK', 'OK', 'OK']);
    expect(new Set(results.map((r) => r.withdrawal!.orderId)).size).toBe(1);
    expect(await wallet()).toEqual({ posted: '20000000', held: '5000000' });
    expect((await open({ client_ref, amount: '6000000', expected_out: '6000000', min_out: '6000000' })).status).toBe('CONFLICT');
  });

  test('a payout refused for lack of funds leaves no order and no hold', async () => {
    await fund(1_000_000n);
    expect((await open()).status).toBe('INSUFFICIENT_FUNDS');
    expect((await admin.query('select count(*)::int as n from ops.withdrawal_orders where uid = $1', [uid])).rows[0].n).toBe(0);
    expect(await wallet()).toEqual({ posted: '1000000', held: '0' });
  });

  const payoutChain = (over: Record<string, unknown> = {}) => ({
    funderAddress: CUSTODY, usdcContract: TOKEN, network: 'starknet-sepolia', funderBalances: async () => ({ usdcUnits: 1_000_000_000n, strkUnits: 5_000_000_000_000_000n }),
    isRecipientContractDeployed: async () => true, sendUsdc: jest.fn(async () => ({ txHash: hex() })), txStatus: async () => ({ state: 'pending' as const, blockNumber: null }), ...over,
  });

  test('a payout whose send times out is reviewed, not sent again', async () => {
    await fund(20_000_000n);
    const { order } = await open();
    const sendUsdc = jest.fn(async () => { throw new Error('request timed out'); });
    const w = new StarknetWithdrawalWorker(work, payoutChain({ sendUsdc }) as never, log, { paused: async () => false });
    await w.run();
    await w.run();
    expect(sendUsdc).toHaveBeenCalledTimes(1);
    expect(await state(order.order_id)).toMatchObject({ state: 'REVIEW', failure: 'outcome_unknown' });
    expect(await wallet()).toEqual({ posted: '20000000', held: '5000000' });
  });

  test('a payout the node refused is retried safely', async () => {
    await fund(20_000_000n);
    const { order } = await open();
    const sendUsdc = jest.fn().mockRejectedValueOnce(new Error('Invalid transaction nonce')).mockResolvedValue({ txHash: hex() });
    const w = new StarknetWithdrawalWorker(work, payoutChain({ sendUsdc }) as never, log, { paused: async () => false });
    await w.run();
    await w.run();
    await w.run();
    expect(sendUsdc).toHaveBeenCalledTimes(2);
    expect((await state(order.order_id)).state).toBe('PAYING_OUT');
  });

  test('only definite refusals count as refused', () => {
    expect(submissionRefused(new Error('Invalid transaction nonce'))).toBe(true);
    for (const message of ['fetch failed', 'request timed out', 'socket hang up', 'insufficient response before timeout', 'something odd']) expect(submissionRefused(new Error(message))).toBe(false);
  });

  test('confidential money goes straight to the wallet and is not added to the public balance', async () => {
    const { order } = await savings();
    const operation = await strk20(order.order_id, 5_000_000n, RECIPIENT);
    expect(await bind(order.order_id, operation)).toBe('OK');
    const tx = hex();
    await strk20Confirmed(operation, tx);
    paid(tx, POOL, RECIPIENT, 5_000_000n);
    await worker().run();
    await worker().run();
    expect(await state(order.order_id)).toMatchObject({ state: 'COMPLETED', destination_tx: tx });
    expect(await wallet()).toEqual({ posted: '0', held: '0' });
    expect(await networkUnits()).toBe('30000000');
  });

  test('a savings operation for a different wallet or amount cannot be bound', async () => {
    const { order } = await savings();
    expect(await bind(order.order_id, await strk20(order.order_id, 5_000_000n, '0x1234'))).not.toBe('OK');
    await admin.query('delete from starknet.strk20_operations where account_id = $1', [starknet]);
    const other = await savings();
    expect(await bind(other.order.order_id, await strk20(other.order.order_id, 4_000_000n, RECIPIENT))).not.toBe('OK');
    expect((await state(order.order_id)).state).toBe('AWAITING_AUTHORIZATION');
  });

  const routedSavings = async () => {
    const { order } = await routed({ source_kind: 'SAVINGS', provider_id: 'starknet-strk20', execution: 'SAVINGS_ROUTED', source_network: 'starknet-sepolia', custody_address: CUSTODY });
    const operation = await strk20(order.order_id, 5_000_000n, CUSTODY);
    expect(await bind(order.order_id, operation)).toBe('OK');
    const tx = hex();
    await strk20Confirmed(operation, tx);
    paid(tx, POOL, CUSTODY, 5_000_000n);
    return order.order_id;
  };

  test('a routed confidential withdrawal is not complete when only the source has settled', async () => {
    const id = await routedSavings();
    const router = jest.fn(async () => quote());
    await worker(router).run();
    expect((await state(id)).state).toBe('PAYING_OUT');
    expect(await wallet()).toEqual({ posted: '5000000', held: '5000000' });
    expect(await payout(id)).toMatchObject({ quote_pending: false, destination: DEPOSIT, memo_id: '1234' });
    expect(router.mock.calls.map(([q]: any) => [q.dry, q.recipientAddress, q.refundAddress])).toEqual([[true, EVM, STELLAR_FUNDER], [false, EVM, STELLAR_FUNDER]]);
  });

  test('a routed confidential withdrawal whose route is gone stays in the public balance', async () => {
    const id = await routedSavings();
    await worker(jest.fn(async () => quote({ amountOut: '4000000', minAmountOut: '3960000' }))).run();
    expect(await state(id)).toMatchObject({ state: 'RETURNED', failure: 'price_moved' });
    expect(await wallet()).toEqual({ posted: '5000000', held: '0' });
  });

  const combined = async (over: Record<string, unknown> = {}, parts?: Array<Record<string, unknown>>) => {
    const order = {
      order_id: randomUUID(), client_ref: randomUUID().replace(/-/g, ''), source_account_id: main, execution: 'COMBINED', payout_rail: 'intents',
      source_network: 'stellar-testnet', amount: '8510000', network: 'base-sepolia', recipient: EVM, memo: null, target: evmTarget,
      expected_out: '8490000', min_out: '8400000', ...over,
    };
    const list = parts ?? [
      { provider_id: 'stellar-confidential', source_network: 'stellar-testnet', amount: '6510000', custody_address: STELLAR_FUNDER },
      { provider_id: 'starknet-strk20', source_network: 'starknet-sepolia', amount: '2000000', custody_address: CUSTODY },
    ];
    return asUser(async (c) => (await c.query<{ status: string; withdrawal: any }>(
      'select * from ops.open_combined_withdrawal($1::jsonb, $2::jsonb)', [JSON.stringify(order), JSON.stringify(list)])).rows[0]!).then((row) => ({ ...row, order, list }));
  };
  const relay = (id: string) => asUser(async (c) => (await c.query<{ s: string }>('select ops.bind_withdrawal_relay($1, $2) as s', [id, 'relay-' + id])).rows[0]!.s);
  const confirm = async (id: string, tx: string) => (await work.query<{ s: string }>('select ops.confirm_withdrawal_source($1, $2) as s', [id, tx])).rows[0]!.s;
  const failPart = async (id: string, review = false) => (await work.query<{ s: string }>('select ops.fail_withdrawal_source($1, $2, $3) as s', [id, 'source_failed', review])).rows[0]!.s;
  const plain = () => (randomUUID() + randomUUID()).replace(/-/g, '');
  const partsOf = (row: { withdrawal: any }) => row.withdrawal.sources.map((s: any) => s.orderId) as [string, string];
  const payouts = async () => (await admin.query('select order_id, amount::text as amount, destination from ops.personal_withdrawals where uid = $1', [uid])).rows;

  test('two confidential sources become one payment of the full amount', async () => {
    const row = await combined();
    expect(row.status).toBe('OK');
    const [stellar, strk] = partsOf(row);
    expect(row.withdrawal.sources.map((s: any) => [s.providerId, s.amount, s.state])).toEqual([
      ['stellar-confidential', '6510000', 'AWAITING_AUTHORIZATION'], ['starknet-strk20', '2000000', 'AWAITING_AUTHORIZATION']]);
    expect(await relay(stellar)).toBe('OK');
    expect((await state(row.order.order_id)).state).toBe('AWAITING_AUTHORIZATION');
    const operation = await strk20(strk, 2_000_000n, CUSTODY);
    expect(await bind(strk, operation)).toBe('OK');
    expect((await state(row.order.order_id)).state).toBe('SOURCE_PENDING');

    const tx = plain();
    expect(await confirm(stellar, tx)).toBe('COLLECTED');
    expect(await confirm(stellar, tx)).toBe('COLLECTED');
    expect((await state(row.order.order_id)).state).toBe('SOURCE_PENDING');
    expect(await wallet()).toEqual({ posted: '6510000', held: '6510000' });
    expect(await payouts()).toEqual([]);

    const strkTx = hex();
    await strk20Confirmed(operation, strkTx);
    paid(strkTx, POOL, CUSTODY, 2_000_000n);
    const router = jest.fn(async () => quote({ amountOut: '8490000', minAmountOut: '8400000' }));
    await worker(router).run();
    expect((await state(row.order.order_id)).state).toBe('PAYING_OUT');
    expect(await payouts()).toEqual([{ order_id: row.order.order_id, amount: '8510000', destination: DEPOSIT }]);
    expect(router.mock.calls.map(([q]: any) => [q.dry, q.amount, q.recipientAddress])).toEqual([[true, '85100000', EVM], [false, '85100000', EVM]]);
    expect(await wallet()).toEqual({ posted: '8510000', held: '8510000' });

    const mine = await asUser(async (c) => (await c.query<{ w: any }>('select w from ops.my_withdrawal_orders(10) as w')).rows.map((r) => r.w));
    expect(mine.map((w) => w.orderId)).toEqual([row.order.order_id]);
    expect(mine[0].sources.map((s: any) => s.state)).toEqual(['COLLECTED', 'COLLECTED']);
  });

  test('a failed source never completes the withdrawal and keeps what already moved', async () => {
    const row = await combined();
    const [stellar, strk] = partsOf(row);
    await relay(stellar);
    await bind(strk, await strk20(strk, 2_000_000n, CUSTODY));
    expect(await confirm(stellar, plain())).toBe('COLLECTED');
    expect(await failPart(strk)).toBe('OK');
    expect(await state(row.order.order_id)).toMatchObject({ state: 'RETURNED', failure: 'source_failed', destination_tx: null });
    expect(await wallet()).toEqual({ posted: '6510000', held: '0' });
    expect(await payouts()).toEqual([]);
  });

  test('a source that fails first stops the rest and waits for the one already moving', async () => {
    const row = await combined();
    const [stellar, strk] = partsOf(row);
    await relay(stellar);
    const cancelled = await asUser(async (c) => (await c.query<{ s: string }>('select ops.cancel_withdrawal_order($1) as s', [row.order.order_id])).rows[0]!.s);
    expect(cancelled).toBe('OK');
    expect((await state(strk)).state).toBe('EXPIRED');
    expect((await state(row.order.order_id)).state).toBe('SOURCE_PENDING');
    expect(await confirm(stellar, plain())).toBe('COLLECTED');
    expect((await state(row.order.order_id)).state).toBe('RETURNED');
    expect(await wallet()).toEqual({ posted: '6510000', held: '0' });
  });

  test('an unknown source outcome is never reported as settled', async () => {
    const row = await combined();
    const [stellar, strk] = partsOf(row);
    await relay(stellar);
    await bind(strk, await strk20(strk, 2_000_000n, CUSTODY));
    await failPart(strk, true);
    await confirm(stellar, plain());
    expect(await state(row.order.order_id)).toMatchObject({ state: 'REVIEW', failure: 'outcome_unknown' });
    expect(await wallet()).toEqual({ posted: '6510000', held: '0' });
  });

  test('sources confirming at the same moment still pay out once', async () => {
    const row = await combined();
    const [stellar, strk] = partsOf(row);
    await relay(stellar);
    await bind(strk, await strk20(strk, 2_000_000n, CUSTODY));
    expect(await Promise.all([confirm(stellar, plain()), confirm(strk, hex())])).toEqual(['COLLECTED', 'COLLECTED']);
    expect((await payouts()).map((p) => p.amount)).toEqual(['8510000']);
    expect((await state(row.order.order_id)).state).toBe('PAYING_OUT');
  });

  test('a combined withdrawal nobody authorizes expires without moving money', async () => {
    const row = await combined();
    await admin.query("update ops.withdrawal_orders set created_at = now() - interval '16 minutes' where uid = $1", [uid]);
    await worker().run();
    expect((await state(row.order.order_id)).state).toBe('EXPIRED');
    expect(await wallet()).toEqual({ posted: '0', held: '0' });
  });

  test('a combined withdrawal is refused when its parts do not add up, repeat a source or exceed the room', async () => {
    const [a, b] = (await combined()).list as [any, any];
    expect((await combined({}, [a, { ...b, amount: '1000000' }])).status).toBe('INVALID');
    expect((await combined({ amount: '13020000' }, [a, a])).status).toBe('INVALID');
    expect((await combined({ amount: '6510000' }, [a])).status).toBe('INVALID');
    await admin.query('update ops.stellar_withdrawal_policy set max_units = 8000000');
    expect((await combined()).status).toBe('ABOVE_MAXIMUM');
  });

  test('repeating a combined request returns the first one and another person cannot touch its parts', async () => {
    const first = await combined();
    const again = await combined({ client_ref: first.order.client_ref });
    expect(again).toMatchObject({ status: 'OK', withdrawal: { orderId: first.order.order_id } });
    expect((await combined({ client_ref: first.order.client_ref, recipient: '0x' + '2'.repeat(40) })).status).toBe('CONFLICT');
    const [stellar] = partsOf(first);
    const other = await asUser(async (c) => (await c.query<{ s: string }>('select ops.bind_withdrawal_relay($1, $2) as s', [stellar, 'relay-other-person'])).rows[0]!.s, 'uid-someone-else');
    expect(other).toBe('NOT_FOUND');
  });

  test('a quote below the accepted minimum releases the hold', async () => {
    await fund(20_000_000n);
    const { order } = await routed();
    await worker(jest.fn(async () => quote({ amountOut: '4940000', minAmountOut: '4900000' }))).run();
    expect(await state(order.order_id)).toMatchObject({ state: 'FAILED', failure: 'price_moved' });
    expect(await wallet()).toEqual({ posted: '20000000', held: '0' });
  });

  test('a routing outage waits instead of failing', async () => {
    await fund(20_000_000n);
    const { order } = await routed();
    await worker(jest.fn(async () => { throw new SettlementError('QUOTE_UNAVAILABLE', 'down'); })).run();
    expect((await state(order.order_id)).state).toBe('PAYING_OUT');
    expect((await payout(order.order_id)).quote_pending).toBe(true);
    await worker(jest.fn(async () => { throw new SettlementError('INVALID_ADDRESS', 'bad'); })).run();
    expect(await state(order.order_id)).toMatchObject({ state: 'FAILED', failure: 'invalid_destination' });
  });

  const routing = async (deadline?: string) => {
    await fund(20_000_000n);
    const { order } = await routed();
    await worker(jest.fn(async () => quote(deadline ? { deadline } : {}))).run();
    return order.order_id;
  };
  const stellar = (status: Record<string, unknown>, verify: jest.Mock | null, chain: Record<string, unknown> = {}) => new StellarWithdrawals(work, {
    funder: STELLAR_FUNDER, routes: ['direct', 'intents'], holder: async () => ({ exists: true, native: 10n ** 10n, trustline: true, authorized: true, usdc: 10n ** 12n }),
    build: async () => ({ envelope: 'AAAA', hash: 'c'.repeat(64), validUntil: Math.floor(Date.now() / 1000) + 120 }), send: async () => 'pending',
    status: async () => ({ state: 'success', ledger: 5, fee: 100n, closeTime: 1 }), ...chain,
  } as never, log, {
    network: 'stellar-testnet', asset: 'USDC:' + STELLAR_FUNDER, routeAsset: 'USDC:' + STELLAR_FUNDER, ttlSeconds: 120, retentionSeconds: 3600, graceSeconds: 30, paused: async () => false,
    intents: { status: async () => status as never }, verifiers: verify ? ({ verify } as unknown as SettlementVerifiers) : null,
  });
  const success = { status: 'SUCCESS', swapDetails: { destinationChainTxHashes: [{ hash: '0x' + 'd'.repeat(64) }], amountOut: '4990000' } };

  describe('a Stellar address that holds the other test USDC', () => {
    const holder = (over: Record<string, unknown> = {}) => ({ exists: true, native: 10n ** 11n, trustline: true, authorized: true, usdc: 10n ** 12n, ...over });
    const direct = async () => {
      await fund(20_000_000n);
      return (await open({ payout_rail: 'direct', source_network: 'stellar-testnet', network: 'stellar-testnet', recipient: DEPOSIT,
        target: { ...starknetTarget, key: 'USDC_STELLAR_EXCHANGED', networkName: 'Stellar Testnet', decimals: 7, token: null, issuer: STELLAR_FUNDER } })).order.order_id;
    };
    const chain = (over: Record<string, unknown> = {}) => ({
      holder: async (account: string) => holder(account === DEPOSIT ? { trustline: false } : {}),
      alternateHolder: async () => holder(), alternateBudget: jest.fn(async () => 27_000_000n),
      build: jest.fn(async () => ({ envelope: 'AAAA', hash: 'c'.repeat(64), validUntil: Math.floor(Date.now() / 1000) + 120 })), ...over,
    });

    test('is paid the exact amount once', async () => {
      const id = await direct();
      const c = chain();
      for (let i = 0; i < 3; i++) await stellar({}, null, c).run();
      expect(c.build).toHaveBeenCalledTimes(1);
      expect(c.build).toHaveBeenCalledWith(expect.objectContaining({ destination: DEPOSIT, stroops: 50_000_000n, maxNative: 27_000_000n }));
      expect((await state(id)).state).toBe('COMPLETED');
      expect(await wallet()).toEqual({ posted: '15000000', held: '0' });
    });

    test.each([
      ['the price is out of range', { alternateBudget: async () => null }],
      ['it cannot hold either', { alternateHolder: async () => holder({ trustline: false }) }],
      ['the payout account is short', { holder: async (a: string) => holder(a === DEPOSIT ? { trustline: false } : { native: 500_000_000n }) }],
    ])('gives the money back when %s', async (_name, over) => {
      const id = await direct();
      const c = chain(over);
      await stellar({}, null, c).run();
      expect(c.build).not.toHaveBeenCalled();
      expect((await state(id)).state).not.toBe('COMPLETED');
      expect(await wallet()).toEqual({ posted: '20000000', held: '0' });
    });

    test('an address that takes the usual one is paid as before', async () => {
      await direct();
      const c = chain({ holder: async () => holder() });
      await stellar({}, null, c).run();
      expect((c.build.mock.calls as unknown[][])[0]![0]).not.toHaveProperty('maxNative');
    });
  });

  test('a routed withdrawal completes only when delivery is seen on the destination network', async () => {
    const id = await routing();
    const verify = jest.fn().mockResolvedValue({ state: 'pending' });
    for (let i = 0; i < 4; i++) await stellar(success, verify).run();
    expect((await payout(id)).state).toBe('ROUTING');
    expect(await state(id)).toMatchObject({ state: 'PAYING_OUT', destination_tx: null });
    expect((await state(id)).source_tx).toBe('c'.repeat(64));
    verify.mockResolvedValue({ state: 'verified', txHash: '0x' + 'd'.repeat(64), amount: 4_990_000n });
    await stellar(success, verify).run();
    expect(await state(id)).toMatchObject({ state: 'COMPLETED', destination_tx: '0x' + 'd'.repeat(64), received: '4.99' });
    expect(verify).toHaveBeenLastCalledWith(expect.objectContaining({ network: 'base-sepolia', recipient: EVM, token: evmTarget.token, minAmount: 4_940_100n }));
    expect(await wallet()).toEqual({ posted: '15000000', held: '0' });
  });

  test('a provider success with no matching delivery goes to review', async () => {
    const id = await routing();
    for (let i = 0; i < 4; i++) await stellar(success, jest.fn().mockResolvedValue({ state: 'mismatch', reason: 'amount' })).run();
    expect(await state(id)).toMatchObject({ state: 'REVIEW', failure: 'delivery_unverified', destination_tx: null });
  });

  test('a refund goes back to the balance once', async () => {
    const id = await routing();
    const refunded = { status: 'REFUNDED', swapDetails: { refundedAmount: '49000000' } };
    for (let i = 0; i < 5; i++) await stellar(refunded, jest.fn()).run();
    expect(await state(id)).toMatchObject({ state: 'RETURNED', failure: 'refunded' });
    expect(await wallet()).toEqual({ posted: '19900000', held: '0' });
  });

  test('an attached quote that is about to lapse is never paid', async () => {
    const id = await routing(new Date(Date.now() + 60_000).toISOString());
    const send = jest.fn();
    await stellar(success, jest.fn(), { send }).run();
    expect(send).not.toHaveBeenCalled();
    expect(await state(id)).toMatchObject({ state: 'FAILED', failure: 'quote_expired' });
    expect(await wallet()).toEqual({ posted: '20000000', held: '0' });
  });

  test('an order nobody authorized expires and cannot be bound afterwards', async () => {
    const { order } = await savings();
    await admin.query("update ops.withdrawal_orders set created_at = now() - interval '20 minutes' where order_id = $1", [order.order_id]);
    await worker().run();
    expect((await state(order.order_id)).state).toBe('EXPIRED');
    expect(await bind(order.order_id, await strk20(order.order_id, 5_000_000n, RECIPIENT))).not.toBe('OK');
  });

  test('another user cannot see, cancel or bind an order', async () => {
    const { order } = await savings();
    const operation = await strk20(order.order_id, 5_000_000n, RECIPIENT);
    const stranger = 'uid-stranger';
    expect(await asUser(async (c) => (await c.query('select * from ops.my_withdrawal_orders(10, $1)', [order.order_id])).rowCount, stranger)).toBe(0);
    expect(await asUser(async (c) => (await c.query('select ops.cancel_withdrawal_order($1) as s', [order.order_id])).rows[0].s, stranger)).not.toBe('OK');
    expect(await asUser(async (c) => (await c.query('select ops.bind_withdrawal_savings_operation($1, $2) as s', [order.order_id, operation])).rows[0].s, stranger)).not.toBe('OK');
  });

  describe('moving the difference to another network', () => {
    const NET = CONSOLIDATION_NETWORKS.testnet;
    const float = (units: bigint) => admin.query('update ops.starknet_funder_status set usdc_units = $1, checked_at = now()', [units.toString()]);
    const live = () => work.query('select ops.record_consolidation_status($1, $2, $3)', ['stellar-testnet', 'starknet-sepolia', STELLAR_FUNDER]);
    const toStarknet = (over: Record<string, unknown> = {}, parts?: Array<Record<string, unknown>>) => combined({ payout_rail: 'starknet_direct', network: 'starknet-sepolia', recipient: RECIPIENT,
      target: starknetTarget, expected_out: '8510000', min_out: '8510000', ...over }, parts);
    const collect = async (row: any) => {
      const [stellar, strk] = partsOf(row);
      await relay(stellar);
      const operation = await strk20(strk, 2_000_000n, CUSTODY);
      await bind(strk, operation);
      await confirm(stellar, plain());
      const tx = hex();
      await strk20Confirmed(operation, tx);
      return confirm(strk, tx);
    };
    const job = async (id: unknown) => (await admin.query('select * from ops.withdrawal_consolidations where order_id = $1 or withdrawal_id = $1', [id])).rows[0];
    const message = (units: bigint) => REAL_MESSAGE.slice(0, 2 + 184 * 2) + BigInt(CUSTODY).toString(16).padStart(64, '0') + units.toString(16).padStart(64, '0') + REAL_MESSAGE.slice(2 + 248 * 2);

    const rig = (over: Record<string, any> = {}) => {
      const sent: string[] = [];
      const confirmed = new Set<string>();
      const clock = { closeTime: 1_000 };
      const used = { value: false };
      const signed = (kind: string) => jest.fn(async () => { const hash = plain(); sent.push(kind); return { hash, envelope: hash, validUntil: clock.closeTime + 90 }; });
      const source = {
        account: STELLAR_FUNDER, native: async () => 900_000_000n, pay: signed('swap'), exchange: signed('exchange'), approve: signed('approve'), burn: signed('burn'),
        send: jest.fn(async (envelope: string) => { confirmed.add(envelope); return 'pending' as const; }),
        status: jest.fn(async (hash: string) => ({ state: confirmed.has(hash) ? 'success' as const : 'missing' as const, ledger: 1, fee: null, closeTime: clock.closeTime })), ...over.source,
      };
      const submit = jest.fn(async () => { const tx = hex(); receipts.set(tx, { blockNumber: 901, finalityStatus: 'ACCEPTED_ON_L2', executionStatus: 'SUCCEEDED',
        events: [{ fromAddress: TOKEN, keys: [EVENT_KEYS.Transfer, '0x0', CUSTODY], data: ['0x' + over.units.toString(16), '0x0'] }] }); return { txHash: tx }; });
      const status = jest.fn(async () => over.swapStatus ?? { status: 'SUCCESS', swapDetails: { destinationChainTxHashes: [{ hash: plain() }] } });
      const attested = over.attested ?? message(over.units);
      const fetchImpl = (async (url: string) => ({ ok: true, status: 200, json: async () => String(url).includes('/v2/messages/')
        ? { messages: [{ status: 'complete', message: attested, attestation: '0x' + 'a'.repeat(260) }] } : { _embedded: { records: [{ source_amount: '3.4463347', path: [] }] } } })) as unknown as typeof fetch;
      const runner = new WithdrawalConsolidations(work, source as never, log, {
        net: NET, horizonUrl: 'https://h', starknet: { ...reader, callContract: async (_address: string, entrypoint: string) => { selectorFor(entrypoint); return [used.value ? '0x1' : '0x0']; } }, readers: [reader], token: TOKEN, recipient: CUSTODY,
        quoter: { swaps: over.swaps ?? true, quote: jest.fn(async () => ({ units: '0', etaSeconds: 1, swap: { depositAddress: DEPOSIT, depositMemo: '77', minAmountOut: '531431921' } })) as never },
        route: { status: status as never }, deliveredNative: over.deliveredNative ?? (async () => ({ state: 'verified', txHash: plain(), amount: 531431921n })),
        submitter: { submit: over.submit ?? submit }, paused: over.paused ?? (async () => false), fetchImpl, now: over.now, giveUpSeconds: 600,
      });
      const until = async (id: unknown, done: (j: any) => boolean, limit = 30) => { for (let i = 0; i < limit; i++) { if (done(await job(id))) return; await runner.run(); } };
      return { runner, source, sent, submit, clock, used, confirmed, until };
    };

    test('6.51 on Stellar and 2.00 on Starknet arrive on Starknet as one payment of 8.51', async () => {
      await float(20_000n);
      await live();
      const row = await toStarknet();
      expect(row.status).toBe('OK');
      expect(await collect(row)).toBe('COLLECTED');
      const id = row.order.order_id;
      expect((await state(id)).state).toBe('PAYING_OUT');
      expect(await payouts()).toEqual([]);
      expect((await job(id)).units).toBe('6510000');
      expect(await wallet()).toEqual({ posted: '8510000', held: '8510000' });
      const r = rig({ units: 6_510_000n });
      await r.until(id, (j) => j.state !== 'MOVING');
      expect(await job(id)).toMatchObject({ state: 'SETTLED', step: 'DONE' });
      expect(r.sent).toEqual(['swap', 'exchange', 'approve', 'burn']);
      expect(r.submit).toHaveBeenCalledTimes(1);
      expect(await payouts()).toEqual([{ order_id: id, amount: '8510000', destination: RECIPIENT }]);
      expect(await wallet()).toEqual({ posted: '8510000', held: '8510000' });
      const legs = (await admin.query("select a.ref, e.amount::text as amount from ledger.journals j join ledger.entries e on e.journal_id = j.id join ledger.accounts a on a.id = e.account_id where j.op_ref = $1 order by a.ref", ['withdrawal_consolidation:' + (await job(id)).id])).rows;
      expect(legs).toEqual([{ ref: 'starknet_settlement', amount: '-6510000' }, { ref: 'stellar_settlement', amount: '6510000' }]);
      const view = await asUser(async (c) => (await c.query<{ w: any }>('select w from ops.my_withdrawal_orders(10) as w')).rows[0]!.w);
      expect(view.move).toMatchObject({ units: '6510000', fromNetwork: 'stellar-testnet', toNetwork: 'starknet-sepolia', state: 'SETTLED' });
      expect((await state(id)).state).toBe('PAYING_OUT');
    });

    test('Savings money sent to the payout account is never also credited to the public balance', async () => {
      await float(20_000n);
      await live();
      const before = await starknetPublic();
      const row = await toStarknet();
      expect(await collect(row)).toBe('COLLECTED');
      expect(await starknetPublic()).toBe(before);
    });

    test('Savings money moved to the account itself is credited to the public balance once', async () => {
      const before = await starknetPublic();
      const own = await strk20(randomUUID(), 300_000n, accountAddress);
      await strk20Confirmed(own, '0x' + randomUUID().replace(/-/g, ''));
      expect(await starknetPublic()).toBe(before + 300_000n);
    });

    test('only the shortfall moves', async () => {
      await float(3_155_000n);
      await live();
      const row = await toStarknet();
      await collect(row);
      expect((await job(row.order.order_id)).units).toBe('5355000');
    });

    test('a float that already covers the payout moves nothing', async () => {
      await live();
      await float(50_000_000n);
      const second = await toStarknet();
      await collect(second);
      expect(await job(second.order.order_id)).toBeUndefined();
      expect((await payouts()).filter((p) => p.order_id === second.order.order_id)).toHaveLength(1);
    });

    test('without a live transfer the full amount is refused before any money moves', async () => {
      await float(3_155_000n);
      expect((await toStarknet()).status).toBe('UNAVAILABLE');
      await live();
      await admin.query("update ops.consolidation_status set checked_at = now() - interval '10 minutes'");
      expect((await toStarknet()).status).toBe('UNAVAILABLE');
      await live();
      await admin.query('update ops.consolidation_policy set enabled = false');
      expect((await toStarknet()).status).toBe('UNAVAILABLE');
    });

    test('two workers at once sign once and pay once', async () => {
      await float(0n);
      await live();
      const row = await toStarknet();
      await collect(row);
      const id = row.order.order_id;
      const a = rig({ units: 6_510_000n, swaps: false });
      for (let i = 0; i < 30 && (await job(id)).state === 'MOVING'; i++) await Promise.all([a.runner.run(), a.runner.run()]);
      expect((await job(id)).state).toBe('SETTLED');
      expect(new Set(a.source.send.mock.calls.map(([e]: any) => e)).size).toBe(2);
      expect(await payouts()).toHaveLength(1);
    });

    test('an unconfirmed burn is resent as is and only rebuilt once it can no longer land', async () => {
      await float(0n);
      await live();
      const row = await toStarknet();
      await collect(row);
      const id = row.order.order_id;
      const r = rig({ units: 6_510_000n, swaps: false });
      await r.until(id, (j) => j.step === 'BURN');
      r.source.send.mockImplementation(async () => 'pending');
      await r.runner.run();
      const first = (await job(id)).pending.hash;
      await r.runner.run();
      await r.runner.run();
      expect((await job(id)).pending.hash).toBe(first);
      expect(r.sent.filter((k) => k === 'burn')).toHaveLength(1);
      expect((await work.query("select ops.stop_consolidation($1, 'route_unavailable', false) as s", [(await job(id)).id])).rows[0].s).toBe('CONFLICT');
      r.clock.closeTime += 200;
      await r.runner.run();
      expect((await job(id)).pending).toBeNull();
      await r.runner.run();
      expect(r.sent.filter((k) => k === 'burn')).toHaveLength(2);
      expect((await job(id)).pending.hash).not.toBe(first);
    });

    test('after the burn the withdrawal can never be handed back', async () => {
      await float(0n);
      await live();
      const row = await toStarknet();
      await collect(row);
      const id = row.order.order_id;
      const r = rig({ units: 6_510_000n, swaps: false, submit: jest.fn(async () => { throw new Error('node down'); }), now: () => Date.now() + 86_400_000 });
      await r.until(id, (j) => j.step === 'MINT');
      await r.runner.run();
      expect(await job(id)).toMatchObject({ state: 'MOVING', step: 'MINT' });
      const { id: jobId } = await job(id);
      expect((await work.query("select ops.stop_consolidation($1, 'route_unavailable', false) as s", [jobId])).rows[0].s).toBe('CONFLICT');
      expect((await work.query("select ops.advance_consolidation($1, 'MINT', null, 'BURN', null, null) as ok", [jobId])).rows[0].ok).toBe(false);
      r.used.value = true;
      await r.runner.run();
      expect((await job(id)).state).toBe('SETTLED');
      expect(await payouts()).toHaveLength(1);
    });

    test('a transfer message for another amount is never claimed', async () => {
      await float(0n);
      await live();
      const row = await toStarknet();
      await collect(row);
      const id = row.order.order_id;
      const r = rig({ units: 6_510_000n, swaps: false, attested: message(1_000_000n) });
      await r.until(id, (j) => j.step === 'MINT', 12);
      expect((await job(id)).step).toBe('ATTEST');
      expect(r.submit).not.toHaveBeenCalled();
      expect(await payouts()).toEqual([]);
    });

    test('a refunded swap gives all the money back once', async () => {
      await float(0n);
      await live();
      const row = await toStarknet();
      await collect(row);
      const id = row.order.order_id;
      const r = rig({ units: 6_510_000n, swapStatus: { status: 'REFUNDED', swapDetails: { refundedAmount: '65100000' } } });
      await r.until(id, (j) => j.state !== 'MOVING');
      expect(await state(id)).toMatchObject({ state: 'RETURNED', failure: 'refunded' });
      expect(await wallet()).toEqual({ posted: '8510000', held: '0' });
      expect(await payouts()).toEqual([]);
      await r.runner.run();
      expect(await wallet()).toEqual({ posted: '8510000', held: '0' });
    });

    test('a swap whose delivery cannot be proven is reviewed with the money still held', async () => {
      await float(0n);
      await live();
      const row = await toStarknet();
      await collect(row);
      const r = rig({ units: 6_510_000n, deliveredNative: async () => ({ state: 'mismatch', reason: 'amount' }) });
      await r.until(row.order.order_id, (j) => j.state !== 'MOVING');
      expect((await state(row.order.order_id)).state).toBe('REVIEW');
      expect(await wallet()).toEqual({ posted: '8510000', held: '8510000' });
    });

    test('a route that never opens gives the money back, and a missing approval is repeated', async () => {
      await float(0n);
      await live();
      const row = await toStarknet();
      await collect(row);
      const id = row.order.order_id;
      let refusals = 0;
      const r = rig({ units: 6_510_000n, swaps: false, source: { burn: jest.fn(async () => { refusals += 1; if (refusals === 1) throw new ApprovalMissing('x'); throw new Error('down'); }) }, now: () => Date.now() + 700_000 });
      await r.until(id, (j) => j.state !== 'MOVING');
      expect(r.sent).toEqual(['approve', 'approve']);
      expect(await state(id)).toMatchObject({ state: 'RETURNED', failure: 'route_unavailable' });
      expect(await wallet()).toEqual({ posted: '8510000', held: '0' });
    });

    test('money already promised is not offered again', async () => {
      await float(3_000_000n);
      await live();
      const row = await toStarknet();
      await collect(row);
      const room = (await admin.query('select * from ops.starknet_withdrawal_room()')).rows[0];
      expect(room.liquidity_left).toBe('0');
      const stellar = (await admin.query("select * from ops.stellar_withdrawal_room('direct')")).rows[0];
      expect(stellar.liquidity_left).toBe('994490000');
    });

    test('a public balance is topped up the same way', async () => {
      await fund(9_000_000n);
      await float(1_000_000n);
      await live();
      const row = await open({ source_network: 'stellar-testnet', amount: '6000000', expected_out: '6000000', min_out: '6000000' });
      expect(row.status).toBe('OK');
      expect((await job(row.order.order_id)).units).toBe('5000000');
      const r = rig({ units: 5_000_000n, swaps: false });
      await r.until(row.order.order_id, (j) => j.state !== 'MOVING');
      expect(await payouts()).toEqual([{ order_id: row.order.order_id, amount: '6000000', destination: RECIPIENT }]);
      expect(await wallet()).toEqual({ posted: '9000000', held: '6000000' });
    });

    describe('for a business payout', () => {
      let business: string;
      const treasury = async () => (await admin.query<{ v: string }>(`select coalesce(sum(b.posted - b.held), 0)::text as v from ledger.accounts a join ledger.balances b on b.account_id = a.id
        where a.domain = 'REAL' and a.currency = 'USDC' and a.ref in ('business_treasury:' || $1, 'business_treasury_personal:' || $1)`, [business])).rows[0]!.v;
      const salary = async (units: string, over: { id?: string; run?: string; employee?: string; to?: string; network?: string } = {}) => {
        const id = over.id ?? randomUUID();
        const { rows } = await payroll.query<{ s: string }>('select bridge.open_payroll_payout($1, $2, $3, $4, null, $5, $6::numeric, $7, $8, 0) as s',
          [id, business, over.run ?? randomUUID(), over.employee ?? randomUUID(), 'EXTERNAL_WALLET', units, over.to ?? RECIPIENT, over.network ?? 'starknet-sepolia']);
        return { id, status: rows[0]!.s };
      };
      const transfer = async (units: string) => {
        const id = randomUUID();
        const { rows } = await payroll.query<{ s: string }>('select bridge.open_treasury_external_payout($1, $2, $3::numeric, $4, $5, 0) as s', [id, business, units, RECIPIENT, 'starknet-sepolia']);
        return { id, status: rows[0]!.s };
      };
      const due = async () => (await work.query<{ withdrawal_id: string }>('select withdrawal_id from ops.starknet_withdrawals_due(50)')).rows.map((x) => x.withdrawal_id);
      const paidOut = async (id: string) => (await admin.query('select status, failure, refunded_units::text as refunded from ops.payroll_payouts where payout_id = $1', [id])).rows[0];
      const liquid = async () => (await admin.query<{ v: string }>('select liquidity_left as v from ops.starknet_withdrawal_room()')).rows[0]!.v;

      beforeEach(async () => {
        business = await realBusiness(admin);
        const id = async (kind: string, ref: string) => (await admin.query<{ id: string }>("select ledger.ensure_account('REAL', $1, $2, 'USDC') as id", [kind, ref])).rows[0]!.id;
        await admin.query("select ledger.post_real_journal($1, 'DEPOSIT', $2::jsonb, '{}'::jsonb)", ['test_fund:' + randomUUID(), JSON.stringify([
          { account_id: await id('EXTERNAL', 'external:test'), amount: '-20000000', currency: 'USDC' },
          { account_id: await id('TREASURY', 'business_treasury_personal:' + business), amount: '20000000', currency: 'USDC' },
        ])]);
        await live();
      });

      test('a salary larger than the network holds moves the shortfall and is paid once, after it arrives', async () => {
        await float(2_000_000n);
        const s = await salary('5000000');
        expect(s.status).toBe('OK');
        expect(await job(s.id)).toMatchObject({ units: '3000000', state: 'MOVING', order_id: null });
        expect(await treasury()).toBe('15000000');
        expect(await due()).toEqual([]);
        expect((await work.query('select ops.mark_starknet_withdrawal_submitted($1, $2) as s', [s.id, hex()])).rows[0].s).toBe('CONFLICT');
        const r = rig({ units: 3_000_000n, swaps: false });
        await r.until(s.id, (j) => j.step === 'MINT');
        expect(await due()).toEqual([]);
        await r.until(s.id, (j) => j.state !== 'MOVING');
        expect(await job(s.id)).toMatchObject({ state: 'SETTLED', step: 'DONE' });
        expect(await due()).toEqual([s.id]);
        expect(r.submit).toHaveBeenCalledTimes(1);
        expect((await admin.query('select count(*)::int as n from ops.personal_withdrawals where payroll_payout_id = $1', [s.id])).rows[0].n).toBe(1);
        expect(await treasury()).toBe('15000000');
      });

      test('a salary the network already covers moves nothing', async () => {
        await float(5_000_000n);
        const s = await salary('5000000');
        expect(s.status).toBe('OK');
        expect(await job(s.id)).toBeUndefined();
        expect(await due()).toEqual([s.id]);
      });

      test('a move that cannot start returns the salary to the Treasury once', async () => {
        await float(0n);
        const s = await salary('5000000');
        const { id } = await job(s.id);
        const stop = async () => (await work.query("select ops.stop_consolidation($1, 'route_unavailable', false) as s", [id])).rows[0].s;
        expect(await stop()).toBe('OK');
        expect(await stop()).toBe('FAILED');
        expect(await paidOut(s.id)).toEqual({ status: 'FAILED', failure: 'route_unavailable', refunded: '5000000' });
        expect(await treasury()).toBe('20000000');
        expect(await due()).toEqual([]);
        expect((await work.query('select ops.settle_consolidation($1, $2) as s', [id, hex()])).rows[0].s).toBe('CONFLICT');
      });

      test('once the money has left, the salary is never refunded and still arrives', async () => {
        await float(0n);
        const s = await salary('5000000');
        const r = rig({ units: 5_000_000n, swaps: false, submit: jest.fn(async () => { throw new Error('node down'); }), now: () => Date.now() + 86_400_000 });
        await r.until(s.id, (j) => j.step === 'MINT');
        await r.runner.run();
        const { id } = await job(s.id);
        expect((await work.query("select ops.stop_consolidation($1, 'route_unavailable', false) as s", [id])).rows[0].s).toBe('CONFLICT');
        expect(await treasury()).toBe('15000000');
        r.used.value = true;
        await r.runner.run();
        expect((await job(s.id)).state).toBe('SETTLED');
        expect(await due()).toEqual([s.id]);
      });

      test('a move needing review keeps the salary reserved and unpaid', async () => {
        await float(0n);
        const s = await salary('5000000');
        const { id } = await job(s.id);
        expect((await work.query("select ops.stop_consolidation($1, 'delivery_unverified', true) as s", [id])).rows[0].s).toBe('OK');
        expect(await due()).toEqual([]);
        expect(await paidOut(s.id)).toMatchObject({ status: 'SENDING', refunded: null });
        expect(await treasury()).toBe('15000000');
      });

      test('salaries opened at the same time never promise the same money', async () => {
        await float(3_000_000n);
        await admin.query('update ops.stellar_funder_status set usdc_units = 6000000, checked_at = now()');
        const opened = await Promise.all([0, 1, 2, 3].map(() => salary('4000000')));
        expect(opened.map((o) => o.status).sort()).toEqual(['OK', 'OK', 'RAIL_BUSY', 'RAIL_BUSY']);
        const moved = await Promise.all(opened.map(async (o) => Number((await job(o.id))?.units ?? 0)));
        expect(moved.reduce((a, b) => a + b, 0)).toBe(5_000_000);
        expect(await treasury()).toBe('12000000');
        expect(await liquid()).toBe('0');
      });

      test('the same salary requested twice opens one payment and one move', async () => {
        await float(0n);
        const same = { id: randomUUID(), run: randomUUID(), employee: randomUUID() };
        const both = await Promise.all([salary('5000000', same), salary('5000000', same)]);
        expect(both.map((b) => b.status)).toEqual(['OK', 'OK']);
        expect((await admin.query('select count(*)::int as n from ops.withdrawal_consolidations')).rows[0].n).toBe(1);
        expect(await treasury()).toBe('15000000');
      });

      test('a salary nothing can cover is refused with the Treasury untouched', async () => {
        await float(0n);
        await admin.query('update ops.stellar_funder_status set usdc_units = 1000000, checked_at = now()');
        expect((await salary('5000000')).status).toBe('RAIL_BUSY');
        await admin.query('update ops.stellar_funder_status set usdc_units = 1000000000, checked_at = now()');
        await admin.query('update ops.consolidation_policy set enabled = false');
        expect((await salary('5000000')).status).toBe('RAIL_BUSY');
        expect(await treasury()).toBe('20000000');
      });

      describe('when Stellar is short and Starknet holds the money', () => {
        const G = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
        const stellarFloat = (units: bigint) => admin.query('update ops.stellar_funder_status set usdc_units = $1, checked_at = now()', [units.toString()]);
        const back = (fee = 14, whole = true) => work.query('select ops.record_return_move_status($1, $2, $3, $4, $5)', ['starknet-sepolia', 'stellar-testnet', CUSTODY, fee, whole]);
        const pay = async (units: string, fee: string) => {
          const id = randomUUID();
          const { rows } = await payroll.query<{ s: string }>('select bridge.open_payroll_payout($1, $2, $3, $4, null, $5, $6::numeric, $7, $8, $9::numeric) as s',
            [id, business, randomUUID(), randomUUID(), 'EXTERNAL_WALLET', units, G, 'stellar-testnet', fee]);
          return { id, status: rows[0]!.s };
        };
        const stellarDue = async () => (await work.query<{ withdrawal_id: string }>('select withdrawal_id from ops.stellar_withdrawals_due(50)')).rows.map((x) => x.withdrawal_id);
        const step = async (id: string, from: string, to: string, evidence: object = {}) =>
          expect((await work.query('select ops.advance_consolidation($1, $2, null, $3, null, $4::jsonb) as ok', [id, from, to, JSON.stringify(evidence)])).rows[0].ok).toBe(true);
        const arrive = async (payoutId: string, fee: string) => {
          const { id } = await job(payoutId);
          await step(id, 'START', 'BURN');
          await step(id, 'BURN', 'ATTEST', { burnTx: hex() });
          await step(id, 'ATTEST', 'MINT', { fee });
          return (await work.query('select ops.settle_consolidation($1, $2) as s', [id, plain()])).rows[0].s;
        };

        beforeEach(async () => { await stellarFloat(0n); await float(50_000_000n); await back(); });

        test('the approved fee is reserved, the exact fee is charged and the rest returns', async () => {
          const s = await pay('5000000', '10000');
          expect(s.status).toBe('OK');
          expect(await job(s.id)).toMatchObject({ units: '5000000', fee_units: '7010', source_network: 'starknet-sepolia' });
          expect(await treasury()).toBe('14992990');
          expect(await stellarDue()).toEqual([]);
          expect((await work.query("select ops.sign_stellar_withdrawal($1, $2, 'e', now()) as s", [s.id, plain()])).rows[0].s).toBe('CONFLICT');
          expect(await arrive(s.id, '7000')).toBe('OK');
          expect(await treasury()).toBe('14993000');
          expect(await stellarDue()).toEqual([s.id]);
          expect((await work.query("select ops.fail_stellar_withdrawal($1, 'no_trustline') as s", [s.id])).rows[0].s).toBe('OK');
          expect(await treasury()).toBe('19993000');
        });

        test('without an approved fee nothing is opened', async () => {
          expect((await pay('5000000', '7009')).status).toBe('RAIL_BUSY');
          expect(await treasury()).toBe('20000000');
        });

        test('a fee above what was reserved is never settled', async () => {
          const s = await pay('5000000', '7010');
          expect(await arrive(s.id, '7011')).toBe('CONFLICT');
          expect(await stellarDue()).toEqual([]);
        });

        test('a move that never left returns the salary and its fee', async () => {
          const s = await pay('5000000', '7010');
          expect((await work.query("select ops.stop_consolidation($1, 'no_trustline', false) as s", [(await job(s.id)).id])).rows[0].s).toBe('OK');
          expect(await treasury()).toBe('20000000');
        });

        test('only the shortfall moves when both networks hold the same coin', async () => {
          await stellarFloat(3_000_000n);
          await back(14, false);
          const s = await pay('5000000', '10000');
          expect(await job(s.id)).toMatchObject({ units: '2000000', fee_units: '2804' });
          expect((await admin.query("select liquidity_left as v from ops.stellar_withdrawal_room('direct')")).rows[0].v).toBe('0');
        });

        test('money leaving Starknet is not promised to a Starknet salary', async () => {
          await float(6_000_000n);
          await admin.query('update ops.consolidation_policy set enabled = false where id = 1');
          expect((await pay('5000000', '10000')).status).toBe('OK');
          expect(await liquid()).toBe('992990');
          expect((await salary('2000000')).status).toBe('RAIL_BUSY');
        });

        test('the two directions never pick up each other\'s moves', async () => {
          const s = await pay('5000000', '10000');
          expect((await work.query('select id from ops.consolidations_due(20)')).rows).toEqual([]);
          expect((await work.query('select withdrawal_id from ops.return_moves_due(20)')).rows).toEqual([{ withdrawal_id: s.id }]);
        });
      });

      test('a Treasury transfer is topped up and refunded the same way', async () => {
        await float(1_000_000n);
        const t = await transfer('4000000');
        expect(t.status).toBe('OK');
        expect(await job(t.id)).toMatchObject({ units: '3000000', state: 'MOVING' });
        expect(await due()).toEqual([]);
        expect((await work.query("select ops.stop_consolidation($1, 'route_unavailable', false) as s", [(await job(t.id)).id])).rows[0].s).toBe('OK');
        expect(await treasury()).toBe('20000000');
      });
    });
  });
});
