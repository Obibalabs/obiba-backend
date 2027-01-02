import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withUserTx } from '../src';
import { startDb, type Harness } from './harness';

let h: Harness;
let seq = 0;

type Person = { uid: string; savings: string };
type Row = { request_id: string; status: string; paying: boolean; privacy: string | null };

const USDC = '0x512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const hex = () => (++seq).toString(16).padStart(32, '0');
const as = <T>(uid: string, fn: (c: PoolClient) => Promise<T>) => withUserTx(h.as.app, uid, fn);
const ok = (uid: string, sql: string, params: unknown[]) => as(uid, (c) => c.query<{ ok: boolean }>(sql, params)).then((r) => r.rows[0]!.ok);

async function person(tag: string): Promise<Person> {
  const uid = `uid-${tag}-${++seq}`;
  const handle = `${tag}${seq}`;
  await h.admin.query('insert into identity.users(uid, display_name, phone_e164, email, handle, account_name) values ($1, $2, $3, $4, $5, $5)', [
    uid, `Name ${tag}`, `+23320${String(1000000 + seq)}`, `${handle}@example.com`, handle,
  ]);
  await h.admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [`${handle}.obibajk.near`, uid]);
  const savings = randomUUID();
  await h.admin.query(
    `insert into starknet.accounts(id, owner_uid, account_class, smart_account_address, asset_contract, status, passkey_enabled, gateway_admitted,
       can_receive, public_balance_units, last_synced_block, stark_public_key, gateway_contract, ledger_contract)
     values ($1, $2, 'PERSONAL', $3, $4, 'ACTIVE', true, true, true, 0, 100, '0x1', '0x1001', '0x1002')`,
    [savings, uid, '0x1' + savings.replace(/-/g, ''), USDC],
  );
  return { uid, savings };
}

async function ask(from: Person, to: Person, privacy: string | null): Promise<string> {
  const id = hex();
  await as(from.uid, (c) => c.query('select ops.create_money_request($1, $2, 1000000, null, $3)', [id, to.uid, privacy]));
  await as(to.uid, (c) => c.query("select ops.respond_money_request($1, 'ALLOW_ONCE')", [id]));
  return id;
}

async function operation(payer: Person, to: Person, units = '1000000', ttl = '5 minutes'): Promise<string> {
  const id = randomUUID();
  await h.admin.query(
    `insert into starknet.strk20_operations(id, account_id, recipient_id, request_key, direction, amount_units, max_gas_fee, max_pool_fee, reservation_expires_at)
     values ($1, $2, $3, $4, 'TRANSFER', $5, 1, 1, now() + $6::interval)`,
    [id, payer.savings, to.savings, randomUUID(), units, ttl],
  );
  return id;
}

const begin = (payer: Person, request: string, op: string) => ok(payer.uid, 'select ops.begin_savings_request_payment($1, $2) as ok', [request, op]);
const submit = (op: string) => h.as.worker.query("update starknet.strk20_operations set state = 'SUBMITTED', transaction_hash = $2 where id = $1", [op, '0x1' + op.replace(/-/g, '')]);
const accept = (op: string) => h.as.worker.query('update starknet.strk20_operations set l2_confirmed_at = now() where id = $1', [op]);
const drop = (op: string) => h.as.worker.query("update starknet.strk20_operations set state = 'EXPIRED' where id = $1", [op]);
const publiclyPayable = (uid: string, id: string) => as(uid, (c) => c.query('select * from ops.payable_money_request($1)', [id])).then((r) => r.rowCount);
const privatelyPayable = (uid: string, id: string) => h.admin.query('select * from bridge.private_request_terms($1, $2)', [id, uid]).then((r) => r.rowCount);
const row = async (uid: string, id: string) =>
  (await as(uid, (c) => c.query<Row>('select * from ops.my_money_requests(100)'))).rows.find((r) => r.request_id === id)!;

beforeAll(async () => {
  h = await startDb();
  await h.admin.query('update ops.request_policy set max_first_asks_per_day = 1000, max_requests_per_day = 1000, max_inbox_asks_per_day = 1000');
}, 180_000);

afterAll(async () => {
  await h?.stop();
});

describe('how a request may be paid', () => {
  it.each([
    [null, 1, 1],
    ['PUBLIC', 1, 0],
    ['CONFIDENTIAL', 0, 1],
  ])('a request marked %s opens only the routes it allows', async (privacy, open, hidden) => {
    const [ama, kofi] = [await person('ama'), await person('kofi')];
    const id = await ask(ama, kofi, privacy);
    expect(await publiclyPayable(kofi.uid, id)).toBe(open);
    expect(await privatelyPayable(kofi.uid, id)).toBe(hidden);
    expect((await row(kofi.uid, id)).privacy).toBe(privacy);
    expect((await row(ama.uid, id)).privacy).toBe(privacy);
  });

  it('refuses an unknown choice, and keeps the older call working', async () => {
    const [ama, kofi] = [await person('ama'), await person('kofi')];
    await expect(ask(ama, kofi, 'SECRET')).rejects.toThrow(/violates check/);
    const id = hex();
    await as(ama.uid, (c) => c.query('select ops.create_money_request($1, $2, 1000000, null)', [id, kofi.uid]));
    expect((await row(ama.uid, id)).privacy).toBeNull();
  });

  it('a public transfer prepared for a confidential request can never be submitted', async () => {
    const [ama, kofi] = [await person('ama'), await person('kofi')];
    for (const [privacy, allowed] of [['CONFIDENTIAL', false], [null, true]] as const) {
      const id = await ask(ama, kofi, privacy);
      const op = hex();
      await h.admin.query(
        `insert into ops.prepared_ops(op_id, uid, account_id, kind, receiver, amount, expires_at_ns, canonical, needs_guardian, status, money_request_id)
         select $1, $2, p.account_id, 'Transfer', r.account_id, 1000000, 1, '{}', false, 'PREPARED', $4
           from chain.accounts p, chain.accounts r where p.uid = $2 and r.uid = $3`, [op, kofi.uid, ama.uid, id]);
      expect(await ok(kofi.uid, 'select ops.money_request_submittable($1) as ok', [op])).toBe(allowed);
    }
  });
});

describe('paying a request from Confidential money', () => {
  it('marks the request paid once the transfer is accepted, and tells the requester once', async () => {
    const [ama, kofi] = [await person('ama'), await person('kofi')];
    const id = await ask(ama, kofi, 'CONFIDENTIAL');
    const op = await operation(kofi, ama);
    expect(await begin(kofi, id, op)).toBe(true);
    expect(await begin(kofi, id, op)).toBe(true);
    await submit(op);
    expect(await row(kofi.uid, id)).toMatchObject({ status: 'PENDING', paying: true });
    await accept(op);
    await h.as.worker.query("update starknet.strk20_operations set state = 'RECONCILED' where id = $1", [op]);
    expect(await row(ama.uid, id)).toMatchObject({ status: 'PAID', paying: false });
    const mail = await h.admin.query("select 1 from infra.outbox where payload->>'dedupe' = $1", [`money-request:${id}:paid`]);
    expect(mail.rowCount).toBe(1);
  });

  it('never claims a public-only request, a wrong amount, a wrong person or someone else\u2019s transfer', async () => {
    const [ama, kofi, esi] = [await person('ama'), await person('kofi'), await person('esi')];
    const open = await ask(ama, kofi, null);
    expect(await ok(kofi.uid, 'select ops.savings_request_payable($1, $2, 1000000) as ok', [open, ama.savings])).toBe(true);
    expect(await ok(kofi.uid, 'select ops.savings_request_payable($1, $2, 999999) as ok', [open, ama.savings])).toBe(false);
    const tries: Array<[string, string]> = [[await ask(ama, kofi, 'PUBLIC'), ''], [open, '999999'], [open, 'esi']];
    for (const [id, how] of tries) {
      const op = await operation(kofi, how === 'esi' ? esi : ama, how === '999999' ? how : undefined);
      expect(await begin(kofi, id, op)).toBe(false);
      await drop(op);
    }
    const op = await operation(kofi, ama);
    expect(await begin(esi, open, op)).toBe(false);
    expect((await row(kofi.uid, open)).paying).toBe(false);
  });

  it('holds the request while the transfer is on its way and frees it when the transfer fails', async () => {
    const [ama, kofi] = [await person('ama'), await person('kofi')];
    const id = await ask(ama, kofi, null);
    const first = await operation(kofi, ama);
    expect(await begin(kofi, id, first)).toBe(true);
    expect(await publiclyPayable(kofi.uid, id)).toBe(0);
    expect(await privatelyPayable(kofi.uid, id)).toBe(0);
    await drop(first);
    expect(await publiclyPayable(kofi.uid, id)).toBe(1);
    const second = await operation(kofi, ama);
    expect(await begin(kofi, id, second)).toBe(true);
    await submit(second);
    await accept(second);
    expect((await row(ama.uid, id)).status).toBe('PAID');
  });

  it('frees a request left behind by a payment that was never approved, but not one already sent', async () => {
    const [ama, kofi, esi] = [await person('ama'), await person('kofi'), await person('esi')];
    const left = await ask(ama, kofi, null);
    const idle = await operation(kofi, ama);
    await begin(kofi, left, idle);
    const sent = await ask(ama, esi, null);
    const moving = await operation(esi, ama);
    await begin(esi, sent, moving);
    await submit(moving);
    await h.admin.query("update starknet.strk20_operations set reservation_expires_at = now() - interval '1 second' where id = any($1)", [[idle, moving]]);
    expect((await row(kofi.uid, left)).paying).toBe(false);
    expect((await row(esi.uid, sent)).paying).toBe(true);
    expect((await h.admin.query('select state from starknet.strk20_operations where id = $1', [idle])).rows[0].state).toBe('EXPIRED');
    expect(await publiclyPayable(kofi.uid, left)).toBe(1);
  });
});
