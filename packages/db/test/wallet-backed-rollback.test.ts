import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDb, type Harness } from './harness';

jest.setTimeout(90_000);
let db: Harness;
beforeAll(async () => { db = await startDb(); });
afterAll(() => db?.stop());

test('wallet-backed accounts can be undone and applied again, for people who already have an account', async () => {
  const sql = (n: string) => readFileSync(join(__dirname, '..', 'migrations', n), 'utf8');
  const state = async () => (await db.admin.query(
    `select to_regprocedure('ops.wallet_backed()') is not null as helper, to_regclass('ops.reconciliation_state') is not null as checks,
            (select count(*)::integer from pg_trigger where tgname in ('bind_wallet_on_personal_account', 'bind_wallet_on_chain_account', 'wallet_entries_follow_chain')) as triggers,
            pg_get_functiondef('ledger.personal_unified_activity(integer,timestamptz,text)'::regprocedure) as activity,
            pg_get_functiondef('ledger.public_account_statement(uuid,timestamptz,timestamptz,integer)'::regprocedure) as statement,
            pg_get_functiondef('ops.receive_context(text,text)'::regprocedure) as receive`)).rows[0];
  await db.admin.query("select ops.use_network('mainnet')");
  const before = await state();
  expect(before).toMatchObject({ helper: true, checks: true, triggers: 3 });
  await db.admin.query(sql('0150_wallet_backed_public_account.rollback.sql'));
  const undone = await state();
  expect(undone).toMatchObject({ helper: false, checks: false, triggers: 0 });
  expect(undone.activity).not.toContain('chain_move');
  expect(undone.statement).not.toContain('chain_move');
  expect(undone.receive).not.toContain('wallet_backed');
  await db.admin.query("insert into identity.users(uid, display_name, email, account_name) values ('uid-old-1', 'Ama', 'old@example.com', 'oldperson')");
  await db.admin.query("insert into chain.accounts(account_id, uid, status) values ('oldperson.obibajk.near', 'uid-old-1', 'active')");
  await db.admin.query(`insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref)
    values ('uid-old-1', 'PUBLIC', 1, 'Public Personal 1', 'ACTIVE', 'stellar', 'Stellar', 'USDC', 6, null, 'oldperson.obibajk.near')`);
  const ref = async () => (await db.admin.query("select ledger_ref, wallet_address from identity.personal_accounts where uid = 'uid-old-1'")).rows[0];
  await db.admin.query(sql('0150_wallet_backed_public_account.sql'));
  expect(await state()).toEqual(before);
  expect(await ref()).toEqual({ ledger_ref: 'wallet:oldperson.obibajk.near', wallet_address: 'oldperson.obibajk.near' });
  await db.admin.query(sql('0150_wallet_backed_public_account.rollback.sql'));
  expect((await ref()).ledger_ref).toBe('oldperson.obibajk.near');
});
