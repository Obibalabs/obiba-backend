import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDb, type Harness } from './harness';

jest.setTimeout(90_000);
let db: Harness;
beforeAll(async () => { db = await startDb(); });
afterAll(() => db?.stop());

test('confidential sends can be undone and applied again', async () => {
  const sql = (n: string) => readFileSync(join(__dirname, '..', 'migrations', n), 'utf8');
  const state = async () => (await db.admin.query(
    `select (select count(*)::integer from information_schema.columns where (table_schema, table_name, column_name) in (('ops', 'savings_earn_signers', 'ref'), ('ops', 'savings_earn_operations', 'counterparty_uid'), ('ops', 'money_request_private_payments', 'confidential_send_id'))) as columns,
            (select count(*)::integer from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'ops' and p.proname ~ 'confidential_(send|sends|recipient|people|request_payment)$') as functions,
            (select pg_get_constraintdef(oid) from pg_constraint where conname = 'savings_earn_operations_verb_check') ~ 'SEND' as sends`)).rows[0];
  const before = await state();
  expect(before).toEqual({ columns: 3, functions: 6, sends: true });
  await db.admin.query(sql('0148_alert_texts.rollback.sql'));
  await db.admin.query(sql('0142_hold_request_payments.rollback.sql'));
  await db.admin.query(sql('0141_receive_without_a_confidential_account.rollback.sql'));
  await db.admin.query(sql('0140_confidential_sends.rollback.sql'));
  expect(await state()).toEqual({ columns: 0, functions: 0, sends: false });
  await db.admin.query(sql('0140_confidential_sends.sql'));
  await db.admin.query(sql('0141_receive_without_a_confidential_account.sql'));
  await db.admin.query(sql('0142_hold_request_payments.sql'));
  await db.admin.query(sql('0148_alert_texts.sql'));
  expect(await state()).toEqual(before);
});
