import { randomBytes, randomUUID } from 'node:crypto';
import { createStrk20KeyStore } from '../../starknet/src/strk20-viewing-keys';
import { normalizeHex } from '../../starknet/src/assets';
import { startDb, type Harness } from './harness';

jest.setTimeout(180_000);

const KEK = randomBytes(32).toString('base64');
let db: Harness;
let account: string;
let address: string;
let stored: string;

beforeAll(async () => {
  db = await startDb();
});

afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  await db.admin.query('truncate starknet.accounts cascade');
  account = randomUUID();
  address = '0x0' + account.replace(/-/g, '').slice(0, 40);
  stored = normalizeHex(address);
  await db.admin.query(
    `insert into starknet.accounts(id,owner_uid,business_id,account_class,smart_account_address,stark_public_key,
      asset_contract,gateway_contract,ledger_contract,passkey_enabled,can_receive,status,public_balance_units)
      values ($1,'uid-1',null,'PERSONAL',$2,'0x0','0x65','0x66','0x67',true,true,'ACTIVE',0)`,
    [account, address],
  );
  await db.admin.query(
    "insert into starknet.strk20_background_sync (account_id, owner_uid, enabled) values ($1, 'uid-1', true)",
    [account],
  );
});

test('keeps a viewing key encrypted at rest and reads it back', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  const key = randomBytes(32);
  expect(await store.put(address, key)).toBe(true);

  const { rows } = await db.admin.query<{ sealed: Buffer; kek_id: string; owner_uid: string }>(
    'select sealed, kek_id, owner_uid from starknet.strk20_viewing_keys where account_address = $1',
    [stored],
  );
  expect(rows[0]!.owner_uid).toBe('uid-1');
  expect(rows[0]!.sealed.length).toBe(60);
  expect(rows[0]!.sealed.includes(key)).toBe(false);

  const found = await store.get(address);
  expect(Buffer.from(found!.bytes)).toEqual(key);
  expect(found!.accountId).toBe(account);
});

test('refuses a key for an account that is not an active personal account', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await db.admin.query("update starknet.accounts set frozen = true where id = $1", [account]);
  expect(await store.put(address, randomBytes(32))).toBe(false);
  await db.admin.query("update starknet.accounts set frozen = false, status = 'FROZEN' where id = $1", [account]);
  expect(await store.put(address, randomBytes(32))).toBe(false);
  expect(await store.get(address)).toBeNull();
});

test('revoking zeroes the ciphertext and stops serving the key', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await store.put(address, randomBytes(32));
  expect(await store.revoke(address)).toBe(true);
  const { rows } = await db.admin.query<{ sealed: Buffer; revoked_at: Date }>(
    'select sealed, revoked_at from starknet.strk20_viewing_keys where account_address = $1',
    [stored],
  );
  expect(rows[0]!.sealed.equals(Buffer.alloc(60))).toBe(true);
  expect(rows[0]!.revoked_at).not.toBeNull();
  expect(await store.get(address)).toBeNull();
  expect(await store.live()).toEqual([]);
});

test('rotating a key replaces it and clears the revocation', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await store.put(address, randomBytes(32));
  await store.revoke(address);
  const fresh = randomBytes(32);
  expect(await store.put(address, fresh)).toBe(true);
  expect(Buffer.from((await store.get(address))!.bytes)).toEqual(fresh);
  expect(await store.live()).toEqual([{ accountAddress: stored, accountId: account, ownerUid: 'uid-1' }]);
});

test('deleting the account removes the key with it', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await store.put(address, randomBytes(32));
  await db.admin.query('delete from starknet.accounts where id = $1', [account]);
  const { rowCount } = await db.admin.query('select 1 from starknet.strk20_viewing_keys where account_address = $1', [stored]);
  expect(rowCount).toBe(0);
});

test('no customer-facing or ops role can read a sealed key', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await store.put(address, randomBytes(32));
  for (const role of ['app', 'indexer', 'guardian', 'nobody'] as const) {
    await expect(db.as[role].query('select sealed from starknet.strk20_viewing_keys')).rejects.toThrow();
  }
  await expect(db.as.ops.query('select sealed from starknet.strk20_viewing_keys')).rejects.toThrow();
  await expect(db.as.worker.query('select sealed from starknet.strk20_viewing_keys')).rejects.toThrow();
  const health = await db.as.ops.query('select account_id, kek_id, revoked_at from starknet.strk20_viewing_key_health');
  expect(health.rowCount).toBe(1);
  expect(Object.keys(health.rows[0]!)).not.toContain('sealed');
});

test('the owner can see that a key is stored and nothing more', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  expect(await store.put(address, randomBytes(32))).toBe(true);
  const client = await db.as.app.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('obiba.uid', 'uid-1', true)");
    const mine = await client.query<{ stored: boolean; revoked: boolean }>(
      'select * from starknet.strk20_viewing_key_state($1)', [account]);
    expect(mine.rows[0]!).toMatchObject({ stored: true, revoked: false });
    await client.query("select set_config('obiba.uid', 'uid-2', true)");
    const theirs = await client.query('select * from starknet.strk20_viewing_key_state($1)', [account]);
    expect(theirs.rowCount).toBe(0);
    await client.query('rollback');
  } finally {
    client.release();
  }
});

test('the table refuses a malformed address or ciphertext', async () => {
  await expect(db.admin.query(
    `insert into starknet.strk20_viewing_keys(account_address, account_id, owner_uid, kek_id, sealed)
     values ('nothex', $1, 'uid-1', '0123456789abcdef', decode(repeat('00', 60), 'hex'))`, [account])).rejects.toThrow();
  await expect(db.admin.query(
    `insert into starknet.strk20_viewing_keys(account_address, account_id, owner_uid, kek_id, sealed)
     values ('0xaa', $1, 'uid-1', '0123456789abcdef', decode(repeat('00', 10), 'hex'))`, [account])).rejects.toThrow();
});
