import { randomBytes } from 'node:crypto';
import pino from 'pino';
import type { OneClickStatus } from '@obiba/intents';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { DepositPoller } from '../src/core';
import { WithdrawalTracker } from '../src/tracking';
import { TreasuryArrivals } from '../src/treasury-arrival';

jest.setTimeout(120_000);

const log = pino({ level: 'silent' });
const TREASURY = 'treasury.obibajk.near';
const TOKEN = 'usdc.near';
const TX = '7xV9q3Wn2Bf6Lk4Jp8Rt1Ys5Uh3Gd2Ce6Fa9Hb4Mm7N';
const UID = 'uid-arrival-001';
const ACCOUNT = 'u-arrival001.obibajk.near';
const BUSINESS = 'a1'.repeat(12);
const CHAIN_ID = 'c3'.repeat(16);
const quote = JSON.stringify({ quoteRequest: { customRecipientMsg: `business:${CHAIN_ID}` } });

let db: Harness;
let provider: OneClickStatus;
let receipts: Array<{ outcome: { executor_id: string; status: unknown; logs: string[] } }> = [];
const rpc = { txStatus: async () => ({ receipts_outcome: receipts }) as never };
const arrivals = new TreasuryArrivals(rpc, 'intents.near', TREASURY, TOKEN);
const oneclick = { status: async () => provider };

const deposited = (over: { business?: string; token?: string; amount?: string; executor?: string; status?: unknown } = {}) => ({
  outcome: {
    executor_id: over.executor ?? TREASURY,
    status: over.status ?? { SuccessValue: 'IjAi' },
    logs: [`EVENT_JSON:${JSON.stringify({ standard: 'obiba', version: '1.0.0', event: 'deposited', data: [{ business: over.business ?? CHAIN_ID, token: over.token ?? TOKEN, amount: over.amount ?? '5000000' }] })}`],
  },
});
const WRONG = [
  deposited({ business: 'd4'.repeat(16) }), deposited({ token: 'fake.near' }), deposited({ amount: '4999999' }), deposited({ executor: 'fake.near' }),
  deposited({ status: { Failure: { ActionError: {} } } }), { outcome: { executor_id: TREASURY, status: { SuccessValue: '' }, logs: ['EVENT_JSON:{', 'hello'] } },
];
const ledger = async () => (await db.admin.query('select count(*)::int as n from ledger.journals')).rows[0].n;

beforeAll(async () => {
  db = await startDb();
  await db.admin.query("insert into identity.users(uid, display_name, phone_e164, email, merchant) values ($1, 'Esi', '+233245000077', 'esi@example.com', true)", [UID]);
  await db.admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [ACCOUNT, UID]);
  await db.admin.query("insert into ops.businesses(business_id, owner_uid, owner_account, name, legal_name, category, city, support_email, prefix) values ($1, $2, $3, 'Shop', 'Shop Ltd', 'Services', 'Accra', 't@example.com', 'KA')", [BUSINESS, UID, ACCOUNT]);
  await db.admin.query("insert into ops.business_members(business_id, uid, role, added_by) values ($1, $2, 'admin', $2) on conflict do nothing", [BUSINESS, UID]);
});
afterAll(() => db?.stop());
beforeEach(() => {
  receipts = [];
  provider = { status: 'SUCCESS', swapDetails: { destinationChainTxHashes: [{ hash: TX }] } } as OneClickStatus;
});

test('a deposit is finished only by the receipt of that business, and never credits the books itself', async () => {
  const id = (await db.admin.query<{ id: string }>(
    `insert into ops.deposits(uid, account_id, origin_asset, deposit_address, amount_in, min_amount_out, quote, status, privacy_mode, source_network, source_chain_id, source_token, source_asset,
       token_decimals, refund_address, destination_network, destination_chain, destination_asset, destination_address, deadline, quote_verified_at, min_amount_in, business_id)
     values ($1, $2, 'USDC_BASE', $3, 5050000, 5000000, $4, 'CONVERTING', 'public', 'base', 8453, '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'nep141:base-usdc', 6,
       '0x1111111111111111111111111111111111111111', 'near', 'near', 'nep141:usdc.near', $5, now() + interval '1 hour', now(), 5050000, $6) returning id`,
    [UID, ACCOUNT, `0x${randomBytes(20).toString('hex')}`, quote, TREASURY, BUSINESS])).rows[0]!.id;
  const poller = new DepositPoller(db.as.worker, oneclick, 'intents.near', log, undefined, {}, arrivals);
  const state = async () => (await db.admin.query('select status, destination_tx_hash as tx, actual_settled_amount::text as units from ops.deposits where id = $1', [id])).rows[0];
  const books = await ledger();
  for (const wrong of WRONG) {
    receipts = [wrong];
    await poller.pollBatch();
    expect((await state()).status).toBe('VERIFYING_SETTLEMENT');
  }
  receipts = [deposited({ amount: '5010000' })];
  await poller.pollBatch();
  expect(await state()).toEqual({ status: 'CREDITED', tx: TX, units: '5010000' });
  await poller.pollBatch();
  expect(await ledger()).toBe(books);
  expect((await db.admin.query("select count(*)::int as n from infra.outbox where payload->>'deposit_id' = $1", [id])).rows[0].n).toBe(0);
  expect((await db.admin.query("select count(*)::int as n from ops.deposit_events where deposit_id = $1 and to_status = 'CREDITED'", [id])).rows[0].n).toBe(1);
});

test('money added from an account completes on the same receipt', async () => {
  const opId = randomBytes(16).toString('hex');
  const address = randomBytes(32).toString('hex');
  await db.admin.query(
    `insert into ops.prepared_ops(op_id, uid, account_id, kind, receiver, amount, expires_at_ns, canonical, needs_guardian, status, relay_tx_hashes)
     values ($1, $2, $3, 'Transfer', $4, 5000000, 9999999999999999999, '{}', false, 'SETTLED', $5)`, [opId, UID, ACCOUNT, address, ['H'.repeat(44)]]);
  const id = (await db.admin.query<{ id: string }>(
    `insert into ops.withdrawals(uid, account_id, op_id, destination, recipient, deposit_address, amount_in, amount_out, min_amount_out, quote, status)
     values ($1, $2, $3, 'TREASURY', $4, $5, 5000000, '5000000', '5000000', $6, 'SUBMITTED') returning id`, [UID, ACCOUNT, opId, TREASURY, address, quote])).rows[0]!.id;
  const tracker = new WithdrawalTracker(db.as.worker, oneclick, [], new Map(), log, { publish: async () => 0 }, { treasury: arrivals });
  const state = async () => (await db.admin.query('select status from ops.withdrawals where id = $1', [id])).rows[0].status;
  await tracker.trackBatch();
  await tracker.trackBatch();
  for (const wrong of WRONG) {
    receipts = [wrong];
    await tracker.trackBatch();
    expect(await state()).toBe('VERIFYING');
  }
  receipts = [deposited()];
  await tracker.trackBatch();
  expect(await state()).toBe('COMPLETED');
});
