import { randomUUID } from 'node:crypto';
import {
  readStrk20BalanceSnapshot,
  writeStrk20BalanceSnapshot,
  type Strk20BalanceSnapshot,
} from '../../starknet/src/strk20-discovery';
import { startDb, type Harness } from './harness';

jest.setTimeout(180_000);

let db: Harness;
let account: string;

beforeAll(async () => {
  db = await startDb();
});

afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  await db.admin.query('truncate starknet.accounts cascade');
  await db.admin.query('truncate indexing.balance_snapshots');
  account = randomUUID();
  await db.admin.query(
    `insert into starknet.accounts(id,owner_uid,business_id,account_class,smart_account_address,stark_public_key,
      asset_contract,gateway_contract,ledger_contract,passkey_enabled,can_receive,status,public_balance_units)
      values ($1,'uid-1',null,'PERSONAL',$2,'0x0','0x65','0x66','0x67',true,true,'ACTIVE',0)`,
    [account, '0x0' + account.replace(/-/g, '').slice(0, 40)],
  );
});

async function note(noteId: string, units: bigint, createdBlock: number): Promise<void> {
  await db.admin.query(
    `insert into starknet.strk20_notes(note_id, account_id, nullifier, amount_units, created_block, verified_block,
       verified_block_hash, created_tx_hash)
     values ($1, $2, $3, $4, $5, 200, '0xabc', $6)`,
    [noteId, account, noteId + 'f', units.toString(), createdBlock, '0x' + noteId.slice(2).padStart(4, '1')],
  );
}

async function scanned(block: number): Promise<void> {
  await db.admin.query(
    `insert into starknet.strk20_note_snapshots(account_id, block_number, block_hash)
     values ($1, $2, '0xabc') on conflict (account_id) do update set block_number = excluded.block_number`,
    [account, block],
  );
}

async function publicUnits(): Promise<string> {
  return (await db.admin.query<{ units: string }>('select public_units::text as units from starknet.public_position($1)', [account])).rows[0]!.units;
}

test('reads nothing until the account has been scanned', async () => {
  expect(await readStrk20BalanceSnapshot(db.as.worker, account)).toBeNull();
});

test('separates deep notes from notes that are not deep enough yet', async () => {
  await scanned(200);
  await note('0xaa', 1_000_000n, 150);
  await note('0xbb', 2_500_000n, 195);
  const snapshot = await readStrk20BalanceSnapshot(db.as.worker, account);
  expect(snapshot).toMatchObject({
    ownerUid: 'uid-1',
    availableUnits: 1_000_000n,
    pendingUnits: 2_500_000n,
    confirmedUnits: 1_000_000n,
    unshieldedUnits: 0n,
    blockNumber: 200,
    decimals: 6,
  });
});

test('never counts Public money as waiting to be added', async () => {
  await scanned(200);
  await note('0xaa', 1_000_000n, 150);
  await db.admin.query('update starknet.accounts set public_balance_units = 400000 where id = $1', [account]);
  const snapshot = await readStrk20BalanceSnapshot(db.as.worker, account);
  expect(snapshot!.unshieldedUnits).toBe(0n);
  expect(await publicUnits()).toBe('400000');
});

test('keeps a Savings deposit that has not been added yet apart from money on the way', async () => {
  await scanned(200);
  await note('0xaa', 1_000_000n, 150);
  await db.admin.query('update starknet.accounts set public_balance_units = 400000 where id = $1', [account]);
  const deposit = randomUUID();
  await db.admin.query(
    `insert into starknet.deposit_tracking(id, account_id, tx_hash, sender, mode, amount_units, status, destination)
     values ($1, $2, '0xd1', '0x99', 'PUBLIC_ONLY', 400000, 'SUBMITTED', 'SAVINGS')`, [deposit, account]);
  await db.admin.query(`update starknet.deposit_tracking set status = 'COMPLETED', block_hash = '0xb1', completed_at = now() where id = $1`, [deposit]);
  const snapshot = await readStrk20BalanceSnapshot(db.as.worker, account);
  expect(snapshot!.availableUnits).toBe(1_000_000n);
  expect(snapshot!.pendingUnits).toBe(0n);
  expect(snapshot!.unshieldedUnits).toBe(400_000n);
});

test('counts a settled withdrawal the chain sync has not caught up with yet', async () => {
  await scanned(200);
  await note('0xaa', 1_000_000n, 150);
  await db.admin.query('update starknet.accounts set public_balance_units = 0, last_synced_block = 100 where id = $1', [account]);
  const operation = randomUUID();
  await db.admin.query(
    `insert into starknet.strk20_operations(id, account_id, request_key, direction, amount_units, max_gas_fee, max_pool_fee,
       state, transaction_hash, reservation_expires_at)
     values ($1, $2, $3, 'WITHDRAW', 700000, 1000, 100, 'RECONCILED', '0xdd', now() + interval '5 minutes')`,
    [operation, account, randomUUID()],
  );
  await db.admin.query(
    `insert into starknet.strk20_ledger_entries(operation_id, account_id, entry_kind, units, settled_block, settled_block_hash)
     values ($1, $2, 'PUBLIC_USDC', 700000, 150, '0xabc')`,
    [operation, account],
  );

  const waiting = await readStrk20BalanceSnapshot(db.as.worker, account);
  expect(waiting!.unshieldedUnits).toBe(0n);
  expect(await publicUnits()).toBe('700000');

  await db.admin.query('update starknet.accounts set public_balance_units = 700000, last_synced_block = 200 where id = $1', [account]);
  const synced = await readStrk20BalanceSnapshot(db.as.worker, account);
  expect(synced!.unshieldedUnits).toBe(0n);
  expect(await publicUnits()).toBe('700000');
});

test('does not keep counting public money a shield has already spent', async () => {
  await scanned(200);
  await note('0xaa', 1_000_000n, 150);
  await db.admin.query('update starknet.accounts set public_balance_units = 400000, last_synced_block = 100 where id = $1', [account]);
  const operation = randomUUID();
  await db.admin.query(
    `insert into starknet.strk20_operations(id, account_id, request_key, direction, amount_units, max_gas_fee, max_pool_fee,
       state, transaction_hash, reservation_expires_at)
     values ($1, $2, $3, 'SHIELD', 400000, 1000, 100, 'RECONCILED', '0xde', now() + interval '5 minutes')`,
    [operation, account, randomUUID()],
  );
  await db.admin.query(
    `insert into starknet.strk20_ledger_entries(operation_id, account_id, entry_kind, units, settled_block, settled_block_hash)
     values ($1, $2, 'PUBLIC_USDC', -400000, 150, '0xabc')`,
    [operation, account],
  );
  const snapshot = await readStrk20BalanceSnapshot(db.as.worker, account);
  expect(snapshot!.unshieldedUnits).toBe(0n);
});

test('the balance the API reads agrees with the snapshot, settled withdrawal included', async () => {
  await scanned(200);
  await note('0xaa', 1_000_000n, 150);
  await db.admin.query('update starknet.accounts set public_balance_units = 0, last_synced_block = 100 where id = $1', [account]);
  const operation = randomUUID();
  await db.admin.query(
    `insert into starknet.strk20_operations(id, account_id, request_key, direction, amount_units, max_gas_fee, max_pool_fee,
       state, transaction_hash, reservation_expires_at)
     values ($1, $2, $3, 'WITHDRAW', 700000, 1000, 100, 'RECONCILED', '0xdf', now() + interval '5 minutes')`,
    [operation, account, randomUUID()],
  );
  await db.admin.query(
    `insert into starknet.strk20_ledger_entries(operation_id, account_id, entry_kind, units, settled_block, settled_block_hash)
     values ($1, $2, 'PUBLIC_USDC', 700000, 150, '0xabc')`,
    [operation, account],
  );

  const client = await db.as.app.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('obiba.uid','uid-1',true)");
    const { rows } = await client.query(
      'select available_units, pending_units, unshielded_units from starknet.strk20_savings_balance_split($1)', [account]);
    expect(rows).toEqual([{ available_units: '1000000', pending_units: '0', unshielded_units: '0' }]);
  } finally {
    await client.query('rollback');
    client.release();
  }
});

test('writes a snapshot, reports the first write as a change and a repeat as none', async () => {
  await scanned(200);
  await note('0xaa', 1_000_000n, 150);
  const snapshot = (await readStrk20BalanceSnapshot(db.as.worker, account))!;
  expect(await writeStrk20BalanceSnapshot(db.as.worker, snapshot)).toEqual({ written: true, changed: true });
  expect(await writeStrk20BalanceSnapshot(db.as.worker, snapshot)).toEqual({ written: true, changed: false });
});

test('reports a change when the balance moves', async () => {
  await scanned(200);
  await note('0xaa', 1_000_000n, 150);
  await writeStrk20BalanceSnapshot(db.as.worker, (await readStrk20BalanceSnapshot(db.as.worker, account))!);
  await note('0xbb', 3_000_000n, 150);
  const next = (await readStrk20BalanceSnapshot(db.as.worker, account))!;
  expect(next.availableUnits).toBe(4_000_000n);
  expect(await writeStrk20BalanceSnapshot(db.as.worker, next)).toEqual({ written: true, changed: true });
});

test('never replaces a snapshot with one from an older block', async () => {
  await scanned(200);
  await note('0xaa', 1_000_000n, 150);
  const newer = (await readStrk20BalanceSnapshot(db.as.worker, account))!;
  await writeStrk20BalanceSnapshot(db.as.worker, newer);
  const older: Strk20BalanceSnapshot = { ...newer, blockNumber: 150, availableUnits: 0n };
  expect(await writeStrk20BalanceSnapshot(db.as.worker, older)).toEqual({ written: false, changed: false });
  const { rows } = await db.admin.query<{ available_units: string; block_number: string }>(
    'select available_units::text, block_number::text from indexing.balance_snapshots where account_ref = $1', [account]);
  expect(rows[0]).toEqual({ available_units: '1000000', block_number: '200' });
});

test('the owner reads their own snapshot and nobody else reads it', async () => {
  await scanned(200);
  await note('0xaa', 1_000_000n, 150);
  await writeStrk20BalanceSnapshot(db.as.worker, (await readStrk20BalanceSnapshot(db.as.worker, account))!);
  const client = await db.as.app.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('obiba.uid', 'uid-1', true)");
    const mine = await client.query('select available_units::text from indexing.balance_snapshots where account_ref = $1', [account]);
    expect(mine.rows[0]).toEqual({ available_units: '1000000' });
    await client.query("select set_config('obiba.uid', 'uid-2', true)");
    const theirs = await client.query('select 1 from indexing.balance_snapshots where account_ref = $1', [account]);
    expect(theirs.rowCount).toBe(0);
    await client.query('rollback');
  } finally {
    client.release();
  }
});

test('refuses a snapshot for an account that is not active', async () => {
  await scanned(200);
  await db.admin.query('update starknet.accounts set frozen = true where id = $1', [account]);
  expect(await readStrk20BalanceSnapshot(db.as.worker, account)).toBeNull();
});
