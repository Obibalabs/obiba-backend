import pino from 'pino';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { FeeReconciler } from '../src/fee-reconciler';
import { NearDeliveries } from '../src/near-delivery';
import { WithdrawalTracker } from '../src/tracking';

jest.setTimeout(90_000);
const log = pino({ level: 'silent' });
const HASH = '7'.repeat(44);
const USDC = 'usdc.near';
let db: Harness;
let logs: string[] = [];
let failed = false;
let provider: Record<string, unknown> = {};
const rpc = { txStatus: async () => ({ receipts_outcome: [{ outcome: { executor_id: USDC, logs, status: failed ? { Failure: {} } : { SuccessValue: '' } } }] }) as never };
const transfer = (to: string, amount: string) => `EVENT_JSON:${JSON.stringify({ standard: 'nep141', version: '1.0.0', event: 'ft_transfer', data: [{ old_owner_id: 'intents.near', new_owner_id: to, amount }] })}`;
const tracker = () => new WithdrawalTracker(db.as.worker, { status: async () => provider as never }, [], new Map(), log, { publish: async () => 1 }, { near: { deliveries: new NearDeliveries(rpc, 'intents.near'), token: USDC } });
let n = 0;

async function start(opStatus = 'SETTLED'): Promise<string> {
  const op = (++n).toString(16).padStart(32, '0');
  const deposit = n.toString(16).padStart(64, '0');
  await db.admin.query("insert into ops.prepared_ops(op_id, uid, account_id, kind, receiver, amount, expires_at_ns, canonical, needs_guardian, status, relay_tx_hashes) values ($1, 'uid-fee-worker', 'u-feeworkr01.obibajk.near', 'Transfer', $2, 50000000, 9999999999999999999, '{}', false, $3, $4)", [op, deposit, opStatus, [HASH]]);
  return (await db.admin.query<{ id: string }>("insert into ops.withdrawals(uid, account_id, op_id, destination, recipient, deposit_address, amount_in, amount_out, min_amount_out, quote, status) values ('uid-fee-worker', 'u-feeworkr01.obibajk.near', $1, 'USDC_NEAR', 'outside.near', $2, 50000000, '49500000', '49500000', $3, 'SUBMITTED') returning id", [op, deposit, JSON.stringify({ quoteRequest: { originAsset: `nep141:${USDC}`, appFees: [{ recipient: 'fees.near', fee: 100 }] } })])).rows[0]!.id;
}
const state = async (id: string) => (await db.admin.query('select w.status, f.state from ops.withdrawals w join ops.fee_charges f on f.source_id = w.id::text where w.id = $1', [id])).rows[0];

beforeAll(async () => {
  db = await startDb();
  await db.admin.query("insert into identity.users(uid, display_name, email) values ('uid-fee-worker', 'Worker', 'w@example.com')");
  await db.admin.query("insert into chain.accounts(account_id, uid, status) values ('u-feeworkr01.obibajk.near', 'uid-fee-worker', 'active')");
});
afterAll(() => db?.stop());

it('earns the fee on NEAR only after the full amount reached the recipient', async () => {
  const id = await start();
  const t = tracker();
  await t.trackBatch();
  provider = { status: 'SUCCESS', swapDetails: { destinationChainTxHashes: [{ hash: HASH }] } };
  await t.trackBatch();
  for (const [l, f] of [[[transfer('outside.near', '49499999')], false], [[transfer('someone.near', '49500000')], false], [[transfer('outside.near', '49500000')], true]] as const) {
    logs = [...l];
    failed = f;
    await t.trackBatch();
    expect(await state(id)).toEqual({ status: 'VERIFYING', state: 'PENDING' });
  }
  failed = false;
  await t.trackBatch();
  expect(await state(id)).toEqual({ status: 'COMPLETED', state: 'EARNED' });
});

it('earns nothing when the payer had too little money or the provider sent it back', async () => {
  const broke = await start('FAILED');
  await tracker().trackBatch();
  expect(await state(broke)).toEqual({ status: 'FAILED', state: 'VOID' });
  const back = await start();
  provider = { status: 'REFUNDED', swapDetails: {} };
  await tracker().trackBatch();
  await tracker().trackBatch();
  expect(await state(back)).toEqual({ status: 'REFUNDED', state: 'VOID' });
});

it('compares recorded fees with what arrived, survives payouts, and alerts only when money stays missing', async () => {
  let balance = '0';
  const run = () => new FeeReconciler(db.as.worker, { view: async () => balance }, { intents: 'intents.near', payContract: 'pay.near' }, log).run();
  const last = async () => (await db.admin.query('select state, collected_units::text as got from ops.fee_checks order by check_id desc limit 1')).rows[0];
  const alerts = async () => (await db.admin.query("select count(*)::int as n from ops.security_alerts where dedupe_key like 'fees:%'")).rows[0].n;
  await run();
  expect([await last(), await alerts()]).toEqual([{ state: 'SHORT', got: '0' }, 0]);
  await run();
  await run();
  expect(await alerts()).toBe(1);
  balance = '500000';
  await run();
  expect(await last()).toEqual({ state: 'MATCHED', got: '500000' });
  balance = '0';
  await run();
  expect(await last()).toEqual({ state: 'MATCHED', got: '500000' });
});
