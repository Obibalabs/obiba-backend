import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import {
  CIRCLE_SEPOLIA_USDC, PgStarknetStore, StarknetPaymentOrchestrator, StarknetDepositTracking, StarknetSavingsReturns, Strk20Operations, noteSavingsAdd, saveSavingsReturn, readStrk20BalanceSnapshot,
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

  const note = async (units: bigint, block: number, tx: string | null = null) => {
    const id = '0x1' + randomUUID().replace(/-/g, '').slice(1);
    await admin.query(
      `insert into starknet.strk20_notes(note_id, account_id, nullifier, amount_units, created_block, created_tx_hash, verified_block, verified_block_hash)
       values ($1, $2, $3, $4, $5, $6, 1000, '0xaa')`, [id, account, id + '1', String(units), block, tx ?? id + '2']);
    return id;
  };
  const scan = async () => admin.query(
    `insert into starknet.strk20_note_snapshots(account_id, block_number, block_hash, checked_at) values ($1, 1000, '0xaa', now())
     on conflict (account_id) do nothing`, [account]);
  const leave = async (units: bigint, notes: string[], confirmed: boolean) => {
    const id = randomUUID();
    const tx = '0x' + id.replace(/-/g, '').replace(/^0+/, '');
    await admin.query(
      `insert into starknet.strk20_operations(id, account_id, request_key, direction, amount_units, max_gas_fee, max_pool_fee, reservation_expires_at)
       values ($1, $2, $3, 'WITHDRAW', $4, 1, 1, now() + interval '5 minutes')`, [id, account, randomUUID(), String(units)]);
    for (const n of notes) {
      await admin.query('insert into starknet.strk20_note_reservations(note_id, account_id, operation_id) values ($1, $2, $3)', [n, account, id]);
    }
    await admin.query(
      `update starknet.strk20_operations set state = 'SUBMITTED', transaction_hash = $2::text,
         l2_confirmed_at = case when $3 then now() end, l2_confirmed_block = case when $3 then 1001 end where id = $1`, [id, tx, confirmed]);
    return { id, tx };
  };
  const savings = async () => {
    const snapshot = (await readStrk20BalanceSnapshot(admin, account))!;
    const client = await admin.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('obiba.uid', $1, true)`, [uid]);
      const { rows } = await client.query('select * from starknet.strk20_savings_balance_split($1)', [account]);
      const live = Object.values(rows[0]!).slice(0, 3);
      const stored = [snapshot.availableUnits, snapshot.pendingUnits, snapshot.confirmedUnits].map(String);
      expect(live).toEqual(stored);
      return stored;
    } finally {
      await client.query('rollback');
      client.release();
    }
  };

  test('money that has left Savings is not counted there as well', async () => {
    await scan();
    const held = await note(100_000n, 900);
    expect(await savings()).toEqual(['100000', '0', '100000']);
    const { id } = await leave(100_000n, [held], false);
    expect(await savings()).toEqual(['0', '100000', '100000']);
    await admin.query('update starknet.strk20_operations set l2_confirmed_at = now(), l2_confirmed_block = 1001 where id = $1', [id]);
    expect(await savings()).toEqual(['0', '0', '0']);
    expect(await ledger('starknet')).toBe('100000');
    expect((await position()).public_units).toBe('100000');
    await admin.query('update starknet.accounts set public_balance_units = 100000, last_synced_block = 1001 where id = $1', [account]);
    expect((await position()).public_units).toBe('100000');
  });

  test('a partial withdrawal keeps only the change, before and after it is seen', async () => {
    await scan();
    await note(50_000n, 900);
    const { tx } = await leave(30_000n, [await note(100_000n, 900)], true);
    expect(await savings()).toEqual(['50000', '70000', '50000']);
    await note(70_000n, 998, tx);
    expect(await savings()).toEqual(['50000', '70000', '50000']);
    expect(await ledger('starknet')).toBe('30000');
  });

  test('money leaving Savings for Public is never counted as a new deposit', async () => {
    await scan();
    const { tx } = await leave(100_000n, [await note(100_000n, 900)], true);
    const seen = async (hash: string, units: bigint) => admin.query(
      `insert into starknet.deposit_tracking(id, account_id, tx_hash, sender, mode, amount_units, status, block_hash, completed_at)
       values ($1, $2, $3, '0x99', 'PUBLIC_ONLY', $4, 'COMPLETED', '0xb1', now())`, [randomUUID(), account, hash, String(units)]);
    await seen(tx, 100_000n);
    expect([await ledger('starknet'), await journals('STARKNET_DEPOSIT')]).toEqual(['100000', 0]);
    await admin.query(`update starknet.deposit_tracking set block_hash = '0xb2' where account_id = $1`, [account]);
    expect(await ledger('starknet')).toBe('100000');
    const tracking = new StarknetDepositTracking(admin, new PgStarknetStore(admin), {} as never, config);
    expect(await tracking.list(account, 10)).toEqual([]);
    await seen('0x1' + randomUUID().replace(/-/g, '').slice(1), 40_000n);
    expect(await ledger('starknet')).toBe('140000');
    expect(await tracking.list(account, 10)).toHaveLength(1);
  });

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

  test('adding the same amount again is not sent back because of an earlier add', async () => {
    const first = await arrive(2_000_000n, 'SAVINGS', WALLET, 480);
    await admin.query("update starknet.deposit_tracking set detected_at = now() - interval '8 hours' where id = $1", [first]);
    await shield(2_000_000n, 'SUBMITTED', true);
    await admin.query('update starknet.accounts set public_balance_units = 0, last_synced_block = 200 where id = $1', [account]);
    const approval = await authorize(2_000_000n);
    const second = await arrive(2_000_000n, 'SAVINGS');
    await returns.run();
    expect(await returnState(approval)).toBe('AUTHORIZED');
    expect(queued).toEqual([]);

    await admin.query("update starknet.deposit_tracking set completed_at = now() - interval '6 minutes' where id = $1", [second]);
    await returns.run();
    expect(await returnState(approval)).toBe('QUEUED');
    expect((await admin.query('select deposit_id from starknet.savings_returns where id = $1', [approval])).rows[0].deposit_id).toBe(second);
  });

  const asOwner = async <T>(run: (client: PoolClient) => Promise<T>): Promise<T> => {
    const client = await admin.connect();
    try {
      await client.query('begin');
      await client.query('set local role obiba_app');
      await client.query("select set_config('obiba.uid', $1, true)", [uid]);
      const result = await run(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  };
  const unfinished = async () => (await asOwner((c) =>
    c.query<{ deposit_id: string; wallet_address: string }>('select * from starknet.unfinished_savings_adds($1)', [account]))).rows;
  const sendBack = async (depositId: string, units: bigint, wallet = WALLET) => asOwner((c) => saveSavingsReturn(c, {
    accountId: account, uid, walletAddress: wallet, units, nonce: '0x' + randomUUID().replace(/-/g, '').replace(/^0+/, ''),
    expires: Math.floor(Date.now() / 1000) + 86_400, depositId,
    payload: { contractAddress: '0x5', entrypoint: 'execute_from_outside', calldata: [] },
  }));

  test('a failed add with no signature stays put, then goes back once the owner signs for it', async () => {
    const deposit = await arrive(200_000n, 'SAVINGS', WALLET, 30);
    await shield(200_000n, 'EXPIRED');
    await returns.run();
    expect(queued).toEqual([]);
    expect(await position()).toEqual({ chain_units: '200000', waiting_units: '200000', public_units: '0' });
    expect(await unfinished()).toEqual([{ deposit_id: deposit, wallet_address: WALLET }]);

    const back = await sendBack(deposit, 200_000n);
    await returns.run();
    expect(await returnState(back)).toBe('QUEUED');
    expect(await unfinished()).toEqual([]);
    await relay('CONFIRMED');
    await returns.run();
    expect(await returnState(back)).toBe('RETURNED');
    expect(await position()).toEqual({ chain_units: '0', waiting_units: '0', public_units: '0' });
  });

  test('a signature for one deposit is never used for another', async () => {
    const older = await arrive(200_000n, 'SAVINGS', WALLET, 60);
    const newer = await arrive(200_000n, 'SAVINGS', WALLET, 30);
    const back = await sendBack(older, 200_000n);
    await returns.run();
    expect((await admin.query('select deposit_id from starknet.savings_returns where id = $1', [back])).rows[0].deposit_id).toBe(older);
    expect((await unfinished()).map((row) => row.deposit_id)).toEqual([newer]);
  });

  test('a send back must match the wallet, the amount and a Savings deposit', async () => {
    const saved = await arrive(200_000n, 'SAVINGS');
    const open = await arrive(200_000n, 'PUBLIC');
    await expect(sendBack(saved, 200_000n, '0x' + 'd'.repeat(62))).rejects.toThrow('row-level security');
    await expect(sendBack(saved, 300_000n)).rejects.toThrow('row-level security');
    await expect(sendBack(open, 200_000n)).rejects.toThrow('row-level security');
  });

  test('an add in progress or finished is not offered again', async () => {
    await arrive(200_000n, 'SAVINGS');
    await shield(200_000n, 'PREPARED');
    expect(await unfinished()).toEqual([]);
    await admin.query('delete from starknet.strk20_operations where account_id = $1', [account]);
    await shield(200_000n, 'SUBMITTED', true);
    expect(await unfinished()).toEqual([]);
  });

  test('an abandoned add is still offered after a larger or equal one succeeds', async () => {
    const left = await arrive(100_000n, 'SAVINGS', WALLET, 60);
    await arrive(500_000n, 'SAVINGS', WALLET, 30);
    await shield(500_000n, 'SUBMITTED', true);
    expect((await unfinished()).map((row) => row.deposit_id)).toEqual([left]);
    await arrive(100_000n, 'SAVINGS', WALLET, 10);
    await shield(100_000n, 'SUBMITTED', true);
    expect((await unfinished()).map((row) => row.deposit_id)).toEqual([left]);
  });

  test('the choice of Savings is noted without a signature and only for the owner', async () => {
    await asOwner((c) => noteSavingsAdd(c, { accountId: account, uid, walletAddress: WALLET, units: 200_000n }));
    await asOwner((c) => noteSavingsAdd(c, { accountId: account, uid, walletAddress: WALLET, units: 200_000n }));
    expect((await admin.query('select 1 from starknet.savings_add_intents where account_id = $1', [account])).rowCount).toBe(1);
    await expect(asOwner((c) => noteSavingsAdd(c, { accountId: account, uid: 'someone-else', walletAddress: WALLET, units: 1n })))
      .rejects.toThrow('row-level security');
  });

  test('the balance sync can read what it needs to pick a block, and no amounts', async () => {
    const c = await admin.connect();
    try {
      await c.query('begin');
      await c.query('set local role obiba_savings_indexer');
      await c.query('select max(settled_block) from starknet.strk20_ledger_entries where account_id = $1', [account]);
      await expect(c.query('select units from starknet.strk20_ledger_entries')).rejects.toThrow('permission denied');
    } finally {
      await c.query('rollback');
      c.release();
    }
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
