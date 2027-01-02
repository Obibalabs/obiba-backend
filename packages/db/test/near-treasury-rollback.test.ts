import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDb, type Harness } from './harness';

jest.setTimeout(90_000);
let db: Harness;
beforeAll(async () => { db = await startDb(); });
afterAll(() => db?.stop());

test('the NEAR Treasury change can be undone and applied again', async () => {
  const sql = (n: string) => readFileSync(join(__dirname, '..', 'migrations', n), 'utf8');
  const state = async () => (await db.admin.query(
    `select (select count(*)::integer from pg_tables where schemaname = 'ops' and (tablename like 'treasury\\_order%' or tablename in ('treasury_moves', 'treasury_businesses'))) as tables,
            (select count(*)::integer from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('ops', 'bridge') and p.proname ~ 'near_(treasury|payout|order)|treasury_(order|line)') as functions,
            pg_get_functiondef('bridge.claim_payroll_shield(uuid)'::regprocedure) ~ 'near-confidential' as excluded`)).rows[0];
  const before = await state();
  expect(before).toMatchObject({ tables: 5, excluded: true });
  await db.admin.query(sql('0147_launch_safeguards.rollback.sql'));
  await db.admin.query(sql('0139_near_treasury_payroll.rollback.sql'));
  expect(await state()).toEqual({ tables: 0, functions: 0, excluded: false });
  await db.admin.query(sql('0143_fund_near_treasury.rollback.sql'));
  await db.admin.query(sql('0143_fund_near_treasury.sql'));
  await db.admin.query(sql('0139_near_treasury_payroll.sql'));
  await db.admin.query(sql('0147_launch_safeguards.sql'));
  expect(await state()).toEqual(before);
});
