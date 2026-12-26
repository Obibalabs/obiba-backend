import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { Pool } from 'pg';
import { FORWARD_DESTINATIONS, deliveryHook, forwardFee, forwardFeeUnits, forwardLeg, burnCalls, burnMatches, readBurnMessage, RETURN_NETWORKS } from '@obiba/intents';
import { realBusiness } from '../../../packages/starknet/test/business-fixture';
import { ForwardedPayouts } from '../src/forwarded-payouts';

const FUNDER = 'GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR';
const PAYEE = '0x23e31eca3dc65f8d74589a8e2ce6786785943df3';
const SENDER = '0x7771';
const USDC = '0x4001';
const BASE = FORWARD_DESTINATIONS.testnet[0]!;
const MESSENGER = RETURN_NETWORKS.testnet.tokenMessenger;
const DELIVERY = '0x' + 'd'.repeat(64);
const word = (v: bigint | number, bytes = 32) => BigInt(v).toString(16).padStart(bytes * 2, '0');
const hash = () => '0x0' + (randomUUID() + randomUUID()).replace(/-/g, '').slice(1);
const FEES = [{ finalityThreshold: 1000, minimumFee: 14, forwardFee: { low: 54548, med: 54982, high: 55415 } }, { finalityThreshold: 2000, minimumFee: 0, forwardFee: { high: 1 } }];

function message(id: string, burned: bigint, maxFee: bigint, recipient = PAYEE) {
  return '0x' + word(1, 4) + word(25, 4) + word(6, 4) + word(99) + word(BigInt(MESSENGER)) + word(5) + word(0) + word(1000, 4) + word(1000, 4) +
    word(1, 4) + word(BigInt(USDC)) + word(BigInt(recipient)) + word(burned) + word(BigInt(SENDER)) + word(maxFee) + word(maxFee) + word(0) + deliveryHook(id).slice(2);
}

describe('Starknet delivery message', () => {
  const id = randomUUID();
  const leg = forwardLeg('testnet', USDC, BASE, { id, burned: 5_068_085n, maxFee: 68_085n, sender: SENDER, recipient: PAYEE });

  test('the recipient is paid directly and the delivery request follows the published layout', () => {
    expect(deliveryHook(id)).toBe('0x636374702d666f72776172640000000000000000000000000000000000000000' + id.replace(/-/g, ''));
    const burn = burnCalls(leg)[1]!;
    expect(BigInt(burn.calldata[3]!) + (BigInt(burn.calldata[4]!) << 128n)).toBe(BigInt(PAYEE));
    expect([burn.calldata[6], burn.calldata[7]]).toEqual(['0x0', '0x0']);
  });

  test('a message or burn for anyone else is refused', () => {
    expect(readBurnMessage(leg, message(id, leg.burned, leg.maxFee))).toEqual({ nonce: word(99), fee: 68_085n });
    expect(readBurnMessage(leg, message(id, leg.burned, leg.maxFee, '0x1'))).toBeNull();
    expect(readBurnMessage(leg, message(randomUUID(), leg.burned, leg.maxFee))).toBeNull();
    expect(readBurnMessage(leg, message(id, leg.burned - 1n, leg.maxFee))).toBeNull();
    expect(burnMatches(leg, ['0x1'])).toBe(false);
    expect(() => forwardLeg('testnet', USDC, BASE, { id, burned: 2n, maxFee: 1n, sender: SENDER, recipient: '0x0' })).toThrow();
  });

  test('the fee always leaves the full salary after Circle takes its share', async () => {
    const fee = (await forwardFee('testnet', BASE, (async () => ({ ok: true, json: async () => FEES })) as never))!;
    expect(fee).toEqual({ bps: 14, units: 60957n });
    for (const units of [1_000_000n, 5_000_000n, 123_456_789n]) {
      const total = units + forwardFeeUnits(fee, units);
      const taken = (total * 14n + 9_999n) / 10_000n + fee.units;
      expect(total - taken).toBeGreaterThanOrEqual(units - 1n);
    }
    expect(await forwardFee('testnet', BASE, (async () => ({ ok: true, json: async () => [{ finalityThreshold: 1000, minimumFee: 14 }] })) as never)).toBeNull();
  });
});

const PG_URL = process.env.STARKNET_PG_TEST_URL;
const describePg = PG_URL ? describe : describe.skip;

describePg('salary to Base from money held on Starknet', () => {
  const admin = new Pool({ connectionString: PG_URL });
  const work = new Pool({ connectionString: PG_URL, options: '-c role=obiba_worker' });
  const payroll = new Pool({ connectionString: PG_URL, options: '-c role=obiba_confidential_bridge' });
  let business: string;

  const treasury = async () => (await admin.query<{ v: string }>(`select coalesce(sum(b.posted - b.held), 0)::text as v from ledger.accounts a join ledger.balances b on b.account_id = a.id
    where a.domain = 'REAL' and a.currency = 'USDC' and a.ref = 'business_treasury_personal:' || $1`, [business])).rows[0]!.v;
  const escrow = async () => (await admin.query<{ v: string }>("select coalesce(sum(b.posted), 0)::text as v from ledger.accounts a join ledger.balances b on b.account_id = a.id where a.domain = 'REAL' and a.ref = 'payroll_escrow'")).rows[0]!.v;
  const row = async (id: string) => (await admin.query('select * from ops.personal_withdrawals where withdrawal_id = $1', [id])).rows[0];
  const payout = async (id: string) => (await admin.query('select status, failure, tx_hash, actual_fee_units::text as fee, execution_route from ops.payroll_payouts where payout_id = $1', [id])).rows[0];
  const opened = async (max = '200000', network = 'base-sepolia', units = '5000000') => {
    const id = randomUUID();
    const { rows } = await payroll.query("select bridge.open_payroll_payout($1, $2, $3, $4, null, 'EXTERNAL_WALLET', $5, $6, $7, $8) as s", [id, business, randomUUID(), randomUUID(), units, PAYEE, network, max]);
    return { id, status: rows[0].s as string };
  };
  const open = async () => { const o = await opened(); expect(o.status).toBe('OK'); return o.id; };

  const rig = (over: { submit?: jest.Mock; delivered?: boolean; evidence?: object; high?: number; recipient?: string } = {}) => {
    const clock = { shift: 0 };
    const events: Array<{ transactionHash: string; data: string[] }> = [];
    const receipts = new Map<string, any>();
    const state = { delivered: over.delivered ?? true, burnId: '', renewals: 0, attested: true };
    const burn = (calls: any[], id: string) => {
      const c = calls[1].calldata as string[];
      const tx = hash();
      state.burnId = id;
      events.push({ transactionHash: tx, data: [c[0]!, c[1]!, c[3]!, c[4]!, c[2]!, '0x5', '0x0', c[6]!, c[7]!, c[8]!, c[9]!, ...c.slice(11)] });
      receipts.set(tx, { blockNumber: 10, executionStatus: 'SUCCEEDED' });
      return tx;
    };
    const submit = over.submit ?? jest.fn(async ({ calls, opId }: any) => ({ txHash: burn(calls, opId) }));
    const verify = jest.fn(async (check: any) => (over.evidence ?? { state: 'verified', txHash: DELIVERY, amount: check.minAmount }) as never);
    const fetchImpl = (async (url: string, init?: { method?: string }) => {
      if (init?.method === 'POST') { state.renewals += 1; return { ok: true, status: 200, json: async () => ({}) }; }
      if (url.includes('/fees/')) return { ok: true, status: 200, json: async () => FEES.map((f) => ({ ...f, forwardFee: { high: over.high ?? f.forwardFee.high } })) };
      if (!state.attested) return { ok: false, status: 404, json: async () => ({}) };
      const w = await row(state.burnId);
      return { ok: true, status: 200, json: async () => ({ messages: [{ status: 'complete', attestation: '0x' + 'a'.repeat(260), message: message(state.burnId, BigInt(w.amount), BigInt(w.max_fee_units), over.recipient),
        ...(state.delivered ? { forwardState: 'COMPLETE', forwardTxHash: DELIVERY } : { forwardState: 'PENDING' }) }] }) };
    }) as unknown as typeof fetch;
    const worker = () => new ForwardedPayouts(work, pino({ level: 'silent' }), {
      environment: 'testnet', destinations: FORWARD_DESTINATIONS.testnet, usdc: USDC, sender: SENDER, submitter: { submit: submit as never }, paused: async () => false, fetchImpl,
      verifiers: { networks: () => ['base-sepolia'], verify }, now: () => Date.now() + clock.shift,
      starknet: { getBlockNumber: async () => 5, getEvents: async () => events as never, getTransactionReceipt: async (h: string) => receipts.get(h) ?? null },
    });
    return { worker, runner: worker(), submit, verify, burn, clock, receipts, state };
  };

  beforeEach(async () => {
    await admin.query('update ops.withdrawal_orders set withdrawal_id = null');
    await admin.query('delete from ops.withdrawal_consolidations');
    await admin.query('delete from ops.personal_withdrawals');
    await admin.query('delete from ops.forward_status');
    await admin.query('update ops.consolidation_policy set enabled = true, daily_units = 5000000000');
    for (const table of ['stellar_withdrawal_policy', 'starknet_withdrawal_policy']) {
      await admin.query(`insert into ops.${table}(id, enabled, min_units, max_units, daily_units, funder_reserve_units, status_max_age_seconds)
        values (1, true, 1000000, 500000000, 5000000000, 0, 600) on conflict (id) do update set enabled = true, daily_units = 5000000000, funder_reserve_units = 0, status_max_age_seconds = 600`);
    }
    await work.query('select ops.record_starknet_funder_status($1, $2, $3, 50000000, 1)', [SENDER, USDC, 'starknet-sepolia']);
    await work.query('select ops.record_stellar_funder_status($1, $2, 0, 900000000, $3, 0)', [FUNDER, 'USDC:' + FUNDER, 'route']);
    business = await realBusiness(admin);
    const id = async (kind: string, ref: string) => (await admin.query<{ id: string }>("select ledger.ensure_account('REAL', $1, $2, 'USDC') as id", [kind, ref])).rows[0]!.id;
    await admin.query("select ledger.post_real_journal($1, 'DEPOSIT', $2::jsonb, '{}'::jsonb)", ['test_fund:' + randomUUID(), JSON.stringify([
      { account_id: await id('EXTERNAL', 'external:test'), amount: '-20000000', currency: 'USDC' }, { account_id: await id('TREASURY', 'business_treasury_personal:' + business), amount: '20000000', currency: 'USDC' }])]);
    await rig().runner.run();
  });

  afterAll(async () => { await Promise.all([admin.end(), work.end(), payroll.end()]); });

  test('the person receives the exact salary and only the approved fee is charged', async () => {
    const before = BigInt(await escrow());
    const id = await open();
    const r = rig();
    await r.runner.run();
    expect((await row(id)).state).toBe('SUBMITTED');
    await r.runner.run();
    expect(await row(id)).toMatchObject({ state: 'COMPLETED', destination_tx: DELIVERY, received: '5' });
    const fee = (await payout(id)).fee as string;
    expect(await payout(id)).toMatchObject({ status: 'COMPLETED', tx_hash: DELIVERY, execution_route: 'starknet_forward' });
    expect(BigInt(await treasury())).toBe(20_000_000n - 5_000_000n - BigInt(fee));
    expect(BigInt(await escrow())).toBe(before);
    expect(r.verify).toHaveBeenCalledWith(expect.objectContaining({ recipient: PAYEE, minAmount: 5_000_000n, token: BASE.usdc, network: 'base-sepolia' }));
    await r.runner.run();
    expect(r.submit).toHaveBeenCalledTimes(1);
  });

  test('Stellar money is used first when there is enough', async () => {
    await work.query('select ops.record_stellar_funder_status($1, $2, 0, 900000000, $3, 50000000)', [FUNDER, 'USDC:' + FUNDER, 'route']);
    expect((await payout(await open())).execution_route).toBe('intents');
  });

  test('a fee above the approved limit, an unknown network or a stale price is never sent', async () => {
    expect((await opened('1000')).status).toBe('RAIL_BUSY');
    expect((await opened('200000', 'bsc-testnet')).status).toBe('RAIL_BUSY');
    await admin.query("update ops.forward_status set checked_at = now() - interval '1 day'");
    expect((await opened()).status).toBe('RAIL_BUSY');
    expect(await treasury()).toBe('20000000');
  });

  test('two payouts cannot spend the same Starknet money', async () => {
    await work.query('select ops.record_starknet_funder_status($1, $2, $3, 6000000, 1)', [SENDER, USDC, 'starknet-sepolia']);
    const both = await Promise.all([opened(), opened()]);
    expect(both.map((x) => x.status).sort()).toEqual(['OK', 'RAIL_BUSY']);
  });

  test('the Starknet payout worker never sees these payouts', async () => {
    const id = await open();
    expect((await work.query('select withdrawal_id from ops.starknet_withdrawals_due(50)')).rows.map((x) => x.withdrawal_id)).not.toContain(id);
    expect((await work.query('select ops.claim_starknet_withdrawal($1) as s', [id])).rows[0].s).toBe('CONFLICT');
  });

  test('a send whose answer was lost is found and never repeated', async () => {
    const id = await open();
    let n = 0;
    const r: ReturnType<typeof rig> = rig({ submit: jest.fn(async ({ calls, opId }: any) => { n += 1; r.burn(calls, opId); throw new Error('fetch failed'); }) });
    await r.runner.run();
    expect((await row(id)).state).toBe('SIGNED');
    r.clock.shift = 31_000;
    await r.worker().run();
    await r.worker().run();
    expect((await payout(id)).status).toBe('COMPLETED');
    expect(n).toBe(1);
  });

  test('a send that cannot be found waits for review with the money reserved', async () => {
    const id = await open();
    const r = rig({ submit: jest.fn(async () => { throw new Error('fetch failed'); }) });
    await r.runner.run();
    r.clock.shift = 901_000;
    await r.runner.run();
    expect(await row(id)).toMatchObject({ state: 'REVIEW', failure: 'outcome_unknown' });
    expect((await payout(id)).status).toBe('SENDING');
    expect(r.submit).toHaveBeenCalledTimes(1);
  });

  test('a refused send is retried, then everything is returned', async () => {
    const id = await open();
    const r = rig({ submit: jest.fn(async () => { throw new Error('execution error: insufficient balance'); }) });
    await r.runner.run();
    expect((await row(id)).state).toBe('QUEUED');
    r.clock.shift = 700_000;
    await r.runner.run();
    expect((await payout(id))).toMatchObject({ status: 'FAILED', failure: 'route_unavailable' });
    expect(await treasury()).toBe('20000000');
  });

  test('a price jump before sending returns the salary instead of paying short', async () => {
    const id = await open();
    const r = rig({ high: 900_000 });
    await r.runner.run();
    expect(r.submit).not.toHaveBeenCalled();
    r.clock.shift = 700_000;
    await r.runner.run();
    expect((await payout(id))).toMatchObject({ status: 'FAILED', failure: 'fee_exceeded' });
    expect(await treasury()).toBe('20000000');
  });

  test('a reverted send goes again once', async () => {
    const id = await open();
    const r = rig();
    r.state.attested = false;
    await r.runner.run();
    r.receipts.set((await row(id)).tx_hash, { blockNumber: 10, executionStatus: 'REVERTED' });
    await r.runner.run();
    expect(await row(id)).toMatchObject({ state: 'QUEUED', tx_hash: null });
    r.state.attested = true;
    await r.runner.run();
    await r.runner.run();
    expect((await payout(id)).status).toBe('COMPLETED');
    expect(r.submit).toHaveBeenCalledTimes(2);
  });

  test('Circle saying delivered is not enough without proof on the destination', async () => {
    const id = await open();
    const r = rig({ evidence: { state: 'mismatch', reason: 'amount' } });
    await r.runner.run();
    await r.runner.run();
    expect(await row(id)).toMatchObject({ state: 'REVIEW', failure: 'delivery_unverified' });
    expect((await payout(id)).status).toBe('SENDING');
  });

  test('a message for someone else is never accepted', async () => {
    const id = await open();
    const r = rig({ recipient: '0x1' });
    await r.runner.run();
    await r.runner.run();
    expect((await row(id)).state).toBe('SUBMITTED');
    expect(r.verify).not.toHaveBeenCalled();
  });

  test('a delivery stuck for an hour is renewed once, then still completes', async () => {
    const id = await open();
    const r = rig({ delivered: false });
    await r.runner.run();
    r.clock.shift = 3_700_000;
    await r.runner.run();
    await r.runner.run();
    expect(r.state.renewals).toBe(1);
    r.state.delivered = true;
    await r.runner.run();
    expect((await payout(id)).status).toBe('COMPLETED');
  });

  test('two workers send once', async () => {
    await open();
    const r = rig();
    await Promise.all([r.worker().run(), r.worker().run(), r.worker().run()]);
    expect(r.submit).toHaveBeenCalledTimes(1);
  });

  test('a treasury transfer uses the same route', async () => {
    const id = randomUUID();
    expect((await payroll.query("select bridge.open_treasury_external_payout($1, $2, 5000000, $3, 'base-sepolia', 200000) as s", [id, business, PAYEE])).rows[0].s).toBe('OK');
    const r = rig();
    await r.runner.run();
    await r.runner.run();
    expect((await admin.query('select status, tx_hash, execution_route from ops.treasury_external_payouts where transfer_id = $1', [id])).rows[0]).toEqual({ status: 'COMPLETED', tx_hash: DELIVERY, execution_route: 'starknet_forward' });
  });
});
