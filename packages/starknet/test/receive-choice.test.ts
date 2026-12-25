import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { CIRCLE_SEPOLIA_USDC, PgStarknetStore, StarknetDepositTracking, type StarknetDeploymentConfig } from '../src';

const PG_URL = process.env.STARKNET_PG_TEST_URL;
const describePg = PG_URL ? describe : describe.skip;
const WALLET = '0x' + 'c'.repeat(62);

describePg('Receiving into the chosen account', () => {
  let admin: Pool;
  let worker: Pool;
  let account: string;
  let uid: string;
  let tracking: StarknetDepositTracking;

  const asUser = async <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> => {
    const c = await admin.connect();
    try {
      await c.query('begin');
      await c.query('set local role obiba_app');
      await c.query("select set_config('obiba.uid', $1, true)", [uid]);
      const out = await fn(c);
      await c.query('commit');
      return out;
    } catch (error) {
      await c.query('rollback');
      throw error;
    } finally {
      c.release();
    }
  };
  const choose = (destination: string) => asUser((c) => c.query(
    `insert into starknet.receive_choices(account_id, owner_uid, destination) values ($1, $2, $3)
     on conflict (account_id) do update set destination = excluded.destination, chosen_at = now()`, [account, uid, destination]));
  const tx = () => '0x1' + randomUUID().replace(/-/g, '');
  const detect = (hash: string, units: bigint) => tracking.record(account, hash, WALLET, 'PUBLIC_ONLY', units, false);
  const complete = async (id: string, units: bigint) => {
    await admin.query('update starknet.accounts set public_balance_units = public_balance_units + $2 where id = $1', [account, String(units)]);
    await admin.query("update starknet.deposit_tracking set status = 'COMPLETED', block_hash = '0xb1', completed_at = now() where id = $1", [id]);
  };
  const position = async () => (await admin.query<{ waiting: string; public: string }>(
    'select waiting_units::text as waiting, public_units::text as public from starknet.public_position($1)', [account])).rows[0]!;
  const feed = () => asUser(async (c) => (await c.query<{ destination: string; savings_state: string | null }>(
    'select destination, savings_state from starknet.incoming_deposits($1, 10)', [account])).rows);

  beforeAll(() => {
    admin = new Pool({ connectionString: PG_URL, max: 4 });
    worker = new Pool({ connectionString: PG_URL, max: 4, options: '-c role=obiba_worker' });
    tracking = new StarknetDepositTracking(worker, new PgStarknetStore(worker), {} as never, { asset: CIRCLE_SEPOLIA_USDC } as unknown as StarknetDeploymentConfig);
  });
  afterAll(async () => { await Promise.all([admin.end(), worker.end()]); });

  beforeEach(async () => {
    account = randomUUID();
    uid = 'rcv-' + account;
    await admin.query("insert into identity.users(uid, email, display_name) values ($1, $2, 'Rcv')", [uid, account + '@example.com']);
    await admin.query(
      `insert into identity.personal_accounts(uid, account_type, slot, label, network, network_name, asset, asset_decimals, status)
       values ($1, 'CONFIDENTIAL', 1, 'savings', 'stellar-testnet', 'Stellar Testnet', 'USDC', 7, 'ACTIVE')`, [uid]);
    await admin.query(
      `insert into starknet.accounts(id, owner_uid, account_class, smart_account_address, asset_contract, status, passkey_enabled, gateway_admitted,
         can_receive, public_balance_units, last_synced_block, stark_public_key, gateway_contract, ledger_contract)
       values ($1, $2, 'PERSONAL', $3, $4, 'ACTIVE', true, true, true, 0, 100, '0x1', '0x1001', '0x1002')`,
      [account, uid, '0x' + account.replace(/-/g, '').replace(/^0+/, ''), CIRCLE_SEPOLIA_USDC.address]);
  });

  test('stays Public until Confidential is chosen', async () => {
    const row = await detect(tx(), 2_000_000n);
    expect(row.destination).toBeNull();
    await complete(row.id, 2_000_000n);
    expect(await position()).toEqual({ waiting: '0', public: '2000000' });
  });

  test('money sent to the address after choosing Confidential never reaches Public', async () => {
    await choose('SAVINGS');
    const row = await detect(tx(), 2_000_000n);
    expect(row.destination).toBe('SAVINGS');
    await complete(row.id, 2_000_000n);
    expect(await position()).toEqual({ waiting: '2000000', public: '0' });
    expect(await feed()).toEqual([{ destination: 'SAVINGS', savings_state: 'WAITING' }]);
  });

  test('choosing Confidential later does not move an earlier Public deposit when it is seen again', async () => {
    const hash = tx();
    const row = await detect(hash, 3_000_000n);
    await complete(row.id, 3_000_000n);
    await choose('SAVINGS');
    expect((await detect(hash, 3_000_000n)).destination).toBeNull();
    expect(await position()).toEqual({ waiting: '0', public: '3000000' });
  });

  test('switching back to Public applies to the next deposit only', async () => {
    await choose('SAVINGS');
    const first = await detect(tx(), 1_000_000n);
    await choose('PUBLIC');
    expect((await detect(tx(), 1_000_000n)).destination).toBeNull();
    const again = await admin.query('select destination from starknet.deposit_tracking where id = $1', [first.id]);
    expect(again.rows[0].destination).toBe('SAVINGS');
  });

  test.each([false, true])('a connected-wallet deposit keeps its own Public choice (already completed: %s)', async (done) => {
    await choose('SAVINGS');
    const hash = tx();
    const row = await detect(hash, 4_000_000n);
    if (done) await complete(row.id, 4_000_000n);
    const said = await asUser((c) => tracking.record(account, hash, WALLET, 'PUBLIC_ONLY', 4_000_000n, true, c, null, 'PUBLIC'));
    expect(said.destination).toBe('PUBLIC');
    if (!done) await complete(row.id, 4_000_000n);
    expect(await position()).toEqual({ waiting: '0', public: '4000000' });
  });

  test('money sent to the address is never offered back to its sender', async () => {
    await choose('SAVINGS');
    const row = await detect(tx(), 2_000_000n);
    await complete(row.id, 2_000_000n);
    const offered = await asUser((c) => c.query('select * from starknet.unfinished_savings_adds($1)', [account]));
    expect(offered.rows).toEqual([]);
  });

  test('another person cannot set the choice', async () => {
    const owner = uid;
    uid = 'someone-else';
    await expect(asUser((c) => c.query("insert into starknet.receive_choices(account_id, owner_uid, destination) values ($1, $2, 'SAVINGS')", [account, uid]))).rejects.toThrow();
    uid = owner;
  });
});
