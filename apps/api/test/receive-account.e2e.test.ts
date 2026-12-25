import { randomUUID } from 'node:crypto';
import { CIRCLE_SEPOLIA_USDC, PgStarknetStore, STARKNET_SEPOLIA_CHAIN_ID, depositScanner, normalizeHex } from '@obiba/starknet-service';
import { DepositRouteRegistry } from '@obiba/intents';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { ReceiveResolver } from '../src/modules/receive.resolver';

let db: Harness;
let resolver: ReceiveResolver;
const uid = 'uid-receive-0001';
const account = randomUUID();
const ids: Record<string, string> = {};
const req = (who = uid) => ({ identity: { uid: who, authTime: Math.floor(Date.now() / 1000) } }) as never;

beforeAll(async () => {
  db = await startDb();
  await db.admin.query("insert into identity.users(uid, display_name, email) values ($1, 'Ama', $1 || '@example.com')", [uid]);
  for (const [type, label, decimals] of [['PUBLIC', 'Public Personal 1', 6], ['CONFIDENTIAL', 'savings', 7]] as const) {
    const { rows } = await db.admin.query(
      `insert into identity.personal_accounts(uid, account_type, slot, label, network, network_name, asset, asset_decimals, status, ledger_ref)
       values ($1, $2, 1, $3, 'stellar-testnet', 'Stellar Testnet', 'USDC', $4, 'ACTIVE', $5) returning id`, [uid, type, label, decimals, type === 'PUBLIC' ? `pa:${randomUUID()}` : null]);
    ids[type] = rows[0].id;
  }
  await db.admin.query(
    `insert into starknet.accounts(id, owner_uid, account_class, smart_account_address, stark_public_key, asset_contract, gateway_contract, ledger_contract,
       passkey_enabled, gateway_admitted, can_receive, status) values ($1, $2, 'PERSONAL', '0x5001', '0x1', $3, '0x66', '0x67', true, true, true, 'ACTIVE')`,
    [account, uid, normalizeHex(CIRCLE_SEPOLIA_USDC.address)]);
  await db.admin.query('select ops.touch_scan_cursor($1, $2, null)', [depositScanner(STARKNET_SEPOLIA_CHAIN_ID), '1']);
  const starknet = { enabled: true, config: { chainId: STARKNET_SEPOLIA_CHAIN_ID, asset: CIRCLE_SEPOLIA_USDC }, store: new PgStarknetStore(db.as.app) };
  resolver = new ReceiveResolver(db.as.app, { NEAR_NETWORK: 'testnet', DEPOSIT_NETWORKS: 'none' } as never, new DepositRouteRegistry(), starknet as never);
});
afterAll(async () => { await db?.stop(); });

const arrive = async () => (await db.admin.query(
  `insert into starknet.deposit_tracking(account_id, tx_hash, sender, mode, amount_units, status) values ($1, $2, '0xabc', 'PUBLIC_ONLY', 2000000, 'PENDING') returning destination`,
  [account, '0x1' + randomUUID().replace(/-/g, '')])).rows[0].destination;

test('the chosen account is where the address and the deposit both go', async () => {
  const starknetRoute = async () => (await resolver.receiveOptions(req(), ids.CONFIDENTIAL!, null)).routes.find((r) => r.chain === 'starknet')!;
  expect((await starknetRoute()).creditsAccountId).toBe(ids.PUBLIC);
  expect(await arrive()).toBeNull();

  const chosen = await resolver.chooseReceiveAccount(req(), ids.CONFIDENTIAL!);
  expect(chosen).toMatchObject({ available: true, address: '0x5001', creditsAccountId: ids.CONFIDENTIAL, creditsAccountLabel: 'savings' });
  expect((await starknetRoute()).creditsAccountId).toBe(ids.CONFIDENTIAL);
  expect(await arrive()).toBe('SAVINGS');

  expect((await resolver.chooseReceiveAccount(req(), ids.PUBLIC!)).creditsAccountId).toBe(ids.PUBLIC);
  expect(await arrive()).toBeNull();
}, 120_000);

test('nobody can choose for another person', async () => {
  await expect(resolver.chooseReceiveAccount(req('uid-receive-0002'), ids.CONFIDENTIAL!)).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } });
}, 120_000);
