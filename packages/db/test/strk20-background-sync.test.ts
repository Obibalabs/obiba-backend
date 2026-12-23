import { randomBytes, randomUUID } from 'node:crypto';
import { normalizeHex } from '../../starknet/src/assets';
import { pendingStrk20Discovery, revokeStrk20OrphanKeys } from '../../starknet/src/strk20-discovery';
import { createStrk20KmsCipher } from '../../starknet/src/strk20-kms';
import { createStrk20KeyStore, createStrk20KmsSealer } from '../../starknet/src/strk20-viewing-keys';
import { startDb, type Harness } from './harness';

jest.setTimeout(180_000);

const KEK = randomBytes(32).toString('base64');
let db: Harness;
let account: string;
let address: string;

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
  address = '0x0' + account.replace(/-/g, '').slice(0, 40);
  await db.admin.query(
    `insert into starknet.accounts(id,owner_uid,business_id,account_class,smart_account_address,stark_public_key,
      asset_contract,gateway_contract,ledger_contract,passkey_enabled,can_receive,status,public_balance_units)
      values ($1,'uid-1',null,'PERSONAL',$2,'0x0','0x65','0x66','0x67',true,true,'ACTIVE',0)`,
    [account, address],
  );
});

async function decide(uid: string, enabled: boolean): Promise<boolean> {
  const client = await db.as.app.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('obiba.uid', $1, true)", [uid]);
    const { rows } = await client.query<{ set_strk20_background_sync: boolean }>(
      'select starknet.set_strk20_background_sync($1, $2)', [account, enabled]);
    await client.query('commit');
    return rows[0]!.set_strk20_background_sync;
  } finally {
    client.release();
  }
}

test('nothing is scanned and no key is served until the owner agrees', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  expect(await store.put(address, randomBytes(32))).toBe(false);
  expect(await pendingStrk20Discovery(db.as.worker)).toEqual([]);

  expect(await decide('uid-1', true)).toBe(true);
  expect(await store.put(address, randomBytes(32))).toBe(true);
  expect((await pendingStrk20Discovery(db.as.worker)).map((t) => t.accountId)).toEqual([account]);
});

test('turning background updates off deletes the key and the snapshot', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await decide('uid-1', true);
  await store.put(address, randomBytes(32));
  await db.admin.query(
    `insert into indexing.balance_snapshots (provider_id, account_ref, owner_uid, decimals, available_units,
       pending_units, confirmed_units, block_number, block_hash)
     values ('starknet-strk20', $1, 'uid-1', 6, 1000000, 0, 1000000, 100, '0xabc')`,
    [account],
  );

  expect(await decide('uid-1', false)).toBe(true);

  expect(await store.get(address)).toBeNull();
  const { rows } = await db.admin.query<{ sealed: Buffer; revoked_at: Date | null }>(
    'select sealed, revoked_at from starknet.strk20_viewing_keys where account_address = $1', [normalizeHex(address)]);
  expect(rows[0]!.sealed.equals(Buffer.alloc(60))).toBe(true);
  expect(rows[0]!.revoked_at).not.toBeNull();
  const snap = await db.admin.query('select 1 from indexing.balance_snapshots where account_ref = $1', [account]);
  expect(snap.rowCount).toBe(0);
  expect(await pendingStrk20Discovery(db.as.worker)).toEqual([]);
});

test('withdrawing agreement is recorded in the audit log without any key material', async () => {
  await decide('uid-1', true);
  await decide('uid-1', false);
  const { rows } = await db.admin.query<{ action: string; target: string; details: { enabled: boolean } }>(
    "select action, target, details from audit.log where action = 'savings.background_sync' and target = $1 order by id",
    [account]);
  expect(rows.map((row) => row.details.enabled)).toEqual([true, false]);
  expect(rows.every((row) => row.target === account)).toBe(true);
});

test('reading a key is recorded, naming the account and never the key', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await decide('uid-1', true);
  const key = randomBytes(32);
  await store.put(address, key);
  expect(Buffer.from((await store.get(address, 'discovery'))!.bytes)).toEqual(key);
  const { rows } = await db.admin.query<{ actor: string; target: string; details: Record<string, unknown> }>(
    "select actor, target, details from audit.log where action = 'savings.viewing_key.read' and target = $1",
    [account]);
  expect(rows).toHaveLength(1);
  expect(rows[0]!).toMatchObject({ actor: 'savings-indexer', target: account });
  expect(JSON.stringify(rows[0]!.details)).not.toContain(key.toString('hex'));
  expect(Object.keys(rows[0]!.details).sort()).toEqual(['kekId', 'reason']);
});

test('no other service can read a sealed key, not even the worker', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await decide('uid-1', true);
  await store.put(address, randomBytes(32));
  for (const role of ['worker', 'app', 'indexer', 'guardian', 'ops', 'nobody'] as const) {
    await expect(db.as[role].query('select sealed from starknet.strk20_viewing_keys')).rejects.toThrow();
  }
  const metadata = await db.as.worker.query('select account_address, revoked_at from starknet.strk20_viewing_keys');
  expect(metadata.rowCount).toBe(1);
});

test('the worker can still retire a key it cannot read', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await decide('uid-1', true);
  await store.put(address, randomBytes(32));
  await db.admin.query('update starknet.accounts set frozen = true where id = $1', [account]);
  expect(await revokeStrk20OrphanKeys(db.as.worker)).toEqual([normalizeHex(address)]);
  expect(await store.get(address)).toBeNull();
});

test('only the owner can decide for their own account', async () => {
  expect(await decide('uid-2', true)).toBe(false);
  expect(await decide('uid-1', true)).toBe(true);
  const client = await db.as.app.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('obiba.uid', 'uid-2', true)");
    const seen = await client.query('select 1 from starknet.strk20_background_sync where account_id = $1', [account]);
    expect(seen.rowCount).toBe(0);
    await client.query('rollback');
  } finally {
    client.release();
  }
});

test('refuses to serve a key when the access log cannot be written', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await decide('uid-1', true);
  await store.put(address, randomBytes(32));
  await db.admin.query('revoke insert on audit.log from obiba_savings_indexer');
  try {
    await expect(store.get(address)).rejects.toThrow();
  } finally {
    await db.admin.query('grant insert on audit.log to obiba_savings_indexer');
  }
  expect(await store.get(address)).not.toBeNull();
});

function kmsSealer() {
  const master = randomBytes(32);
  const wrapped = new Map<string, Buffer>();
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith(':encrypt')) {
      const id = randomBytes(24).toString('base64');
      wrapped.set(id, Buffer.concat([master.subarray(0, 0), Buffer.from(body.plaintext, 'base64')]));
      return new Response(JSON.stringify({ ciphertext: Buffer.from(id, 'utf8').toString('base64') }), { status: 200 });
    }
    const id = Buffer.from(body.ciphertext, 'base64').toString('utf8');
    const plain = wrapped.get(id);
    if (!plain) return new Response('{}', { status: 400 });
    return new Response(JSON.stringify({ plaintext: plain.toString('base64') }), { status: 200 });
  }) as unknown as typeof fetch;
  return createStrk20KmsSealer(createStrk20KmsCipher({
    keyName: 'projects/obiba-test-project/locations/us-central1/keyRings/obiba-testnet/cryptoKeys/savings-viewing-key-kek',
    accessToken: async () => 'token', fetchImpl,
  }));
}

test('an account set up before background sync existed can turn it on without being recreated', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await db.admin.query(
    `insert into indexing.balance_snapshots (provider_id, account_ref, owner_uid, decimals, available_units,
       pending_units, confirmed_units, block_number, block_hash)
     values ('starknet-strk20', $1, 'uid-1', 6, 2500000, 0, 2500000, 500, '0xfeed')`,
    [account],
  );
  const before = (await db.admin.query('select smart_account_address, status from starknet.accounts where id = $1', [account])).rows[0];
  expect((await db.admin.query('select 1 from starknet.strk20_background_sync where account_id = $1', [account])).rowCount).toBe(0);

  expect(await decide('uid-1', true)).toBe(true);
  const key = randomBytes(32);
  expect(await store.put(address, key)).toBe(true);
  expect(Buffer.from((await store.get(address))!.bytes)).toEqual(key);
  expect((await pendingStrk20Discovery(db.as.worker)).map((t) => t.accountId)).toEqual([account]);

  const after = (await db.admin.query('select smart_account_address, status from starknet.accounts where id = $1', [account])).rows[0];
  expect(after).toEqual(before);
  const snapshot = (await db.admin.query('select available_units::text from indexing.balance_snapshots where account_ref = $1', [account])).rows[0];
  expect(snapshot).toEqual({ available_units: '2500000' });
});

test('turning background sync off and on again keeps the same Savings account', async () => {
  const store = createStrk20KeyStore(db.as.savings, KEK);
  await decide('uid-1', true);
  await store.put(address, randomBytes(32));
  const address1 = (await db.admin.query('select smart_account_address from starknet.accounts where id = $1', [account])).rows[0];

  expect(await decide('uid-1', false)).toBe(true);
  expect(await store.get(address)).toBeNull();

  expect(await decide('uid-1', true)).toBe(true);
  const resupplied = randomBytes(32);
  expect(await store.put(address, resupplied)).toBe(true);
  expect(Buffer.from((await store.get(address))!.bytes)).toEqual(resupplied);
  expect((await db.admin.query('select smart_account_address from starknet.accounts where id = $1', [account])).rows[0]).toEqual(address1);
  const { rows } = await db.admin.query<{ revoked_at: Date | null }>(
    'select revoked_at from starknet.strk20_viewing_keys where account_address = $1', [normalizeHex(address)]);
  expect(rows[0]!.revoked_at).toBeNull();
});

test('a key sealed through Cloud KMS is stored, served and retired like any other', async () => {
  const sealer = kmsSealer();
  const store = createStrk20KeyStore(db.as.savings, sealer);
  await decide('uid-1', true);
  const key = randomBytes(32);
  expect(await store.put(address, key)).toBe(true);
  const stored = (await db.admin.query<{ sealed: Buffer; kek_id: string }>(
    'select sealed, kek_id from starknet.strk20_viewing_keys where account_address = $1', [normalizeHex(address)])).rows[0]!;
  expect(stored.sealed.length).toBeGreaterThan(60);
  expect(stored.sealed.includes(key)).toBe(false);
  expect(stored.kek_id).toBe(sealer.kekId);
  expect(Buffer.from((await store.get(address))!.bytes)).toEqual(key);

  expect(await decide('uid-1', false)).toBe(true);
  const zeroed = (await db.admin.query<{ sealed: Buffer }>(
    'select sealed from starknet.strk20_viewing_keys where account_address = $1', [normalizeHex(address)])).rows[0]!;
  expect(zeroed.sealed.equals(Buffer.alloc(60))).toBe(true);
  expect(await store.get(address)).toBeNull();
});

test('a key sealed under one KMS key is refused by another', async () => {
  const mine = createStrk20KeyStore(db.as.savings, kmsSealer());
  await decide('uid-1', true);
  await mine.put(address, randomBytes(32));
  const theirs = createStrk20KeyStore(db.as.savings, kmsSealer());
  await expect(theirs.get(address)).rejects.toThrow('STRK20 viewing key unavailable');
});
