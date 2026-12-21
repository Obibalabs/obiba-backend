import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { CIRCLE_SEPOLIA_USDC, normalizeHex, STARKNET_SEPOLIA_CHAIN_ID } from '../src/assets';
import { Strk20Operations, type Strk20AuthorizationBinding, type Strk20Intent } from '../src/strk20-operations';
import { strk20Pool, STRK20_OFFICIAL_SEPOLIA_POOL, STRK20_SEPOLIA_POOL_CLASS } from '../src/strk20-pool';

const pgUrl = process.env.STARKNET_PG_TEST_URL;
const describePg = pgUrl ? describe : describe.skip;
const configured = strk20Pool('0x15f6ee7675ebdcc3fec295d44497733dadd3b98f93b17a056d2d363c286f4dd', STRK20_SEPOLIA_POOL_CLASS);
const ALICE_ADDRESS = '0x55';
const BOB_ADDRESS = '0x56';
const asset = normalizeHex(CIRCLE_SEPOLIA_USDC.address);

describePg('STRK20 passkey authorization binding', () => {
  const admin = new Pool({ connectionString: pgUrl });
  const worker = new Pool({ connectionString: pgUrl, options: '-c role=obiba_worker' });
  const db = new Strk20Operations(worker);
  let alice: string;
  let bob: string;
  let operationId: string;

  const intent = (change: Partial<Strk20Intent> = {}): Strk20Intent => ({
    uid: 'alice', accountId: alice, requestKey: randomUUID(), direction: 'TRANSFER', amountUnits: 500n,
    recipientId: bob, maxPoolFee: 100n, maxGasFee: 1000n, ...change,
  });

  const binding = (change: Partial<Strk20AuthorizationBinding> = {}): Strk20AuthorizationBinding => ({
    operationId, accountId: alice, uid: 'alice', stage: 'SUBMIT', chainId: STARKNET_SEPOLIA_CHAIN_ID,
    poolAddress: configured.address, accountAddress: ALICE_ADDRESS, asset, direction: 'TRANSFER',
    amountUnits: 500n, recipientAddress: BOB_ADDRESS, maxGasFee: 1000n, maxPoolFee: 100n, ...change,
  });

  beforeEach(async () => {
    await admin.query('truncate starknet.accounts cascade');
    alice = randomUUID();
    bob = randomUUID();
    for (const [id, uid, addr] of [[alice, 'alice', ALICE_ADDRESS], [bob, 'bob', BOB_ADDRESS]]) {
      await admin.query(`insert into starknet.accounts(id,owner_uid,business_id,account_class,smart_account_address,stark_public_key,
        asset_contract,gateway_contract,ledger_contract,passkey_enabled,can_receive,status,public_balance_units)
        values ($1,$2,null,'PERSONAL',$3,'0x0',$4,'0x66','0x67',true,true,'ACTIVE',1000)`, [id, uid, addr, asset]);
    }
    await admin.query(`insert into starknet.strk20_notes(note_id,account_id,nullifier,amount_units,created_block,verified_block,verified_block_hash)
      values ('0x101',$1,'0x201',500,10,20,'0x999')`, [alice]);
    operationId = (await db.reserve(intent(), { number: 20, hash: '0x999' })).id;
  });

  afterAll(async () => { await Promise.all([admin.end(), worker.end()]); });

  test('records an authorization only when it matches the stored operation', async () => {
    await db.recordAuthorization('0xaaa1', binding());
    await expect(db.requireAuthorization('0xaaa1', binding())).resolves.toBeUndefined();
    const [row] = (await admin.query('select * from starknet.strk20_authorizations where digest = $1', ['0xaaa1'])).rows;
    expect(row).toMatchObject({ operation_id: operationId, account_id: alice, owner_uid: 'alice', stage: 'SUBMIT',
      direction: 'TRANSFER', amount_units: '500', max_gas_fee: '1000', max_pool_fee: '100' });
  });

  test('is idempotent for an identical re-authorization of the same digest', async () => {
    await db.recordAuthorization('0xaaa2', binding());
    await expect(db.recordAuthorization('0xaaa2', binding())).resolves.toBeUndefined();
    expect((await admin.query('select count(*) from starknet.strk20_authorizations')).rows[0].count).toBe('1');
  });

  test('refuses to re-authorize the same digest with different terms', async () => {
    await db.recordAuthorization('0xaaa3', binding());
    for (const change of [
      { amountUnits: 499n }, { recipientAddress: '0x57' }, { maxGasFee: 1001n }, { maxPoolFee: 99n },
      { accountAddress: '0x58' }, { asset: '0x77' }, { chainId: '0x534e5f4d41494e' }, { uid: 'bob' },
      { poolAddress: STRK20_OFFICIAL_SEPOLIA_POOL },
    ] as Partial<Strk20AuthorizationBinding>[]) {
      await expect(db.recordAuthorization('0xaaa3', binding(change))).rejects.toThrow(/STRK20 authorization|Invalid STRK20 authorization/);
      await expect(db.requireAuthorization('0xaaa3', binding(change))).rejects.toThrow(/STRK20 authorization|Invalid STRK20 authorization/);
    }
    await expect(db.requireAuthorization('0xaaa3', binding())).resolves.toBeUndefined();
  });

  test('refuses an authorization whose terms contradict the stored operation', async () => {
    await expect(db.recordAuthorization('0xaaa4', binding({ amountUnits: 501n }))).rejects.toThrow('STRK20 authorization changed');
    await expect(db.recordAuthorization('0xaaa4', binding({ maxGasFee: 2000n }))).rejects.toThrow('STRK20 authorization changed');
    await expect(db.recordAuthorization('0xaaa4', binding({ direction: 'SHIELD', recipientAddress: null }))).rejects.toThrow('STRK20 authorization changed');
    expect((await admin.query('select count(*) from starknet.strk20_authorizations')).rows[0].count).toBe('0');
  });

  test('allows one authorization per stage and rejects a second digest for the same stage', async () => {
    await db.recordAuthorization('0xaaa5', binding({ stage: 'PROOF' }));
    await db.recordAuthorization('0xaaa6', binding({ stage: 'SUBMIT' }));
    await expect(db.recordAuthorization('0xaaa7', binding({ stage: 'SUBMIT' }))).rejects.toThrow();
    expect((await admin.query('select count(*) from starknet.strk20_authorizations')).rows[0].count).toBe('2');
  });

  test('rejects malformed bindings before touching the database', async () => {
    await expect(db.recordAuthorization('0x0', binding())).rejects.toThrow('Invalid STRK20 authorization');
    await expect(db.recordAuthorization('0xaaa8', binding({ accountAddress: configured.address }))).rejects.toThrow('Invalid STRK20 authorization');
    await expect(db.recordAuthorization('0xaaa8', binding({ recipientAddress: ALICE_ADDRESS }))).rejects.toThrow('Invalid STRK20 authorization');
    await expect(db.recordAuthorization('0xaaa8', binding({ direction: 'SHIELD' }))).rejects.toThrow('Invalid STRK20 authorization');
    await expect(db.recordAuthorization('0xaaa8', binding({ amountUnits: 0n }))).rejects.toThrow('Invalid STRK20 authorization');
    await expect(db.recordAuthorization('0xaaa8', binding({ operationId: 'not-a-uuid' }))).rejects.toThrow('Invalid STRK20 authorization');
    expect((await admin.query('select count(*) from starknet.strk20_authorizations')).rows[0].count).toBe('0');
  });

  test('requireAuthorization fails when nothing was ever authorized', async () => {
    await expect(db.requireAuthorization('0xaaa9', binding())).rejects.toThrow('STRK20 authorization changed');
  });
});
