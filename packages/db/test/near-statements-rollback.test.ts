import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDb, type Harness } from './harness';

jest.setTimeout(90_000);
let db: Harness;
beforeAll(async () => { db = await startDb(); });
afterAll(() => db?.stop());

test('statements and salary evidence can be undone and applied again', async () => {
  const sql = (n: string) => readFileSync(join(__dirname, '..', 'migrations', n), 'utf8');
  const state = async () => (await db.admin.query(
    `select (select count(*)::integer from information_schema.columns where table_schema = 'ops' and table_name = 'savings_earn_operations' and column_name in ('settled_units', 'settled_at')) as columns,
            to_regprocedure('ops.my_confidential_moves()') is not null as moves,
            to_regprocedure('bridge.treasury_books(text)') is not null as books,
            pg_get_functiondef('ops.payroll_settlement_problem(ops.payroll_payouts)'::regprocedure) as settled,
            pg_get_functiondef('ops.salary_evidence_for(text,text[])'::regprocedure) as evidence`)).rows[0];
  await db.admin.query(sql('0147_launch_safeguards.rollback.sql'));
  const before = await state();
  expect(before).toMatchObject({ columns: 2, moves: true, books: true });
  expect(before.settled).toContain('near-confidential');
  expect(before.evidence).toContain('self_funded_treasury');
  await db.admin.query(sql('0145_near_statements_and_salary_evidence.rollback.sql'));
  const undone = await state();
  expect(undone).toMatchObject({ columns: 0, moves: false, books: false });
  expect(undone.settled).not.toContain('near-confidential');
  expect(undone.evidence).not.toContain('self_funded_treasury');
  await db.admin.query(sql('0145_near_statements_and_salary_evidence.sql'));
  expect(await state()).toEqual(before);
  await db.admin.query(sql('0147_launch_safeguards.sql'));
});

test('it also applies when the newer tables belong to someone else, as on the server', async () => {
  const sql = (n: string) => readFileSync(join(__dirname, '..', 'migrations', n), 'utf8');
  await db.admin.query(sql('0145_near_statements_and_salary_evidence.rollback.sql'));
  const tables = ['treasury_businesses', 'treasury_orders', 'treasury_order_approvals', 'treasury_order_lines', 'treasury_moves'];
  for (const t of tables) await db.admin.query(`alter table ops.${t} owner to test`);
  await db.admin.query(sql('0145_near_statements_and_salary_evidence.sql'));
  const c = await db.admin.connect();
  try {
    await c.query('set role obiba_migrator');
    for (const t of tables) await c.query(`select count(*) from ops.${t}`);
    expect((await c.query("select ops.self_funded_treasury('x', 'y', now()) as f")).rows[0].f).toBe(false);
    await c.query('reset role');
  } finally { c.release(); }
  expect((await db.admin.query("select count(*)::integer as n from pg_policies where policyname = 'evidence_read'")).rows[0].n).toBe(5);
  await db.admin.query(sql('0145_near_statements_and_salary_evidence.rollback.sql'));
  expect((await db.admin.query("select count(*)::integer as n from pg_policies where policyname = 'evidence_read'")).rows[0].n).toBe(0);
});

test('shared record access can be undone and applied again', async () => {
  const sql = (n: string) => readFileSync(join(__dirname, '..', 'migrations', n), 'utf8');
  const state = async () => (await db.admin.query("select (select count(*)::integer from pg_tables where schemaname = 'ops' and tablename like 'record\\_access%') as tables, (select count(*)::integer from pg_proc where proname ~ 'record_access|may_share_records') as functions")).rows[0];
  expect(await state()).toEqual({ tables: 2, functions: 8 });
  await db.admin.query(sql('0146_record_access.rollback.sql'));
  expect(await state()).toEqual({ tables: 0, functions: 0 });
  await db.admin.query(sql('0146_record_access.sql'));
  expect(await state()).toEqual({ tables: 2, functions: 8 });
});
