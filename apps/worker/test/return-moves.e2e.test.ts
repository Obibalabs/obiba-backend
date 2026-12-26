import { StrKey } from '@stellar/stellar-sdk';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { Pool } from 'pg';
import { forwardingData, readReturnMessage, returnCalls, returnFeeBps, RETURN_NETWORKS, type ReturnNetwork } from '@obiba/intents';
import { realBusiness } from '../../../packages/starknet/test/business-fixture';
import { ReturnMoves } from '../src/return-moves';

const FUNDER = 'GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR';
const PAYEE = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ';
const SENDER = '0x7771';
const NET: ReturnNetwork = { ...RETURN_NETWORKS.testnet, usdc: '0x4001' };
const word = (v: bigint | number, bytes = 32) => BigInt(v).toString(16).padStart(bytes * 2, '0');
const hash = () => (randomUUID() + randomUUID()).replace(/-/g, '');

function message(id: string, burned: bigint, maxFee: bigint, fee: bigint, over: Partial<Record<'caller' | 'mint' | 'recipient' | 'sender' | 'id', string>> = {}) {
  return '0x' + word(1, 4) + word(25, 4) + word(27, 4) + word(99) + word(BigInt(NET.tokenMessenger)) + word(5) + word(BigInt(over.caller ?? NET.forwarderId)) + word(1000, 4) + word(1000, 4) +
    word(1, 4) + word(BigInt(NET.usdc)) + word(BigInt(over.mint ?? NET.forwarderId)) + word(burned) + word(BigInt(over.sender ?? SENDER)) + word(maxFee) + word(fee) + word(0) +
    forwardingData(over.recipient ?? FUNDER, over.id ?? id).slice(2);
}

describe('Starknet to Stellar transfer message', () => {
  const id = randomUUID();
  const transfer = { id, burned: 5_007_010n, maxFee: 7_010n, sender: SENDER, recipient: FUNDER };

  test.each(['testnet', 'mainnet'] as const)('the %s forwarder bytes match its address', (env) => {
    expect('0x' + Buffer.from(StrKey.decodeContract(RETURN_NETWORKS[env].forwarder)).toString('hex')).toBe(RETURN_NETWORKS[env].forwarderId);
  });

  test('the forwarding data follows the published layout and carries the move', () => {
    const data = Buffer.from(forwardingData(FUNDER, id).slice(2), 'hex');
    expect(data.subarray(0, 28).equals(Buffer.alloc(28))).toBe(true);
    expect(data.readUInt32BE(28)).toBe(56);
    expect(data.subarray(32, 88).toString()).toBe(FUNDER);
    expect(data.subarray(88).toString('hex')).toBe(id.replace(/-/g, ''));
  });

  test('the burn names the forwarder as both receiver and caller', () => {
    const [approve, burn] = returnCalls(NET, transfer);
    expect(approve).toEqual({ contractAddress: NET.usdc, entrypoint: 'approve', calldata: [NET.tokenMessenger, '0x4c66a2', '0x0'] });
    const id256 = (at: number) => BigInt(burn!.calldata[at]!) + (BigInt(burn!.calldata[at + 1]!) << 128n);
    expect(id256(3)).toBe(BigInt(NET.forwarderId));
    expect(id256(6)).toBe(BigInt(NET.forwarderId));
    expect(id256(8)).toBe(7_010n);
  });

  test('only the exact transfer is accepted', () => {
    expect(readReturnMessage(NET, message(id, 5_007_010n, 7_010n, 7_000n), transfer)).toEqual({ nonce: word(99), fee: 7_000n });
    for (const bad of [
      message(id, 5_007_009n, 7_010n, 7_000n), message(id, 5_007_010n, 7_010n, 7_011n), message(id, 5_007_010n, 7_010n, 1n, { caller: '0x1' }),
      message(id, 5_007_010n, 7_010n, 1n, { mint: '0x1' }), message(id, 5_007_010n, 7_010n, 1n, { recipient: PAYEE }),
      message(id, 5_007_010n, 7_010n, 1n, { sender: '0x1' }), message(id, 5_007_010n, 7_010n, 1n, { id: randomUUID() }), '0x00',
    ]) expect(readReturnMessage(NET, bad, transfer)).toBeNull();
  });

  test('the fee comes from the fast route and nothing else', async () => {
    const reply = (body: unknown, ok = true) => (async () => ({ ok, status: ok ? 200 : 500, json: async () => body })) as unknown as typeof fetch;
    expect(await returnFeeBps(NET, reply([{ finalityThreshold: 1000, minimumFee: 14 }, { finalityThreshold: 2000, minimumFee: 0 }]))).toBe(14);
    expect(await returnFeeBps(NET, reply([{ finalityThreshold: 2000, minimumFee: 0 }]))).toBeNull();
    expect(await returnFeeBps(NET, reply({}, false))).toBeNull();
  });
});

const PG_URL = process.env.STARKNET_PG_TEST_URL;
const describePg = PG_URL ? describe : describe.skip;

describePg('Starknet to Stellar move for a salary', () => {
  const admin = new Pool({ connectionString: PG_URL });
  const work = new Pool({ connectionString: PG_URL, options: '-c role=obiba_worker' });
  const payroll = new Pool({ connectionString: PG_URL, options: '-c role=obiba_confidential_bridge' });
  let business: string;

  const treasury = async () => (await admin.query<{ v: string }>(`select coalesce(sum(b.posted - b.held), 0)::text as v from ledger.accounts a join ledger.balances b on b.account_id = a.id
    where a.domain = 'REAL' and a.currency = 'USDC' and a.ref = 'business_treasury_personal:' || $1`, [business])).rows[0]!.v;
  const job = async (id: string) => (await admin.query('select * from ops.withdrawal_consolidations where withdrawal_id = $1', [id])).rows[0];
  const due = async () => (await work.query('select withdrawal_id from ops.stellar_withdrawals_due(50)')).rows.map((x) => x.withdrawal_id);
  const open = async () => {
    const id = randomUUID();
    const { rows } = await payroll.query('select bridge.open_payroll_payout($1, $2, $3, $4, null, $5, 5000000, $6, $7, 10000) as s',
      [id, business, randomUUID(), randomUUID(), 'EXTERNAL_WALLET', PAYEE, 'stellar-testnet']);
    expect(rows[0].s).toBe('OK');
    return id;
  };

  const rig = (over: { submit?: jest.Mock; trusted?: string[]; fee?: bigint; attested?: (id: string) => string } = {}) => {
    const clock = { now: Date.now(), closeTime: 1_000 };
    const trusted = new Set(over.trusted ?? [PAYEE]);
    const landed = new Set<string>();
    const events: Array<{ transactionHash: string; data: string[] }> = [];
    const receipts = new Map<string, any>();
    const claimed = { value: false };
    let moveId = '';
    const signed = (kind: string) => { const h = `${kind}`.length ? hash() : hash(); return { hash: h, envelope: h, validUntil: clock.closeTime + 90 }; };
    const destination = {
      account: FUNDER, native: async () => 900_000_000n, trusts: jest.fn(async (a: string) => trusted.has(a)),
      trust: jest.fn(async () => { trusted.add(FUNDER); return signed('trust'); }), claimed: jest.fn(async () => claimed.value), claim: jest.fn(async () => signed('claim')),
      send: jest.fn(async (e: string) => { landed.add(e); return 'pending' as const; }),
      status: jest.fn(async (h: string) => ({ state: landed.has(h) ? 'success' as const : 'missing' as const, ledger: 1, fee: null, closeTime: clock.closeTime })),
    };
    const burn = (calls: any[]) => {
      const tx = '0x' + hash().slice(1);
      const c = calls[1].calldata as string[];
      events.push({ transactionHash: tx, data: [c[0]!, c[1]!, c[3]!, c[4]!, c[2]!, '0x5', '0x0', c[6]!, c[7]!, c[8]!, c[9]!, ...c.slice(11)] });
      receipts.set(tx, { blockNumber: 10, executionStatus: 'SUCCEEDED' });
      return tx;
    };
    const submit = over.submit ?? jest.fn(async ({ calls }: any) => ({ txHash: burn(calls) }));
    const renewals: string[] = [];
    const fetchImpl = (async (url: string, init?: { method?: string }) => init?.method === 'POST' ? (renewals.push(url), { ok: true }) : ({ ok: true, status: 200, json: async () => ({ messages: [{ status: 'complete', attestation: '0x' + 'a'.repeat(260),
      message: over.attested ? over.attested(moveId) : message(moveId, 5_007_010n, 7_010n, over.fee ?? 7_000n) }] }) })) as unknown as typeof fetch;
    const moves = () => new ReturnMoves(work, destination, pino({ level: 'silent' }), {
      net: NET, sender: SENDER, wholeAmount: true, submitter: { submit: submit as never }, feeBps: async () => 14, paused: async () => false, fetchImpl, now: () => clock.now,
      starknet: { getBlockNumber: async () => 5, getEvents: async () => events as never, getTransactionReceipt: async (h: string) => receipts.get(h) ?? null },
    });
    const runner = moves();
    const until = async (id: string, done: (j: any) => boolean, limit = 25) => {
      moveId = (await job(id)).id;
      for (let i = 0; i < limit; i++) { if (done(await job(id))) return; await runner.run(); }
    };
    return { renewals, runner, moves, destination, submit, burn, clock, claimed, receipts, until };
  };

  beforeEach(async () => {
    await admin.query('update ops.withdrawal_orders set withdrawal_id = null');
    await admin.query('delete from ops.withdrawal_consolidations');
    await admin.query('delete from ops.personal_withdrawals');
    await admin.query('delete from ops.consolidation_status');
    await admin.query('update ops.consolidation_policy set enabled = true, daily_units = 5000000000');
    for (const table of ['stellar_withdrawal_policy', 'starknet_withdrawal_policy']) {
      await admin.query(`insert into ops.${table}(id, enabled, min_units, max_units, daily_units, funder_reserve_units, status_max_age_seconds)
        values (1, true, 1000000, 500000000, 5000000000, 0, 600) on conflict (id) do update set enabled = true, daily_units = 5000000000, funder_reserve_units = 0, status_max_age_seconds = 600`);
    }
    await work.query('select ops.record_starknet_funder_status($1, $2, $3, 50000000, 1)', [SENDER, NET.usdc, 'starknet-sepolia']);
    await work.query('select ops.record_stellar_funder_status($1, $2, 0, 900000000, null, 0)', [FUNDER, 'USDC:' + FUNDER]);
    business = await realBusiness(admin);
    const id = async (kind: string, ref: string) => (await admin.query<{ id: string }>("select ledger.ensure_account('REAL', $1, $2, 'USDC') as id", [kind, ref])).rows[0]!.id;
    await admin.query("select ledger.post_real_journal($1, 'DEPOSIT', $2::jsonb, '{}'::jsonb)", ['test_fund:' + randomUUID(), JSON.stringify([
      { account_id: await id('EXTERNAL', 'external:test'), amount: '-20000000', currency: 'USDC' },
      { account_id: await id('TREASURY', 'business_treasury_personal:' + business), amount: '20000000', currency: 'USDC' }])]);
    await rig().runner.run();
  });

  afterAll(async () => { await Promise.all([admin.end(), work.end(), payroll.end()]); });

  test('the salary is released only after the money is claimed, at the exact fee', async () => {
    const id = await open();
    const r = rig();
    await r.until(id, (j) => j.step === 'MINT');
    expect(await due()).toEqual([]);
    await r.until(id, (j) => j.state !== 'MOVING');
    expect(await job(id)).toMatchObject({ state: 'SETTLED', step: 'DONE' });
    expect(r.submit).toHaveBeenCalledTimes(1);
    expect(r.destination.claim).toHaveBeenCalledTimes(1);
    expect(r.destination.trust).toHaveBeenCalledTimes(1);
    expect(await due()).toEqual([id]);
    expect(await treasury()).toBe('14993000');
  });

  test('a recipient who cannot receive is refunded before anything is sent', async () => {
    const id = await open();
    const r = rig({ trusted: [FUNDER] });
    await r.until(id, (j) => j.state !== 'MOVING');
    expect(await job(id)).toMatchObject({ state: 'FAILED', failure: 'no_trustline' });
    expect(r.submit).not.toHaveBeenCalled();
    expect(await treasury()).toBe('20000000');
  });

  test('a send whose answer was lost is found on the network and never repeated', async () => {
    const id = await open();
    let burned = 0;
    const r: ReturnType<typeof rig> = rig({ submit: jest.fn(async ({ calls }: any) => { burned += 1; r.burn(calls); throw new Error('fetch failed'); }) });
    await r.until(id, (j) => j.pending?.hash === 'claim');
    await r.moves().run();
    expect((await job(id)).step).toBe('BURN');
    r.clock.now += 31_000;
    await r.moves().run();
    expect((await job(id)).step).toBe('ATTEST');
    expect(burned).toBe(1);
    await r.until(id, (j) => j.state !== 'MOVING');
    expect((await job(id)).state).toBe('SETTLED');
  });

  test('a send that cannot be found goes to review with the salary still reserved', async () => {
    const id = await open();
    const r = rig({ submit: jest.fn(async () => { throw new Error('fetch failed'); }) });
    await r.until(id, (j) => j.pending?.hash === 'claim');
    r.clock.now += 901_000;
    await r.runner.run();
    expect(await job(id)).toMatchObject({ state: 'REVIEW', failure: 'outcome_unknown' });
    expect(r.submit).toHaveBeenCalledTimes(1);
    expect(await treasury()).toBe('14992990');
    expect(await due()).toEqual([]);
  });

  test('a refused send is retried, then the salary is returned', async () => {
    const id = await open();
    const r = rig({ submit: jest.fn(async () => { throw new Error('execution error: insufficient balance'); }) });
    await r.until(id, (j) => j.step === 'BURN');
    await r.runner.run();
    expect((await job(id)).pending).toBeNull();
    r.clock.now += 700_000;
    await r.runner.run();
    expect(await job(id)).toMatchObject({ state: 'FAILED', failure: 'route_unavailable' });
    expect(await treasury()).toBe('20000000');
  });

  test('two workers send once', async () => {
    const id = await open();
    const r = rig();
    await r.until(id, (j) => j.step === 'BURN');
    await Promise.all([r.moves().run(), r.moves().run(), r.moves().run()]);
    expect(r.submit).toHaveBeenCalledTimes(1);
  });

  test('money already claimed by someone else settles without a second claim', async () => {
    const id = await open();
    const r = rig();
    await r.until(id, (j) => j.step === 'MINT');
    r.claimed.value = true;
    await r.runner.run();
    expect((await job(id)).state).toBe('SETTLED');
    expect(r.destination.claim).not.toHaveBeenCalled();
  });

  test('an expired approval is renewed once an hour and the salary still arrives', async () => {
    const id = await open();
    const r = rig();
    await r.until(id, (j) => j.step === 'MINT');
    r.destination.claim.mockRejectedValue(new Error('expired'));
    await r.runner.run();
    expect(r.renewals).toEqual([]);
    r.clock.now += 3_700_000;
    await r.runner.run();
    await r.runner.run();
    expect(r.renewals).toEqual(['https://iris-api-sandbox.circle.com/v2/reattest/0x' + word(99)]);
    expect((await job(id)).state).toBe('MOVING');
    r.claimed.value = true;
    await r.runner.run();
    expect((await job(id)).state).toBe('SETTLED');
  });

  test('a message for a different transfer is never claimed', async () => {
    const id = await open();
    const r = rig({ attested: (move) => message(move, 5_007_010n, 7_010n, 7_000n, { recipient: PAYEE }) });
    await r.until(id, (j) => j.step === 'MINT', 12);
    expect((await job(id)).step).toBe('ATTEST');
    expect(r.destination.claim).not.toHaveBeenCalled();
    expect(await due()).toEqual([]);
  });
});
