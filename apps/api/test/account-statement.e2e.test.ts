import { randomUUID } from 'node:crypto';
import { ConfidentialSavingsRegistry } from '@obiba/intents';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { StatementsResolver, statementRange } from '../src/modules/statements.resolver';
import { Strk20SavingsProvider } from '../src/modules/savings/strk20.provider';

let db: Harness;
let resolver: StatementsResolver;
const uid = 'uid-statement-0001';
const other = 'uid-statement-0002';
const held = randomUUID();
const friend = randomUUID();
const ref = `pa:${randomUUID()}`;
const FROM = '2026-11-01T00:00:00.000Z';
const TO = '2026-12-01T00:00:00.000Z';
let device = false;
let status = 'ACTIVE';
const req = (who = uid) => ({ identity: { uid: who, email: null, emailVerified: true, authTime: Math.floor(Date.now() / 1000) } }) as never;
const read = (from = FROM, to = TO, who = uid) => resolver.accountStatement(req(who), from, to);

async function post(kind: string, wallet: string, units: string, at: string, source: object = {}) {
  const { rows } = await db.admin.query(
    `select ledger.post_journal_internal('REAL', $1, $2, jsonb_build_array(
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', $3, 'USDC'), 'amount', $4::text, 'currency', 'USDC'),
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'EXTERNAL', 'test:out', 'USDC'), 'amount', (-($4::numeric))::text, 'currency', 'USDC')), $5::jsonb) as id`,
    [randomUUID(), kind, wallet, units, JSON.stringify(source)]);
  await db.admin.query('update ledger.journals set created_at = $2 where id = $1', [rows[0].id, at]);
}

let n = 0;
async function operation(account: string, direction: string, units: string, at: string, recipient: string | null = null, state = 'RECONCILED') {
  n += 1;
  await db.admin.query(
    `insert into starknet.strk20_operations(id, account_id, recipient_id, request_key, direction, amount_units, max_gas_fee, max_pool_fee, state, transaction_hash, l2_confirmed_at, reservation_expires_at)
     values ($1, $2, $3, $4, $5, $6, 1000, 100, $7, $8, $9, now())`,
    [randomUUID(), account, recipient, randomUUID(), direction, units, state, `0x1${n.toString(16)}`, at]);
}

beforeAll(async () => {
  db = await startDb();
  await db.admin.query('alter table ledger.journals disable trigger user');
  for (const [who, name, handle] of [[uid, 'Ama Mensah', 'ama_st'], [other, 'Kofi Boat', 'kofi_st']]) {
    await db.admin.query("insert into identity.users(uid, display_name, handle, email) values ($1, $2, $3, $1 || '@example.com')", [who, name, handle]);
  }
  for (const [type, label, decimals, ledger] of [['PUBLIC', 'Public', 6, ref], ['CONFIDENTIAL', 'Confidential', 7, null]] as const) {
    await db.admin.query(
      `insert into identity.personal_accounts(uid, account_type, slot, label, network, network_name, asset, asset_decimals, status, ledger_ref)
       values ($1, $2, 1, $3, 'stellar-testnet', 'Stellar Testnet', 'USDC', $4, 'ACTIVE', $5)`, [uid, type, label, decimals, ledger]);
  }
  for (const [id, owner, address, units] of [[held, uid, '0x5001', '3000000'], [friend, other, '0x5002', '0']]) {
    await db.admin.query(
      `insert into starknet.accounts(id, owner_uid, account_class, smart_account_address, stark_public_key, asset_contract, gateway_contract, ledger_contract,
         passkey_enabled, gateway_admitted, can_receive, status, public_balance_units) values ($1, $2, 'PERSONAL', $3, '0x1', '0x65', '0x66', '0x67', true, true, true, 'ACTIVE', $4)`,
      [id, owner, address, units]);
  }
  await post('DEPOSIT', ref, '10000000', '2026-10-20T10:00:00Z');
  await post('PERSONAL_PAYMENT_SENT', ref, '-2500000', '2026-11-05T10:00:00Z', { counterparty_label: 'Kofi Boat' });
  await post('STARKNET_DEPOSIT', `starknet:${held}`, '4000000', '2026-11-10T10:00:00Z');
  await post('STARKNET_DRAW', `starknet:${held}`, '-1000000', '2026-11-12T10:00:00Z');
  await post('NETWORK_FUNDING', ref, '1000000', '2026-11-12T10:00:00Z');
  await post('PERSONAL_PAYMENT_RECEIVED', ref, '700000', TO);
  await operation(held, 'SHIELD', '5000000', '2026-10-25T10:00:00Z');
  await operation(held, 'TRANSFER', '1000000', '2026-11-06T10:00:00Z', friend);
  await operation(friend, 'TRANSFER', '250000', '2026-11-07T10:00:00Z', held);
  await operation(held, 'WITHDRAW', '500000', '2026-12-02T10:00:00Z');
  await db.admin.query("insert into starknet.strk20_note_snapshots(account_id, block_number, block_hash) values ($1, 200, '0xabc')", [held]);
  await db.admin.query(
    `insert into starknet.strk20_notes(note_id, account_id, nullifier, amount_units, created_block, verified_block, verified_block_hash, created_tx_hash)
     values ('0xaa', $1, '0xaaf', 3750000, 100, 200, '0xabc', '0x9')`, [held]);

  const real = new Strk20SavingsProvider({ enabled: true } as never, db.as.app, {} as never);
  const server = { id: 'one', chain: 'one', describeAccount: async () => ({ providerId: 'one', status, accountRef: held, balanceSource: 'LEDGER', asset: { decimals: 6 } }), readStatement: real.readStatement.bind(real) };
  const onDevice = { id: 'two', chain: 'two', describeAccount: async () => ({ providerId: 'two', status: device ? 'ACTIVE' : 'ABSENT', accountRef: 'x', balanceSource: 'DEVICE', asset: { decimals: 7 } }) };
  resolver = new StatementsResolver(db.as.app, { registry: new ConfidentialSavingsRegistry([server, onDevice] as never) } as never);
}, 180_000);
afterAll(async () => { await db?.stop(); });

test('one statement holds every account and each one adds up', async () => {
  const [open, hidden, ...rest] = await read();
  expect(rest).toHaveLength(0);
  expect(open).toMatchObject({ name: 'Public', confidential: false, decimals: 6, openingUnits: '10000000', closingUnits: '11500000', needsDevice: false });
  expect(open!.rows.map((r) => [r.kind, r.units, r.label])).toEqual([['PERSONAL_PAYMENT_SENT', '-2500000', 'Kofi Boat'], ['STARKNET_DEPOSIT', '4000000', null]]);
  expect(hidden).toMatchObject({ name: 'Confidential', confidential: true, decimals: 7, openingUnits: '50000000', closingUnits: '42500000' });
  expect(hidden!.rows.map((r) => [r.kind, r.units, r.label])).toEqual([['SAVINGS_SEND', '-10000000', 'Kofi Boat'], ['SAVINGS_RECEIVE', '2500000', 'Kofi Boat']]);
  for (const s of [open!, hidden!]) expect(s.rows.reduce((sum, r) => sum + BigInt(r.units), BigInt(s.openingUnits!))).toBe(BigInt(s.closingUnits!));
});

test('the last moment of a period belongs to the next one', async () => {
  const [open] = await read(TO, '2026-12-27T00:00:00.000Z');
  expect(open).toMatchObject({ openingUnits: '11500000', closingUnits: '12200000' });
  expect(open!.rows.map((r) => r.kind)).toEqual(['PERSONAL_PAYMENT_RECEIVED']);
});

test('a move split across the end of a period is shown instead of lost', async () => {
  await db.admin.query("update ledger.journals set created_at = '2026-12-01T00:00:01Z' where kind = 'NETWORK_FUNDING'");
  const [open] = await read();
  expect(open!.rows.at(-1)).toMatchObject({ kind: 'BETWEEN_BALANCES', units: '-1000000' });
  expect(open!.rows.reduce((sum, r) => sum + BigInt(r.units), BigInt(open!.openingUnits!))).toBe(BigInt(open!.closingUnits!));
  await db.admin.query("update ledger.journals set created_at = '2026-11-12T10:00:00Z' where kind = 'NETWORK_FUNDING'");
});

test('balances are left out when the records do not match the money held', async () => {
  await operation(held, 'SHIELD', '300000', '2026-11-20T10:00:00Z');
  await db.admin.query('update starknet.accounts set public_balance_units = 2000000 where id = $1', [held]);
  const [open, hidden] = await read();
  expect(open).toMatchObject({ openingUnits: null, closingUnits: null });
  expect(open!.rows).toHaveLength(2);
  expect(hidden).toMatchObject({ openingUnits: null, closingUnits: null });
  await db.admin.query('delete from starknet.strk20_operations where amount_units = 300000');
  await db.admin.query('update starknet.accounts set public_balance_units = 3000000 where id = $1', [held]);
});

test('says when part of the statement must be read on the device', async () => {
  device = true;
  expect((await read()).at(-1)).toMatchObject({ confidential: true, needsDevice: true });
  device = false;
});

test('stops instead of leaving money out when an account cannot be read', async () => {
  status = 'FAILED';
  await expect(read()).rejects.toMatchObject({ extensions: { code: 'SERVICE_PAUSED' } });
  status = 'ACTIVE';
});

test('nobody reads another person', async () => {
  await expect(read(FROM, TO, other)).rejects.toMatchObject({ extensions: { code: 'SERVICE_PAUSED' } });
  const c = await db.as.app.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('obiba.uid', $1, true)", [other]);
    const account = (await db.admin.query('select id from identity.personal_accounts where ledger_ref = $1', [ref])).rows[0].id;
    expect((await c.query('select ledger.public_account_statement($1, $2, $3, 10) as s', [account, FROM, TO])).rows).toEqual([{ s: null }]);
    expect((await c.query('select starknet.savings_statement($1, $2, $3, 10) as s', [held, FROM, TO])).rows).toEqual([{ s: null }]);
    await c.query('rollback');
  } finally { c.release(); }
});

test('periods must be real, not in the future and at most a year', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  expect(statementRange('2025-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z', now).from.toISOString()).toBe('2025-12-27T00:00:00.000Z');
  for (const [from, to] of [['2026-12-01', TO], [TO, FROM], ['2025-11-01T00:00:00.000Z', TO], ['2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z'], ['2026-13-01T00:00:00.000Z', TO]]) {
    expect(() => statementRange(from!, to!, now)).toThrow();
  }
});
