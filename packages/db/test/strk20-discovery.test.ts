import { randomBytes, randomUUID } from 'node:crypto';
import { pendingStrk20Discovery, releaseStrk20Scan, revokeStrk20OrphanKeys } from '../../starknet/src/strk20-discovery';
import { createStrk20KeyStore } from '../../starknet/src/strk20-viewing-keys';
import { normalizeHex } from '../../starknet/src/assets';
import { startDb, type Harness } from './harness';

jest.setTimeout(180_000);

const KEK = randomBytes(32).toString('base64');
let db: Harness;

beforeAll(async () => {
  db = await startDb();
});

afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  await db.admin.query('truncate starknet.accounts cascade');
});

async function account(uid: string): Promise<{ id: string; address: string }> {
  const id = randomUUID();
  const address = '0x0' + id.replace(/-/g, '').slice(0, 40);
  await db.admin.query(
    `insert into starknet.accounts(id,owner_uid,business_id,account_class,smart_account_address,stark_public_key,
      asset_contract,gateway_contract,ledger_contract,passkey_enabled,can_receive,status,public_balance_units)
      values ($1,$2,null,'PERSONAL',$3,'0x0','0x65','0x66','0x67',true,true,'ACTIVE',0)`,
    [id, uid, address],
  );
  return { id, address };
}

async function withKey(uid: string): Promise<{ id: string; address: string }> {
  const created = await account(uid);
  await db.admin.query(
    'insert into starknet.strk20_background_sync (account_id, owner_uid, enabled) values ($1, $2, true)',
    [created.id, uid],
  );
  await createStrk20KeyStore(db.as.savings, KEK).put(created.address, randomBytes(32));
  return created;
}

async function scannedAt(id: string, checkedAt: string): Promise<void> {
  await db.admin.query(
    `insert into starknet.strk20_note_snapshots(account_id, block_number, block_hash, checked_at)
     values ($1, 100, '0xabc', now() - make_interval(secs => $2::double precision))
     on conflict (account_id) do update set checked_at = excluded.checked_at`,
    [id, Number(checkedAt)],
  );
}

test('scans an account that only received money, with no operation of its own', async () => {
  const receiver = await withKey('uid-receiver');
  const targets = await pendingStrk20Discovery(db.as.worker);
  expect(targets.map((t) => t.accountId)).toEqual([receiver.id]);
  expect(targets[0]!.ownerUid).toBe('uid-receiver');
  expect(targets[0]!.maxPoolFee).toBe(0n);
});

test('skips an account scanned a moment ago and returns once it goes stale', async () => {
  const held = await withKey('uid-fresh');
  await scannedAt(held.id, '5');
  expect(await pendingStrk20Discovery(db.as.worker)).toEqual([]);
  await scannedAt(held.id, '120');
  expect((await pendingStrk20Discovery(db.as.worker)).map((t) => t.accountId)).toEqual([held.id]);
});

test('scans a freshly scanned account again when an operation moved after the scan', async () => {
  const mover = await withKey('uid-mover');
  await scannedAt(mover.id, '5');
  await db.admin.query(
    `insert into starknet.strk20_operations(id, account_id, request_key, direction, amount_units, max_gas_fee,
       max_pool_fee, state, reservation_expires_at, transaction_hash, updated_at)
     values ($1, $2, $3, 'SHIELD', 1000000, 0, 7777, 'SUBMITTED', now() + interval '1 hour', '0xfeed', now())`,
    [randomUUID(), mover.id, randomUUID()],
  );
  const targets = await pendingStrk20Discovery(db.as.worker);
  expect(targets.map((t) => t.accountId)).toEqual([mover.id]);
  expect(targets[0]!.maxPoolFee).toBe(7777n);
});

test('never scans an account with no stored viewing key', async () => {
  await account('uid-no-key');
  expect(await pendingStrk20Discovery(db.as.worker)).toEqual([]);
});

test('stops scanning once the key is revoked', async () => {
  const held = await withKey('uid-revoked');
  await createStrk20KeyStore(db.as.savings, KEK).revoke(held.address);
  expect(await pendingStrk20Discovery(db.as.worker)).toEqual([]);
});

test('scans the longest-waiting account first and bounds the batch', async () => {
  const first = await withKey('uid-a');
  const second = await withKey('uid-b');
  const third = await withKey('uid-c');
  await scannedAt(first.id, '600');
  await scannedAt(second.id, '300');
  await scannedAt(third.id, '900');
  const order = (await pendingStrk20Discovery(db.as.worker)).map((t) => t.accountId);
  expect(order).toEqual([third.id, first.id, second.id]);
  for (const id of order) await releaseStrk20Scan(db.as.worker, id);
  expect((await pendingStrk20Discovery(db.as.worker, { limit: 2 })).map((t) => t.accountId)).toEqual([third.id, first.id]);
});

test('revokes and reports the key of an account that is no longer active', async () => {
  const frozen = await withKey('uid-frozen');
  const live = await withKey('uid-live');
  await db.admin.query('update starknet.accounts set frozen = true where id = $1', [frozen.id]);
  expect(await revokeStrk20OrphanKeys(db.as.worker)).toEqual([normalizeHex(frozen.address)]);
  expect(await revokeStrk20OrphanKeys(db.as.worker)).toEqual([]);
  expect((await pendingStrk20Discovery(db.as.worker)).map((t) => t.accountId)).toEqual([live.id]);
});

test('hands an account to one scanner at a time and back when the scan ends', async () => {
  const held = await withKey('uid-leased');
  const first = await pendingStrk20Discovery(db.as.worker, { holder: 'worker-a' });
  expect(first.map((t) => t.accountId)).toEqual([held.id]);

  expect(await pendingStrk20Discovery(db.as.worker, { holder: 'worker-b' })).toEqual([]);

  await releaseStrk20Scan(db.as.worker, held.id);
  const again = await pendingStrk20Discovery(db.as.worker, { holder: 'worker-b' });
  expect(again.map((t) => t.accountId)).toEqual([held.id]);
});

test('takes an abandoned scan back once its lease runs out', async () => {
  const held = await withKey('uid-abandoned');
  await pendingStrk20Discovery(db.as.worker, { holder: 'worker-a' });
  expect(await pendingStrk20Discovery(db.as.worker, { holder: 'worker-b' })).toEqual([]);

  await db.admin.query(
    `update starknet.strk20_scan_leases set leased_at = now() - interval '1 hour', expires_at = now() - interval '1 second'
      where account_id = $1`,
    [held.id],
  );
  const taken = await pendingStrk20Discovery(db.as.worker, { holder: 'worker-b' });
  expect(taken.map((t) => t.accountId)).toEqual([held.id]);
  const { rows } = await db.admin.query<{ holder: string }>(
    'select holder from starknet.strk20_scan_leases where account_id = $1', [held.id]);
  expect(rows[0]!.holder).toBe('worker-b');
});

test('two scanners asking at once never get the same account', async () => {
  const accounts = [await withKey('uid-1'), await withKey('uid-2'), await withKey('uid-3')];
  const [a, b] = await Promise.all([
    pendingStrk20Discovery(db.as.worker, { holder: 'worker-a' }),
    pendingStrk20Discovery(db.as.worker, { holder: 'worker-b' }),
  ]);
  const taken = [...a, ...b].map((t) => t.accountId);
  expect(new Set(taken).size).toBe(taken.length);
  expect(taken.length).toBeGreaterThan(0);
  expect(taken.every((id) => accounts.some((account) => account.id === id))).toBe(true);
});

test('drops the lease with the account', async () => {
  const held = await withKey('uid-gone');
  await pendingStrk20Discovery(db.as.worker, { holder: 'worker-a' });
  await db.admin.query('delete from starknet.accounts where id = $1', [held.id]);
  const { rowCount } = await db.admin.query('select 1 from starknet.strk20_scan_leases where account_id = $1', [held.id]);
  expect(rowCount).toBe(0);
});
