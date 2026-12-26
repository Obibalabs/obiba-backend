import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import pino from 'pino';
import { CIRCLE_SEPOLIA_USDC, normalizeHex, splitU256, STRK20_PAYROLL_UID, Strk20Operations } from '@obiba/starknet-service';
import { PrivatePayouts } from '../src/private-payouts';
import { realBusiness } from '../../../packages/starknet/test/business-fixture';

const PG_URL = process.env.STARKNET_PG_TEST_URL;
const describePg = PG_URL ? describe : describe.skip;
const USDC = normalizeHex(CIRCLE_SEPOLIA_USDC.address);
const PAYER = '0x9001';
const FUNDER = '0x7771';
const STELLAR = 'GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37';
const hex = () => '0x1' + randomUUID().replace(/-/g, '');

describePg('confidential salary over the private pool', () => {
  const admin = new Pool({ connectionString: PG_URL });
  const work = new Pool({ connectionString: PG_URL, options: '-c role=obiba_worker' });
  const payroll = new Pool({ connectionString: PG_URL, options: '-c role=obiba_confidential_bridge' });
  const ops = new Strk20Operations(work);
  let business: string;
  let recipient: string;
  let uid: string;
  let address: string;

  const one = async (sql: string, args: unknown[] = []) => (await admin.query(sql, args)).rows[0];
  const book = async (ref: string) => (await one(`select coalesce(sum(b.posted - b.held), 0)::text as v from ledger.accounts a join ledger.balances b on b.account_id = a.id
    where a.domain = 'REAL' and a.currency = 'USDC' and a.ref = $1`, [ref])).v as string;
  const treasury = () => book('business_treasury_personal:' + business);
  const payout = (id: string) => one('select status, wait_reason, failure, tx_hash, provider_id, refunded_units::text from ops.payroll_payouts where payout_id = $1', [id]);
  const refills = async () => (await admin.query('select units::text, state, origin from starknet.payroll_refills order by created_at, id')).rows;
  const open = async (units = 3_000_000, provider: string | null = 'starknet-strk20', id = randomUUID(), who = uid) => {
    const { rows } = await payroll.query("select bridge.open_payroll_payout($1, $2, $3, $4, $5, 'CONFIDENTIAL', $6, null, null, 0, $7) as s",
      [id, business, randomUUID(), randomUUID(), who, units, provider]);
    return { id, s: rows[0].s as string };
  };

  const rig = () => {
    const chain = { block: 1_000, held: 0n, registered: true, private: true, receipts: new Map<string, any>(), sent: [] as bigint[] };
    const fail = { submit: null as Error | null, prepare: null as Error | null, execute: 'ok' as 'ok' | 'unsent' | 'unknown' };
    const calls = { shield: 0, transfer: 0 };
    const discovered: Array<{ id: string; nullifier: string; amountUnits: string; createdBlock: number; transactionHash: string }> = [];
    const refresh = jest.fn(async (accountId: string) => {
      chain.block += 20;
      const block = { number: chain.block, hash: '0x' + chain.block.toString(16) };
      await ops.refreshNotes(accountId, STRK20_PAYROLL_UID, block, (async () => ({ registered: true, block, notes: discovered.filter((n) => n.createdBlock <= block.number) })) as never);
      return {} as never;
    });
    const land = async (operationId: string) => {
      const o = await one('select * from starknet.strk20_operations where id = $1', [operationId]);
      const inputs = (await admin.query('select n.* from starknet.strk20_note_reservations r join starknet.strk20_notes n on n.note_id = r.note_id where r.operation_id = $1', [operationId])).rows;
      const total = inputs.reduce((sum, n) => sum + BigInt(n.amount_units), 0n);
      const amount = BigInt(o.amount_units);
      chain.block += 1;
      if (o.direction === 'SHIELD') chain.held -= amount;
      const change = o.direction === 'SHIELD' ? amount : total - amount;
      if (change > 0n) discovered.push({ id: hex(), nullifier: hex(), amountUnits: change.toString(), createdBlock: chain.block, transactionHash: o.transaction_hash });
      for (const n of inputs) discovered.splice(discovered.findIndex((d) => d.id === n.note_id), 1);
      await admin.query("update starknet.strk20_operations set state = 'SUBMITTED', l2_confirmed_at = now(), l2_confirmed_block = $2 where id = $1", [operationId, chain.block]);
    };
    const agent = {
      refresh,
      prepare: jest.fn(async (intent: any) => {
        if (fail.prepare) throw fail.prepare;
        const snap = await one('select block_number, block_hash from starknet.strk20_note_snapshots where account_id = $1', [intent.accountId]);
        const held = await ops.reserve(intent, snap ? { number: Number(snap.block_number), hash: snap.block_hash } : undefined);
        return { operationId: held.id } as never;
      }),
      execute: jest.fn(async (operationId: string) => {
        const o = await one('select direction, account_id from starknet.strk20_operations where id = $1', [operationId]);
        if (fail.execute === 'unsent') { await ops.releaseUnsubmitted(operationId); throw new Error('proof unavailable'); }
        calls[o.direction === 'SHIELD' ? 'shield' : 'transfer'] += 1;
        const tx = hex();
        await ops.recordSubmission(operationId, o.account_id, tx, '0x1', { number: chain.block, hash: '0xabc' });
        if (fail.execute === 'unknown') throw new Error('timeout');
        await ops.confirmSubmission(operationId, tx);
        await land(operationId);
        return {} as never;
      }),
    };
    const submitter = {
      submit: jest.fn(async ({ calls: c }: any) => {
        if (fail.submit) throw fail.submit;
        const units = BigInt(c[0].calldata[1]);
        const txHash = normalizeHex(hex());
        chain.held += units;
        chain.sent.push(units);
        chain.receipts.set(txHash, { blockNumber: chain.block, executionStatus: 'SUCCEEDED', events: [{ fromAddress: USDC,
          keys: ['0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9', FUNDER, PAYER], data: splitU256(units) }] });
        return { txHash };
      }),
    };
    const verify = jest.fn(async ({ transactionHash }: any) => chain.private
      ? { transactionHash, blockNumber: Number((await one('select l2_confirmed_block as b from starknet.strk20_operations where transaction_hash = $1', [transactionHash])).b) } : null);
    const paused = { value: false };
    const reader = { getTransactionReceipt: async (h: string) => chain.receipts.get(normalizeHex(h)) ?? null };
    const runner = new PrivatePayouts(work, pino({ level: 'silent' }), {
      payer: { address: PAYER, publicKey: '0x55' }, funder: FUNDER, asset: USDC, agent: agent as never,
      chain: { getRegisteredViewingPublicKey: async () => (chain.registered ? '0x5' : null), verifyPrivatePayment: verify } as never,
      readers: [reader, reader] as never, submitter: submitter as never, paused: async () => paused.value,
      rpc: { getBlockNumber: async () => chain.block, callContract: async () => splitU256(chain.held) } as never,
    });
    const until = async (id: string, status: string, limit = 12) => {
      for (let i = 0; i < limit; i++) { if ((await payout(id)).status === status) return; await runner.run(); await admin.query("update ops.payroll_payouts set shield_next_at = null where status = 'PENDING'"); }
      expect((await payout(id)).status).toBe(status);
    };
    return { chain, fail, calls, agent, submitter, verify, paused, runner, until, land };
  };

  const wipe = () => admin.query('truncate starknet.accounts, starknet.payroll_payer_status, starknet.payroll_refills, starknet.payroll_payments, ops.withdrawal_consolidations, ops.payroll_payouts cascade');

  beforeEach(async () => {
    await wipe();
    await admin.query('delete from ops.consolidation_status');
    await admin.query('update ops.private_payout_policy set enabled = true, lot_units = 5000000, max_units = 50000000');
    await admin.query('update ops.consolidation_policy set enabled = true, daily_units = 5000000000');
    for (const table of ['stellar_withdrawal_policy', 'starknet_withdrawal_policy']) {
      await admin.query(`insert into ops.${table}(id, enabled, min_units, max_units, daily_units, funder_reserve_units, status_max_age_seconds)
        values (1, true, 1000000, 500000000, 5000000000, 0, 600) on conflict (id) do update set enabled = true, daily_units = 5000000000, funder_reserve_units = 0, status_max_age_seconds = 600`);
    }
    await work.query("select ops.record_starknet_funder_status($1, $2, 'starknet-sepolia', 50000000, 1)", [FUNDER, USDC]);
    await work.query("select ops.record_stellar_funder_status($1, $2, 50000000, 900000000, null, 0)", [STELLAR, 'USDC:' + STELLAR]);
    business = await realBusiness(admin);
    uid = 'uid-' + randomUUID();
    recipient = randomUUID();
    address = normalizeHex(hex());
    await admin.query("insert into identity.users(uid, display_name, email) values ($1, 'Ama', $1 || '@example.com')", [uid]);
    await admin.query(`insert into starknet.accounts(id, owner_uid, account_class, smart_account_address, stark_public_key, asset_contract, gateway_contract, ledger_contract,
      gateway_admitted, passkey_enabled, can_receive, status) values ($1, $2, 'PERSONAL', $3, '0x0', $4, '0x66', '0x67', true, true, true, 'ACTIVE')`, [recipient, uid, address, USDC]);
    const id = async (kind: string, ref: string) => (await one("select ledger.ensure_account('REAL', $1, $2, 'USDC') as id", [kind, ref])).id;
    await admin.query("select ledger.post_real_journal($1, 'DEPOSIT', $2::jsonb, '{}'::jsonb)", ['test_fund:' + randomUUID(), JSON.stringify([
      { account_id: await id('EXTERNAL', 'external:test'), amount: '-20000000', currency: 'USDC' },
      { account_id: await id('TREASURY', 'business_treasury_personal:' + business), amount: '20000000', currency: 'USDC' }])]);
  });
  afterAll(async () => { await wipe(); await Promise.all([admin.end(), work.end(), payroll.end()]); });

  test('a salary is funded in a round lot, paid privately once and settled only after the change note proves it', async () => {
    const r = rig();
    await r.runner.run();
    const escrow = BigInt(await book('payroll_escrow'));
    const settled = BigInt(await book('starknet_settlement'));
    const { id, s } = await open();
    expect(s).toBe('OK');
    expect(await treasury()).toBe('17000000');
    expect(await refills()).toEqual([{ units: '5000000', state: 'QUEUED', origin: 'FUNDER' }]);
    expect((await open(3_000_000, 'starknet-strk20', id)).s).not.toBe('FAILED');
    r.chain.private = false;
    await r.until(id, 'SHIELDING');
    for (let i = 0; i < 4; i++) await r.runner.run();
    expect(await payout(id)).toMatchObject({ status: 'SHIELDING', tx_hash: null });
    expect(BigInt(await book('payroll_escrow')) - escrow).toBe(3_000_000n);
    r.chain.private = true;
    await r.until(id, 'COMPLETED');
    expect(r.calls).toEqual({ shield: 1, transfer: 1 });
    expect(r.chain.sent).toEqual([5_000_000n]);
    expect(await payout(id)).toMatchObject({ provider_id: 'starknet-strk20', failure: null, tx_hash: expect.stringMatching(/^0x/) });
    expect(await treasury()).toBe('17000000');
    expect(BigInt(await book('payroll_escrow'))).toBe(escrow);
    expect(BigInt(await book('starknet_settlement')) - settled).toBe(3_000_000n);
    for (let i = 0; i < 3; i++) await r.runner.run();
    expect(r.calls.transfer).toBe(1);
    expect(await one('select short_units::text as s from starknet.payroll_payer_status')).toEqual({ s: '0' });
  });

  test('two salaries share one lot and never spend the same money', async () => {
    const r = rig();
    await r.runner.run();
    const opened = await Promise.all([open(2_000_000), open(2_500_000), open(2_500_000)]);
    expect(opened.map((o) => o.s)).toEqual(['OK', 'OK', 'OK']);
    expect((await refills()).reduce((sum, x) => sum + Number(x.units), 0)).toBe(10_000_000);
    for (const o of opened) await r.until(o.id, 'COMPLETED', 20);
    expect(r.calls.transfer).toBe(3);
    expect(await treasury()).toBe('13000000');
  });

  test('an attempt that never left is retried, an unknown one is never sent again', async () => {
    const r = rig();
    await r.runner.run();
    const { id } = await open();
    r.fail.execute = 'unsent';
    for (let i = 0; i < 4; i++) { await r.runner.run(); await admin.query('update ops.payroll_payouts set shield_next_at = null'); }
    expect((await payout(id)).status).toBe('PENDING');
    r.fail.execute = 'ok';
    for (let i = 0; i < 6 && r.calls.shield === 0; i++) await r.runner.run();
    expect(r.calls.shield).toBe(1);
    r.fail.execute = 'unknown';
    for (let i = 0; i < 6; i++) { await r.runner.run(); await admin.query('update ops.payroll_payouts set shield_next_at = null'); }
    expect(r.calls.transfer).toBe(1);
    expect((await payout(id)).status).toBe('SHIELDING');
    expect((await work.query("select ops.fail_private_payout($1, 'payment_not_sent') as s", [id])).rows[0].s).toBe('BUSY');
    expect((await payroll.query('select bridge.cancel_payroll_payout($1) as s', [id])).rows[0].s).toBe('BUSY');
    expect(await treasury()).toBe('17000000');
    await r.land((await one("select id from starknet.strk20_operations where direction = 'TRANSFER'")).id);
    r.fail.execute = 'ok';
    await r.until(id, 'COMPLETED');
    expect(r.calls.transfer).toBe(1);
  });

  test('a waiting salary can be cancelled once and is refunded in full', async () => {
    const r = rig();
    await r.runner.run();
    const { id } = await open();
    const cancel = async () => (await payroll.query('select bridge.cancel_payroll_payout($1) as s', [id])).rows[0].s;
    expect([await cancel(), await cancel()]).toEqual(['OK', 'OK']);
    expect(await treasury()).toBe('20000000');
    for (let i = 0; i < 5; i++) await r.runner.run();
    expect(r.calls.transfer).toBe(0);
    const again = await open();
    expect(again.s).toBe('OK');
    expect((await refills()).length).toBe(1);
  });

  test('the payer can only pay an open salary, to its own person, for the exact amount', async () => {
    const r = rig();
    await r.runner.run();
    const { id } = await open();
    for (let i = 0; i < 6 && r.calls.shield === 0; i++) await r.runner.run();
    await r.agent.refresh((await one("select id from starknet.accounts where account_class = 'PAYROLL'")).id);
    const payer = (await one("select id from starknet.accounts where account_class = 'PAYROLL'")).id;
    const snap = await one('select block_number, block_hash from starknet.strk20_note_snapshots where account_id = $1', [payer]);
    const block = { number: Number(snap.block_number), hash: snap.block_hash };
    const base = { uid: STRK20_PAYROLL_UID, accountId: payer, direction: 'TRANSFER' as const, recipientId: recipient, maxPoolFee: 1n, maxGasFee: 1n };
    await expect(ops.reserve({ ...base, amountUnits: 3_000_000n, requestKey: randomUUID() }, block)).rejects.toThrow('payroll_operation_unbound');
    const attempt = (await work.query('select ops.start_private_payout($1) as a', [id])).rows[0].a;
    await expect(ops.reserve({ ...base, amountUnits: 2_999_999n, requestKey: attempt }, block)).rejects.toThrow('payroll_operation_unbound');
    await expect(ops.reserve({ ...base, amountUnits: 3_000_000n, requestKey: attempt }, block)).resolves.toMatchObject({ state: 'PREPARED' });
    expect((await work.query('select ops.start_private_payout($1) as a', [id])).rows[0].a).toBeNull();
  });

  test('no route, no liquidity or a switched-off provider leaves the money in Treasury and nothing goes public', async () => {
    expect((await open()).s).toBe('RAIL_BUSY');
    const r = rig();
    await r.runner.run();
    expect((await open(60_000_000)).s).not.toBe('OK');
    const other = 'uid-' + randomUUID();
    await admin.query("insert into identity.users(uid, display_name, email) values ($1, 'Kofi', $1 || '@example.com')", [other]);
    expect((await open(3_000_000, 'starknet-strk20', randomUUID(), other)).s).toBe('RECIPIENT_UNAVAILABLE');
    await work.query("select ops.record_starknet_funder_status($1, $2, 'starknet-sepolia', 0, 1)", [FUNDER, USDC]);
    expect((await open()).s).toBe('RAIL_BUSY');
    await admin.query('update ops.private_payout_policy set enabled = false');
    expect((await open()).s).toBe('RAIL_BUSY');
    expect(await treasury()).toBe('20000000');
    expect((await one('select count(*)::int as n from ops.payroll_payouts')).n).toBe(0);
    expect((await one('select count(*)::int as n from ops.personal_withdrawals')).n).toBe(0);
  });

  test('a refill with an unknown outcome is held for review and pauses new salaries when money is missing', async () => {
    const r = rig();
    await r.runner.run();
    r.fail.submit = new Error('socket hang up');
    const { id } = await open();
    await r.runner.run();
    expect((await refills())[0]).toMatchObject({ state: 'SENDING' });
    await admin.query("update starknet.payroll_refills set updated_at = now() - interval '1 hour'");
    r.fail.submit = null;
    await r.runner.run();
    expect((await refills())[0]).toMatchObject({ state: 'REVIEW' });
    expect(r.submitter.submit).toHaveBeenCalledTimes(1);
    expect((await payout(id)).status).toBe('PENDING');
    await admin.query("update starknet.payroll_refills set state = 'DONE'");
    await r.runner.run();
    expect((await one('select short_units::text as s from starknet.payroll_payer_status')).s).toBe('5000000');
    expect((await open()).s).toBe('RAIL_BUSY');
  });

  test('money still on Stellar is moved for the payer without touching the salary', async () => {
    const r = rig();
    await r.runner.run();
    await work.query("select ops.record_starknet_funder_status($1, $2, 'starknet-sepolia', 1000000, 1)", [FUNDER, USDC]);
    await work.query('select ops.record_consolidation_status($1, $2, $3)', ['stellar-testnet', 'starknet-sepolia', STELLAR]);
    const { id, s } = await open();
    expect(s).toBe('OK');
    const move = await one('select id, units::text, refill_id, payroll_payout_id, state from ops.withdrawal_consolidations');
    expect(move).toMatchObject({ units: '4000000', payroll_payout_id: null, state: 'MOVING' });
    await r.runner.run();
    expect(r.submitter.submit).not.toHaveBeenCalled();
    for (const [from, to, ev] of [['START', 'APPROVE', {}], ['APPROVE', 'BURN', {}], ['BURN', 'ATTEST', { burnTx: 'a'.repeat(64) }], ['ATTEST', 'MINT', { fee: '0' }]] as const) {
      expect((await one('select ops.advance_consolidation($1, $2, null, $3, null, $4::jsonb) as ok', [move.id, from, to, JSON.stringify(ev)])).ok).toBe(true);
    }
    expect((await one("select ops.settle_consolidation($1, '0xabc') as s", [move.id])).s).toBe('OK');
    await r.until(id, 'COMPLETED');
    expect(r.chain.sent).toEqual([5_000_000n]);
    expect(await treasury()).toBe('17000000');
  });

  const returning = async (whole = false) => {
    await work.query("select ops.record_stellar_funder_status($1, $2, 0, 900000000, null, 0)", [STELLAR, 'USDC:' + STELLAR]);
    await work.query("select ops.record_return_move_status('starknet-sepolia', 'stellar-testnet', $1, 14, $2)", [FUNDER, whole]);
  };
  const openStellar = async (fee: number) => {
    const id = randomUUID();
    const { rows } = await payroll.query("select bridge.open_payroll_payout($1, $2, $3, $4, $5, 'CONFIDENTIAL', 5000000, null, null, $6, 'stellar-confidential') as s", [id, business, randomUUID(), randomUUID(), uid, fee]);
    return { id, s: rows[0].s as string };
  };
  const dueShields = async () => (await payroll.query('select payout_id from bridge.due_payroll_shields(50)')).rows.map((x) => x.payout_id);
  const settleMove = async (id: string, fee: string) => {
    for (const [from, to, ev] of [['START', 'APPROVE', {}], ['APPROVE', 'BURN', {}], ['BURN', 'ATTEST', { burnTx: '0xb1' }], ['ATTEST', 'MINT', { fee }]] as const) {
      expect((await one('select ops.advance_consolidation($1, $2, null, $3, null, $4::jsonb) as ok', [id, from, to, JSON.stringify(ev)])).ok).toBe(true);
    }
    return (await one('select ops.settle_consolidation($1, $2) as s', [id, 'c'.repeat(64)])).s;
  };

  test('Starknet money pays a Stellar Savings salary only after it has arrived, at the exact fee', async () => {
    await returning();
    expect((await payroll.query('select bridge.private_fee_needed(5000000)::text as f')).rows[0].f).not.toBeNull();
    const { id, s } = await openStellar(15_000);
    expect(s).toBe('OK');
    const move = await one('select id, units::text, fee_units::text, payroll_payout_id from ops.withdrawal_consolidations');
    expect(move).toMatchObject({ units: '5000000', payroll_payout_id: id });
    expect(await treasury()).toBe(String(15_000_000 - Number(move.fee_units)));
    expect(await dueShields()).toEqual([]);
    expect((await payroll.query('select bridge.claim_payroll_shield($1) as s', [id])).rows[0].s).toBe('BUSY');
    expect((await payroll.query('select bridge.cancel_payroll_payout($1) as s', [id])).rows[0].s).toBe('BUSY');
    expect(await settleMove(move.id, '6000')).toBe('OK');
    expect(await treasury()).toBe('14994000');
    expect(await dueShields()).toEqual([id]);
    expect((await payroll.query('select bridge.claim_payroll_shield($1) as s', [id])).rows[0].s).toBe('OK');
    expect(await treasury()).toBe('14994000');
  });

  test('a failed move refunds the whole salary and fee, and one with an unknown result is held', async () => {
    await returning();
    const a = await openStellar(15_000);
    const move = await one('select id from ops.withdrawal_consolidations');
    expect((await work.query("select ops.stop_consolidation($1, 'route_unavailable', false) as s", [move.id])).rows[0].s).toBe('OK');
    expect(await payout(a.id)).toMatchObject({ status: 'FAILED' });
    expect(await treasury()).toBe('20000000');
    const b = await openStellar(15_000);
    const held = await one("select id from ops.withdrawal_consolidations where state = 'MOVING'");
    expect((await work.query("select ops.stop_consolidation($1, 'outcome_unknown', true) as s", [held.id])).rows[0].s).toBe('OK');
    expect(await payout(b.id)).toMatchObject({ status: 'PENDING' });
    expect((await payroll.query('select bridge.cancel_payroll_payout($1) as s', [b.id])).rows[0].s).toBe('BUSY');
    expect(await dueShields()).toEqual([]);
  });

  test('a move that cannot deliver the right token is never started for a Stellar Savings salary', async () => {
    await returning(true);
    expect((await payroll.query('select bridge.private_fee_needed(5000000)::text as f')).rows).toEqual([{ f: null }]);
    const { id, s } = await openStellar(15_000);
    expect(s).toBe('OK');
    expect((await one('select count(*)::int as n from ops.withdrawal_consolidations')).n).toBe(0);
    expect((await payout(id)).status).toBe('PENDING');
    expect(await treasury()).toBe('15000000');
  });

  test('the recipient sees the business as the sender', async () => {
    const r = rig();
    await r.runner.run();
    const { id } = await open();
    await r.until(id, 'COMPLETED');
    const op = (await one("select id from starknet.strk20_operations where direction = 'TRANSFER'")).id;
    const c = await admin.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('obiba.uid', $1, true)", [uid]);
      expect((await c.query('select person from starknet.savings_history_people($1, $2::uuid[])', [recipient, [op]])).rows).toEqual([{ person: 'Shop' }]);
    } finally { await c.query('rollback'); c.release(); }
  });
});
