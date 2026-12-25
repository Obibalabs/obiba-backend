import { randomUUID } from 'node:crypto';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { withUserTx } from '@obiba/db';
import { PersonalAccountsService } from '../src/modules/personal-accounts.service';

let db: Harness;
let service: PersonalAccountsService;
const payer = 'uid-public-payer1';
const recipient = 'uid-public-recip1';
const source = randomUUID();
const sourceRef = `pa:${source}`;

const add = (id: string, uid: string, type: 'PUBLIC' | 'CONFIDENTIAL', ref: string | null) => db.admin.query(
  `insert into identity.personal_accounts(id, uid, account_type, slot, label, network, network_name, asset, asset_decimals, status, ledger_ref)
   values ($1, $2, $3, 1, $4, 'stellar-testnet', 'Stellar Testnet', 'USDC', $5, 'ACTIVE', $6)`,
  [id, uid, type, type === 'PUBLIC' ? 'Public Personal 1' : 'savings', type === 'PUBLIC' ? 6 : 7, ref]);

beforeAll(async () => {
  db = await startDb();
  for (const uid of [payer, recipient]) await db.admin.query("insert into identity.users(uid, display_name, email) values ($1, 'Ama', $1 || '@example.com')", [uid]);
  await add(source, payer, 'PUBLIC', sourceRef);
  await add(randomUUID(), recipient, 'CONFIDENTIAL', null);
  await db.admin.query(
    `select ledger.post_journal_internal('REAL', 'test:fund', 'DEPOSIT', jsonb_build_array(
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', $1, 'USDC'), 'amount', '5000000', 'currency', 'USDC'),
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'test', 'USDC'), 'amount', '-5000000', 'currency', 'USDC')), '{}'::jsonb)`, [sourceRef]);
  service = new PersonalAccountsService(db.as.app, { NEAR_NETWORK: 'testnet', ACCOUNT_SUFFIX: '.obiba.testnet' } as never, { record: async () => undefined } as never);
}, 120_000);
afterAll(async () => { await db?.stop(); });

test('public money sent to someone with no Public account opens one holding that money, once', async () => {
  const before = await service.listAccounts(recipient);
  expect(before.accounts.map((a) => a.accountType)).toEqual(['CONFIDENTIAL']);

  const paid = await withUserTx(db.as.app, payer, async (c) => (await c.query('select * from ops.pay_from_personal_account($1, $2, $3, $4, $5, null)',
    [randomUUID(), 'client-ref-000000001', source, recipient, '2000000'])).rows[0]);
  expect(paid.status).toBe('OK');

  const overview = await service.unifiedOverview(recipient);
  const opened = overview.accounts.filter((a) => a.accountType === 'PUBLIC');
  expect(opened).toHaveLength(1);
  expect(opened[0]).toMatchObject({ status: 'ACTIVE', balance: { available: '2000000' } });
  const again = await service.listAccounts(recipient);
  expect(again.accounts.filter((a) => a.accountType === 'PUBLIC').map((a) => a.id)).toEqual([opened[0]!.id]);
}, 60_000);
