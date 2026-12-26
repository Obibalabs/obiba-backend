import { randomBytes, randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { CIRCLE_SEPOLIA_USDC, normalizeHex } from '../src/assets';
import { Strk20Registrations } from '../src/strk20-registrations';

const pgUrl = process.env.STARKNET_PG_TEST_URL;
const describePg = pgUrl ? describe : describe.skip;
const asset = normalizeHex(CIRCLE_SEPOLIA_USDC.address);

describePg('Savings payments to someone with no Savings yet', () => {
  const admin = new Pool({ connectionString: pgUrl });
  const app = new Pool({ connectionString: pgUrl, options: '-c role=obiba_app' });
  const worker = new Pool({ connectionString: pgUrl, options: '-c role=obiba_worker' });
  const ids: Record<string, string> = {};
  const full = (name: string) => `${name}-test-user`;
  const near = (name: string) => `u-${name.padEnd(10, 'x')}.near`;

  const as = async <T>(uid: string, run: (client: PoolClient) => Promise<T>): Promise<T> => {
    const client = await app.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('obiba.uid', $1, true)`, [full(uid)]);
      const out = await run(client);
      await client.query('commit');
      return out;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  };
  const hold = (uid = 'ama', to = near('kofi'), units = '500000', id = randomBytes(16).toString('hex'), client = randomUUID()) =>
    as(uid, async (c) => (await c.query<{ payment_id: string }>('select * from ops.create_savings_pending($1,$2,$3,$4,$5,604800,20)',
      [id, client, to, units, randomBytes(32).toString('base64url')])).rows[0]!.payment_id);
  const ready = (uid: string) => as(uid, async (c) => (await c.query<{ n: number }>('select ops.ready_savings_pending(259200) as n')).rows[0]!.n);
  const begin = (uid: string, payment: string, op: string) =>
    as(uid, async (c) => (await c.query<{ ok: boolean }>('select ops.begin_savings_pending($1,$2) as ok', [payment, op])).rows[0]!.ok);
  const state = async (id: string) => (await admin.query('select state, tx_hash, savings_operation_id from ops.private_pending_payments where payment_id = $1', [id])).rows[0];
  const transfer = async (from = 'ama', to = 'kofi', units = '500000') => {
    const id = randomUUID();
    await admin.query(
      `insert into starknet.strk20_operations(id, account_id, recipient_id, request_key, direction, amount_units, max_gas_fee, max_pool_fee, state, reservation_expires_at)
       values ($1,$2,$3,$4,'TRANSFER',$5,1000,100,'PREPARED', now() + interval '10 minutes')`, [id, ids[from], ids[to], randomUUID(), units]);
    return id;
  };
  const move = (id: string, to: string, confirmed = false) => admin.query(
    `update starknet.strk20_operations set state = $2, transaction_hash = case when $2 in ('EXPIRED') then transaction_hash else coalesce(transaction_hash, $3) end,
       l2_confirmed_at = case when $4 then now() else l2_confirmed_at end where id = $1`, [id, to, '0x' + id.replace(/-/g, '').replace(/^0+/, '1'), confirmed]);
  const history = (uid: string) => as(uid, async (c) => {
    const rows = (await c.query('select * from starknet.strk20_savings_history($1)', [ids[uid]])).rows;
    const people = (await c.query('select * from starknet.savings_history_people($1,$2)', [ids[uid], rows.map((r) => r.id)])).rows;
    return rows.map((r) => ({ ...r, ...people.find((p) => p.id === r.id) }));
  });

  beforeEach(async () => {
    await admin.query('truncate starknet.accounts, ops.private_pending_payments, ops.money_requests, ops.notifications, chain.accounts cascade');
    let n = 0x500;
    for (const uid of ['ama', 'kofi', 'esi']) {
      ids[uid] = randomUUID();
      n += 1;
      await admin.query(`insert into identity.users(uid, display_name, email, handle) values ($1,$2,$2 || '@example.com',$2) on conflict (uid) do nothing`, [full(uid), uid]);
      await admin.query(`insert into chain.accounts(account_id, uid, status) values ($1,$2,'active')`, [near(uid), full(uid)]);
      await admin.query(
        `insert into starknet.accounts(id,owner_uid,account_class,smart_account_address,stark_public_key,asset_contract,gateway_contract,ledger_contract,
           passkey_enabled,can_receive,gateway_admitted,status) values ($1,$2,'PERSONAL',$3,'0x0',$4,'0x66','0x67',true,true,true,'ACTIVE')`,
        [ids[uid], full(uid), '0x' + n.toString(16), asset]);
    }
  });
  afterAll(() => Promise.all([admin.end(), app.end(), worker.end()]));

  it('holds nothing of the sender, waits for the person, then settles with the transfer', async () => {
    const id = await hold();
    expect((await state(id)).state).toBe('AWAITING_RECIPIENT_ENROLLMENT');
    expect((await admin.query('select count(*)::int as n from starknet.strk20_operations')).rows[0].n).toBe(0);
    expect(await ready('kofi')).toBe(1);
    expect((await state(id)).state).toBe('READY_FOR_SETTLEMENT');
    const op = await transfer();
    expect(await begin('ama', id, op)).toBe(true);
    await move(op, 'SUBMITTED');
    expect((await state(id)).state).toBe('SETTLEMENT_PROCESSING');
    await move(op, 'SUBMITTED', true);
    expect(await state(id)).toMatchObject({ state: 'COMPLETED', tx_hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('does not let a sender or a stranger mark the person ready', async () => {
    const id = await hold();
    expect(await ready('ama')).toBe(0);
    expect(await ready('esi')).toBe(0);
    expect((await state(id)).state).toBe('AWAITING_RECIPIENT_ENROLLMENT');
  });

  it('only settles with the sender\'s own transfer, to that person, for that amount', async () => {
    const id = await hold();
    expect(await begin('ama', id, await transfer())).toBe(false);
    await admin.query('delete from starknet.strk20_operations');
    await ready('kofi');
    for (const [from, to, units] of [['ama', 'kofi', '400000'], ['ama', 'esi', '500000'], ['esi', 'kofi', '500000']] as const) {
      await admin.query('delete from starknet.strk20_operations');
      expect(await begin('ama', id, await transfer(from, to, units))).toBe(false);
    }
    await admin.query('delete from starknet.strk20_operations');
    const good = await transfer();
    expect(await begin('esi', id, good)).toBe(false);
    expect(await begin('ama', id, good)).toBe(true);
    expect(await begin('ama', id, good)).toBe(false);
  });

  it('can be sent again after an unfinished try, and fails cleanly on a reverted one', async () => {
    const id = await hold();
    await ready('kofi');
    const first = await transfer();
    await begin('ama', id, first);
    await move(first, 'EXPIRED');
    expect(await state(id)).toMatchObject({ state: 'READY_FOR_SETTLEMENT', savings_operation_id: null });
    const second = await transfer();
    expect(await begin('ama', id, second)).toBe(true);
    await move(second, 'SUBMITTED');
    await move(second, 'REVERTED');
    expect((await state(id)).state).toBe('FAILED');
  });

  it('keeps device payments and Savings payments apart', async () => {
    const id = await hold();
    await admin.query(`update ops.private_pending_payments set rail = 'DEVICE' where payment_id = $1`, [id]);
    expect(await ready('kofi')).toBe(0);
    await admin.query(`update ops.private_pending_payments set rail = 'SAVINGS' where payment_id = $1`, [id]);
    await admin.query('select bridge.promote_private_pending($1, extract(epoch from now())::bigint)', [full('kofi')]);
    expect((await state(id)).state).toBe('AWAITING_RECIPIENT_ENROLLMENT');
  });

  it('returns the same payment for a repeated request and refuses paying yourself', async () => {
    const client = randomUUID();
    const first = await hold('ama', near('kofi'), '500000', undefined, client);
    expect(await hold('ama', near('kofi'), '500000', undefined, client)).toBe(first);
    await expect(hold('ama', near('ama'))).rejects.toThrow('PENDING_RECIPIENT_UNKNOWN');
  });

  it('shows a received payment as soon as it is confirmed, with the person and the request', async () => {
    const op = await transfer();
    await move(op, 'SUBMITTED');
    expect(await history('kofi')).toEqual([]);
    await move(op, 'SUBMITTED', true);
    expect(await history('kofi')).toMatchObject([{ direction: 'RECEIVED', state: 'L2_CONFIRMED', person: '@ama', requested: false }]);
    expect(await history('ama')).toMatchObject([{ direction: 'TRANSFER', person: '@kofi', requested: false }]);
    const stranger = await as('esi', async (c) => (await c.query('select * from starknet.savings_history_people($1,$2)', [ids.kofi, [op]])).rows);
    expect(stranger).toEqual([]);
  });

  it('opens one registration at a time, for the owner only, and frees a stale one', async () => {
    const registrations = new Strk20Registrations(worker);
    await expect(registrations.open(ids.kofi!, full('ama'))).rejects.toThrow('unavailable');
    const { id, account } = await registrations.open(ids.kofi!, full('kofi'));
    expect(account).toMatchObject({ id: ids.kofi, uid: full('kofi') });
    await expect(registrations.open(ids.kofi!, full('kofi'))).rejects.toThrow('unavailable');
    await admin.query(`update starknet.strk20_registrations set created_at = now() - interval '11 minutes' where id = $1`, [id]);
    const again = await registrations.open(ids.kofi!, full('kofi'));
    await registrations.submitted(again.id, '0xabc');
    await expect(registrations.submitted(again.id, '0xabd')).rejects.toThrow('unavailable');
  });
});
