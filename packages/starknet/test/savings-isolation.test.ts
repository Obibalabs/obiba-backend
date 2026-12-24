import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  CIRCLE_SEPOLIA_USDC, PgStarknetStore, StarknetPaymentOrchestrator, StarknetSavingsReturns, Strk20Operations,
  type SettledSavingsAdd, type StarknetDeploymentConfig,
} from '../src';

const PG_URL = process.env.STARKNET_PG_TEST_URL;
const describePg = PG_URL ? describe : describe.skip;
const WALLET = '0x' + 'c'.repeat(62);
const config = {
  chainId: '0x534e5f5345504f4c4941', rpcUrl: 'https://starknet-sepolia.invalid', asset: CIRCLE_SEPOLIA_USDC,
  gatewayAddress: '0x1001', ledgerAddress: '0x1002', vaultAddress: '0x1003', complianceRegistryAddress: '0x1004',
  personalAccountClassHash: '0x1', businessAccountClassHash: '0x2',
} as StarknetDeploymentConfig;

describePg('Public and Savings deposits stay apart', () => {
  let admin: Pool;
  let account: string;
  let uid: string;
  let settled: SettledSavingsAdd[];
  let queued: string[];
  let returns: StarknetSavingsReturns;

  const position = async () => (await admin.query<{ chain_units: string; waiting_units: string; public_units: string }>(
    'select chain_units::text, waiting_units::text, public_units::text from starknet.public_position($1)', [account])).rows[0]!;
  const ledger = async (ref: string) => (await admin.query<{ posted: string }>(
    `select coalesce(sum(b.posted), 0)::text as posted from ledger.accounts a join ledger.balances b on b.account_id = a.id where a.ref = $1`,
    [`${ref}:${account}`])).rows[0]!.posted;
  const journals = async (kind: string) => Number((await admin.query<{ n: string }>(
    `select count(distinct j.id)::text as n from ledger.journals j join ledger.entries e on e.journal_id = j.id
     join ledger.accounts a on a.id = e.account_id where j.kind = $1 and a.ref like '%' || $2`, [kind, account])).rows[0]!.n);

  const arrive = async (units: bigint, destination: 'PUBLIC' | 'SAVINGS' | null, sender = WALLET, minutesAgo = 0) => {
    const id = randomUUID();
    const tx = '0x' + id.replace(/-/g, '').replace(/^0+/, '');
    await admin.query(
      `insert into starknet.deposit_tracking(id, account_id, tx_hash, sender, mode, amount_units, status, destination)
       values ($1, $2, $3, $4, 'PUBLIC_ONLY', $5, 'SUBMITTED', $6)`, [id, account, tx, sender, String(units), destination]);
    await admin.query('update starknet.accounts set public_balance_units = public_balance_units + $2 where id = $1', [account, String(units)]);
    await admin.query(
      `update starknet.deposit_tracking set status = 'COMPLETED', block_hash = '0xb1', completed_at = now() - make_interval(mins => $2) where id = $1`,
      [id, minutesAgo]);
    return id;
  };
  const authorize = async (units: bigint, wallet = WALLET) => {
    const id = randomUUID();
    await admin.query(
      `insert into starknet.savings_returns(id, account_id, owner_uid, wallet_address, units, outside_nonce, expires_at, call_payload)
       values ($1, $2, $3, $4, $5, $6, now() + interval '7 days', '{"contractAddress":"0x5","entrypoint":"execute_from_outside","calldata":[]}')`,
      [id, account, uid, wallet, String(units), '0x' + id.replace(/-/g, '').replace(/^0+/, '')]);
    return id;
  };
  const shield = async (units: bigint, state: string, confirmed = false) => {
    const id = randomUUID();
    const tx = state === 'PREPARED' || state === 'EXPIRED' ? null : '0x' + id.replace(/-/g, '').replace(/^0+/, '');
    await admin.query(
      `insert into starknet.strk20_operations(id, account_id, request_key, direction, amount_units, max_gas_fee, max_pool_fee, reservation_expires_at)
       values ($1, $2, $3, 'SHIELD', $4, 1, 1, now() + interval '5 minutes')`, [id, account, randomUUID(), String(units)]);
    await admin.query(
      `update starknet.strk20_operations set state = $2, transaction_hash = $3::text,
         l2_confirmed_at = case when $4 then now() end, l2_confirmed_block = case when $4 then 200 end where id = $1`,
      [id, state, tx, confirmed]);
    return id;
  };
  const returnState = async (id: string) => (await admin.query<{ state: string }>(
    'select state from starknet.savings_returns where id = $1', [id])).rows[0]!.state;
  const relay = async (status: 'CONFIRMED' | 'REVERTED') => admin.query(
    `update starknet.operations set status = $2, tx_hash = '0xfeed', block_number = 300 where account_id = $1 and status = 'QUEUED'`,
    [account, status]);

  beforeAll(() => { admin = new Pool({ connectionString: PG_URL, max: 6 }); });
  afterAll(async () => { await admin.end(); });

  beforeEach(async () => {
    account = randomUUID();
    uid = 'iso-' + account;
    settled = [];
    queued = [];
    await admin.query('delete from starknet.savings_returns');
    await admin.query(
      `insert into identity.users(uid, email, display_name) values ($1, $2, 'Iso')`, [uid, account + '@example.com']).catch(() => undefined);
    await insertAccount();
    returns = new StarknetSavingsReturns(admin, new StarknetPaymentOrchestrator(new PgStarknetStore(admin), config),
      async (event) => { settled.push(event); }, async (event) => { queued.push(event.accountId); });
  });

  async function insertAccount() {
    const hex = account.replace(/-/g, '').replace(/^0+/, '');
    await admin.query(
      `insert into starknet.accounts(id, owner_uid, account_class, smart_account_address, asset_contract, status, passkey_enabled, gateway_admitted,
         can_receive, public_balance_units, last_synced_block, stark_public_key, gateway_contract, ledger_contract)
       values ($1, $2, 'PERSONAL', $3, $4, 'ACTIVE', true, true, true, 0, 100, '0x1', '0x1001', '0x1002')`,
      [account, uid, '0x' + hex, CIRCLE_SEPOLIA_USDC.address]);
  }

  test('a Public deposit never counts as Savings', async () => {
    await arrive(100_000n, 'PUBLIC');
    expect(await position()).toEqual({ chain_units: '100000', waiting_units: '0', public_units: '100000' });
    expect([await ledger('starknet'), await ledger('starknet-savings')]).toEqual(['100000', '0']);
  });

  test('a Savings deposit never counts as Public', async () => {
    await arrive(200_000n, 'SAVINGS');
    expect(await position()).toEqual({ chain_units: '200000', waiting_units: '200000', public_units: '0' });
  });

  test('a deposit with no recorded choice is Public', async () => {
    await arrive(100_000n, null);
    expect((await position()).public_units).toBe('100000');
  });

  test('repeated and replayed updates post one journal', async () => {
    const id = await arrive(100_000n, 'PUBLIC');
    for (let i = 0; i < 3; i++) {
      await admin.query(`update starknet.deposit_tracking set status = 'COMPLETED', block_hash = '0xb1' where id = $1`, [id]);
    }
    expect(await journals('STARKNET_DEPOSIT')).toBe(1);
    expect(await ledger('starknet')).toBe('100000');
  });

  test('a pending or failed deposit posts nothing', async () => {
    const id = randomUUID();
    await admin.query(
      `insert into starknet.deposit_tracking(id, account_id, tx_hash, sender, mode, amount_units, status, destination)
       values ($1, $2, '0xdead', $3, 'PUBLIC_ONLY', 5, 'SUBMITTED', 'PUBLIC')`, [id, account, WALLET]);
    await admin.query(`update starknet.deposit_tracking set status = 'FAILED' where id = $1`, [id]);
    expect(await journals('STARKNET_DEPOSIT')).toBe(0);
  });

  test('the recorded destination cannot be switched afterwards', async () => {
    const id = await arrive(100_000n, 'PUBLIC');
    await expect(admin.query(`update starknet.deposit_tracking set destination = 'SAVINGS' where id = $1`, [id])).rejects.toThrow();
  });

  test('a reorganised deposit is reversed and credited once', async () => {
    const id = await arrive(100_000n, 'PUBLIC');
    await admin.query(`update starknet.deposit_tracking set status = 'SUBMITTED', block_hash = null where id = $1`, [id]);
    expect(await ledger('starknet')).toBe('0');
    await admin.query(`update starknet.deposit_tracking set status = 'COMPLETED', block_hash = '0xb2' where id = $1`, [id]);
    expect(await ledger('starknet')).toBe('100000');
  });

  test('a completed add leaves Public untouched and closes the unused return', async () => {
    await arrive(100_000n, 'PUBLIC');
    const back = await authorize(200_000n);
    await arrive(200_000n, 'SAVINGS');
    await shield(200_000n, 'SUBMITTED', true);
    expect(await position()).toEqual({ chain_units: '100000', waiting_units: '0', public_units: '100000' });
    await returns.run();
    expect(await returnState(back)).toBe('UNUSED');
    expect(settled.map((s) => s.outcome)).toEqual(['ADDED']);
  });

  test('a failed add goes back to the sending wallet once, without the user', async () => {
    await arrive(100_000n, 'PUBLIC');
    const back = await authorize(200_000n);
    const deposit = await arrive(200_000n, 'SAVINGS');
    await shield(200_000n, 'EXPIRED');
    await Promise.all([returns.run(), returns.run()]);
    await returns.run();
    const { rows } = await admin.query('select destination_address, public_amount_units::text as units from starknet.operations where account_id = $1', [account]);
    expect(rows).toEqual([{ destination_address: WALLET, units: '200000' }]);
    expect(queued).toEqual([account]);
    expect(await position()).toEqual({ chain_units: '300000', waiting_units: '0', public_units: '100000' });
    await relay('CONFIRMED');
    await returns.run();
    await returns.run();
    expect(await returnState(back)).toBe('RETURNED');
    expect(await position()).toEqual({ chain_units: '100000', waiting_units: '0', public_units: '100000' });
    expect(await journals('STARKNET_DEPOSIT_RETURN')).toBe(1);
    expect(settled).toEqual([expect.objectContaining({ depositId: deposit, outcome: 'RETURNED', amountUnits: '200000' })]);
  });

  test.each(['SUBMISSION_UNKNOWN', 'SUBMITTED', 'PREPARED'])('nothing is returned while an add is %s', async (state) => {
    const back = await authorize(200_000n);
    await arrive(200_000n, 'SAVINGS', WALLET, 30);
    await shield(200_000n, state);
    await returns.run();
    expect(await returnState(back)).toBe('AUTHORIZED');
  });

  test('money is returned when the app closed before the add started', async () => {
    const back = await authorize(200_000n);
    await arrive(200_000n, 'SAVINGS', WALLET, 6);
    await returns.run();
    expect(await returnState(back)).toBe('QUEUED');
  });

  test('a return only follows a deposit from the same wallet and amount', async () => {
    const other = await authorize(200_000n, '0x' + 'd'.repeat(62));
    const amount = await authorize(300_000n);
    await arrive(200_000n, 'SAVINGS', WALLET, 30);
    await shield(200_000n, 'EXPIRED');
    await returns.run();
    expect([await returnState(other), await returnState(amount)]).toEqual(['AUTHORIZED', 'AUTHORIZED']);
  });

  test('money on its way back cannot also be added to Savings', async () => {
    await authorize(200_000n);
    await arrive(200_000n, 'SAVINGS');
    await shield(200_000n, 'EXPIRED');
    await returns.run();
    await expect(new Strk20Operations(admin).reserve({ uid, accountId: account, requestKey: randomUUID(), direction: 'SHIELD',
      amountUnits: 200_000n, maxGasFee: 1n, maxPoolFee: 1n })).rejects.toThrow('Insufficient public USDC');
  });

  test('a refund that reverts is not reported as returned', async () => {
    const back = await authorize(200_000n);
    await arrive(200_000n, 'SAVINGS');
    await shield(200_000n, 'EXPIRED');
    await returns.run();
    await relay('REVERTED');
    await returns.run();
    expect(await returnState(back)).toBe('FAILED');
    expect(settled).toEqual([]);
    expect((await position()).waiting_units).toBe('200000');
  });

  test('a refund that ran out of tries is sent again instead of being abandoned', async () => {
    const back = await authorize(200_000n);
    await arrive(200_000n, 'SAVINGS');
    await shield(200_000n, 'EXPIRED');
    await returns.run();
    await admin.query(`update starknet.operations set status = 'RECOVERY_REQUIRED', error_code = 'SUBMIT_EXHAUSTED', attempt_count = 5 where account_id = $1`, [account]);
    await returns.run();
    const { rows } = await admin.query('select status, attempt_count, count(*) over ()::int as n from starknet.operations where account_id = $1', [account]);
    expect(rows).toEqual([{ status: 'FAILED_RETRYABLE', attempt_count: 0, n: 1 }]);
    expect(await returnState(back)).toBe('QUEUED');
    await admin.query(`update starknet.operations set status = 'CONFIRMED', tx_hash = '0xfeed', block_number = 300 where account_id = $1`, [account]);
    await returns.run();
    expect(await returnState(back)).toBe('RETURNED');
    expect(await journals('STARKNET_DEPOSIT_RETURN')).toBe(1);
  });

  test('a refund whose nonce was already used is never sent again', async () => {
    await authorize(200_000n);
    await arrive(200_000n, 'SAVINGS');
    await shield(200_000n, 'EXPIRED');
    await returns.run();
    await admin.query(`update starknet.operations set status = 'RECOVERY_REQUIRED', error_code = 'OUTSIDE_NONCE_CONSUMED' where account_id = $1`, [account]);
    await returns.run();
    const { rows } = await admin.query('select status from starknet.operations where account_id = $1', [account]);
    expect(rows).toEqual([{ status: 'RECOVERY_REQUIRED' }]);
  });

  test('releases only operations that never reached the network', async () => {
    const operations = new Strk20Operations(admin);
    const prepared = await shield(1n, 'PREPARED');
    expect(await operations.releaseUnsubmitted(prepared)).toBe(true);
    const unknown = await shield(1n, 'SUBMISSION_UNKNOWN');
    expect(await operations.releaseUnsubmitted(unknown)).toBe(false);
    expect(await operations.releaseRefused(unknown, '0x1')).toBe(false);
  });
});
