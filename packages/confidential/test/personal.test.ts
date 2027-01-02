import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Keypair, Networks, xdr } from '@stellar/stellar-sdk';
import { MemorySink } from '../src/alerts';
import { BATCH_TOPIC, BatchParties } from '../src/parties';
import { TestFaucet } from '../src/personal/faucet';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { PgRequestLedger } from '../src/personal/requests';
import { commitmentHex, proveRequestAmount, randomScalar } from './request-prover';
import { verifyRequestAmount } from '../src/personal/request-proof';
import { DEPOSIT_COUNTERPARTY, PERSONAL_DEFAULTS, PersonalAccounts, importAuditorKeys } from '../src/personal/service';
import { SHIELD_SUBJECT, TESTNET_CUSTODY_SCHEMA, TESTNET_PASSPHRASE } from '../src/custody/testnet-keystore';
import { PROOF_BYTES } from '../src/personal/validate';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, Relayer } from '../src/relayer';
import { RpcPool } from '../src/rpc';
import type { InvocationRequest } from '../src/soroban';
import { FakeChain, FakeFactory, FakeRpc } from './fakes';
import { FakePersonalChain, OTHER_TOKEN, TOKEN, addr, invocation, keypair, point, register, transfer, transferData } from './personal-fixtures';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const [AMA, KOFI, ESI, YAW, ABENA] = ['uid-q-ama', 'uid-q-kofi', 'uid-q-esi', 'uid-q-yaw', 'uid-q-abena'];
const [AMA_KEY, KOFI_KEY, ESI_KEY, YAW_KEY, THIEF_KEY, ABENA_KEY] = [keypair(21), keypair(22), keypair(23), keypair(24), keypair(25), keypair(26)];
const KEYS: Record<string, { spendingKey: string; viewingKey: string }> = {
  [AMA]: { spendingKey: point(), viewingKey: point() },
  [KOFI]: { spendingKey: point(), viewingKey: point() },
  [YAW]: { spendingKey: point(), viewingKey: point() },
  [ABENA]: { spendingKey: point(), viewingKey: point() },
};

let dbs: TwoDatabases;
let clock = 1_900_000_000;
const now = () => clock;
const caller = (uid: string): VerifiedCaller => ({ uid, email: null, emailVerified: true, authTime: clock });



let chain: FakePersonalChain;
let relayer: Relayer;
let personal: PersonalAccounts;

async function jobs(): Promise<number> {
  return (await dbs.confidential.query('select count(*)::int as n from relay_jobs')).rows[0].n;
}

async function confirm(operationId: string) {
  await dbs.confidential.query("update relay_jobs set state = 'confirmed', tx_hash = $2 where operation_id = $1", [operationId, 'e'.repeat(64)]);
}

async function activate(uid: string, kp: Keypair) {
  const setup = await personal.setup(caller(uid), { account: kp.publicKey(), ...KEYS[uid]! });
  await personal.register(caller(uid), await register(kp, setup.auditorId, KEYS[uid]!));
  await personal.provision();
  const { rows } = await dbs.confidential.query('select register_operation from personal_accounts where uid = $1', [uid]);
  await confirm(rows[0].register_operation);
  chain.registered.set(kp.publicKey(), { spendingKey: KEYS[uid]!.spendingKey, viewingKey: KEYS[uid]!.viewingKey, spendable: point(), receiving: point(), auditorId: setup.auditorId });
  clock += 5;
  await personal.provision();
  expect((await personal.view(caller(uid)))?.state).toBe('active');
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  let n = 0;
  for (const [uid, name, handle] of [[AMA, 'Ama Owusu', 'qama'], [KOFI, 'Kofi Asare', 'qkofi'], [ESI, 'Esi Badu', 'qesi'], [YAW, 'Yaw Mensah', 'qyaw'], [ABENA, 'Abena Ofori', 'qabena']]) {
    await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, $2, $3, $4, $5)', [uid, name, handle, `${handle}@example.com`, `+23324${String(++n).padStart(7, '0')}`]);
  }
  chain = new FakePersonalChain();
  const alerts = new MemorySink();
  relayer = new Relayer(dbs.confidential, new RpcPool([new FakeRpc('a', new FakeChain())]), new FakeFactory(), alerts, {
    ...DEFAULT_OPTIONS, owner: 'w', source: Keypair.random().publicKey(), feeFloor: 0n, now,
    allow: { [TOKEN]: ['register', 'confidential_transfer', 'merge', 'withdraw'] }, bound: BOUND_FUNCTIONS, quotaPerHour: { user: 30, business: 50 },
  });
  personal = new PersonalAccounts(dbs.confidential, new PgLiveDirectory(dbs.bridge), chain, relayer, { ...PERSONAL_DEFAULTS, token: TOKEN, passphrase: Networks.TESTNET, groupId: 1, now }, new PgRequestLedger(dbs.bridge));
  await importAuditorKeys(dbs.confidential, [1000, 1001, 1002, 1003, 1004].map((auditorId) => ({ auditorId, point: point() })));
}, 300_000);

afterAll(async () => {
  await dbs?.stop();
});

describe('private balance setup', () => {
  test('setup takes the next pool auditor key, stores no secret and is idempotent', async () => {
    const first = await personal.setup(caller(AMA), { account: AMA_KEY.publicKey(), ...KEYS[AMA]! });
    expect(first).toMatchObject({ state: 'awaiting_registration', account: AMA_KEY.publicKey(), auditorId: 1000, latestLedger: 5_000 });
    await expect(personal.setup(caller(AMA), { account: AMA_KEY.publicKey(), ...KEYS[AMA]! })).resolves.toMatchObject({ auditorId: 1000 });
    const columns = (await dbs.confidential.query("select column_name from information_schema.columns where table_name = 'personal_accounts'")).rows.map((r) => r.column_name);
    expect(columns).not.toEqual(expect.arrayContaining(['secret', 'sk', 'private_key', 'amount', 'balance']));
  });

  test('a second device with different keys cannot replace the account, and nobody can reuse another account', async () => {
    await expect(personal.setup(caller(AMA), { account: THIEF_KEY.publicKey(), ...KEYS[AMA]! })).rejects.toThrow('Your private balance is set up on another device');
    await expect(personal.setup(caller(ESI), { account: AMA_KEY.publicKey(), spendingKey: point(), viewingKey: point() })).rejects.toThrow('Something went wrong (error code 4203)');
    await expect(personal.setup(caller(ESI), { account: ESI_KEY.publicKey(), ...KEYS[AMA]! })).rejects.toThrow('Something went wrong (error code 4203)');
    await expect(personal.setup(caller(ESI), { account: 'not-an-account', spendingKey: point(), viewingKey: point() })).rejects.toThrow('error code 4201');
    expect((await dbs.confidential.query('select count(*)::int as n from auditor_key_pool where uid is not null')).rows[0].n).toBe(1);
  });

  test('a registration is checked before anything touches the chain', async () => {
    const bad = [
      await register(AMA_KEY, 1000, { spendingKey: point(), viewingKey: KEYS[AMA]!.viewingKey }),
      await register(AMA_KEY, 1001, KEYS[AMA]!),
      await register(AMA_KEY, 1000, KEYS[AMA]!, { signer: THIEF_KEY }),
      await register(AMA_KEY, 1000, KEYS[AMA]!, { expiry: 4_999 }),
      await register(AMA_KEY, 1000, KEYS[AMA]!, { expiry: 9_000 }),
      await register(AMA_KEY, 1000, KEYS[AMA]!, { unsigned: true }),
      await register(AMA_KEY, 1000, KEYS[AMA]!, { sub: true }),
    ];
    for (const request of bad) await expect(personal.register(caller(AMA), request)).rejects.toThrow('error code 4205');
    const forged = await register(AMA_KEY, 1000, KEYS[AMA]!);
    const thief = await register(THIEF_KEY, 1000, KEYS[AMA]!);
    await expect(personal.register(caller(AMA), { ...forged, auth: thief.auth })).rejects.toThrow('error code 4205');
    expect(chain.calls).toEqual([]);
    await expect(personal.register(caller(AMA), forged)).resolves.toMatchObject({ state: 'provisioning' });
  });

  test('provisioning creates the account, binds its auditor key, allows registration, then relays the signed register', async () => {
    expect(await personal.provision()).toBe(1);
    expect(chain.calls).toEqual([`create:${AMA_KEY.publicKey()}`, 'bind:1000', 'allow:1000:1']);
    const row = (await dbs.confidential.query('select state, register_operation from personal_accounts where uid = $1', [AMA])).rows[0];
    expect(row.state).toBe('registering');
    const job = await relayer.job(row.register_operation);
    expect(job).toMatchObject({ state: 'queued', request: { fn: 'register' }, caller: { kind: 'user', id: AMA, account: AMA_KEY.publicKey() } });
    clock += 10;
    await personal.provision();
    expect((await personal.view(caller(AMA)))?.state).toBe('registering');
    await confirm(row.register_operation);
    clock += 10;
    await personal.provision();
    expect((await personal.view(caller(AMA)))?.state).toBe('active');
    chain.registered.set(AMA_KEY.publicKey(), { ...KEYS[AMA]!, spendable: point(), receiving: point(), auditorId: 1000 });
    chain.calls = [];
    clock += 10;
    expect(await personal.provision()).toBe(0);
    expect(chain.calls).toEqual([]);
  });

  test('chain preparation starts at setup, overlaps the device proof, and the registration is relayed without repeating it', async () => {
    chain.calls = [];
    const setup = await personal.setup(caller(ABENA), { account: ABENA_KEY.publicKey(), ...KEYS[ABENA]! });
    clock += 1;
    expect(await personal.provision()).toBe(1);
    expect(chain.calls).toEqual([`create:${ABENA_KEY.publicKey()}`, `bind:${setup.auditorId}`, `allow:${setup.auditorId}:1`]);
    expect((await personal.view(caller(ABENA)))?.state).toBe('awaiting_registration');
    clock += 1;
    expect(await personal.provision()).toBe(0);
    const before = await jobs();
    await personal.register(caller(ABENA), await register(ABENA_KEY, setup.auditorId, KEYS[ABENA]!));
    chain.calls = [];
    expect(await personal.provision()).toBe(1);
    expect(chain.calls).toEqual([]);
    expect(await jobs()).toBe(before + 1);
    const row = (await dbs.confidential.query('select state, prepared_at, registered_at, active_at from personal_accounts where uid = $1', [ABENA])).rows[0];
    expect(row.state).toBe('registering');
    expect(row.prepared_at).not.toBeNull();
    expect(row.registered_at).not.toBeNull();
    expect(row.active_at).toBeNull();
  });

  test('a provisioning step that keeps failing backs off and stops at the attempt limit', async () => {
    const strict = new PersonalAccounts(dbs.confidential, new PgLiveDirectory(dbs.bridge), chain, relayer, { ...PERSONAL_DEFAULTS, maxAttempts: 2, token: TOKEN, passphrase: Networks.TESTNET, groupId: 1, now });
    const setup = await strict.setup(caller(YAW), { account: YAW_KEY.publicKey(), ...KEYS[YAW]! });
    await strict.register(caller(YAW), await register(YAW_KEY, setup.auditorId, KEYS[YAW]!));
    chain.failing = true;
    await strict.provision();
    expect((await strict.provision())).toBe(0);
    clock += 3_600;
    await strict.provision();
    chain.failing = false;
    const row = (await dbs.confidential.query('select state, attempts, failure from personal_accounts where uid = $1', [YAW])).rows[0];
    expect(row).toMatchObject({ state: 'failed', attempts: 2, failure: 'provisioning' });
    expect(await jobs()).toBe(2);
  });
});

describe('private payments', () => {
  beforeAll(async () => {
    chain.calls = [];
    await activate(KOFI, KOFI_KEY);
  });

  test('a recipient is found by tag only when they can receive privately', async () => {
    await expect(personal.recipient(caller(AMA), '@nobody_here')).rejects.toThrow('No Obiba account has that tag');
    await expect(personal.recipient(caller(AMA), 'bad tag!')).rejects.toThrow('No Obiba account has that tag');
    await expect(personal.recipient(caller(AMA), '@QAMA')).rejects.toThrow('You cannot pay yourself');
    await expect(personal.recipient(caller(AMA), 'qesi')).resolves.toEqual({ handle: 'qesi', displayName: 'Esi Badu', ready: false, account: null, viewingKey: null, auditorKey: null });
    const kofi = await personal.recipient(caller(AMA), '@qkofi');
    expect(kofi).toMatchObject({ handle: 'qkofi', ready: true, account: KOFI_KEY.publicKey(), viewingKey: KEYS[KOFI]!.viewingKey });
    expect(kofi.auditorKey).toMatch(/^[0-9a-f]{128}$/);
  });

  test('tampered or misdirected payments are refused before relaying', async () => {
    const before = await jobs();
    const kofi = KOFI_KEY.publicKey();
    const cases: Array<[string, InvocationRequest]> = [
      ['to someone other than the tag', await transfer(AMA_KEY, ESI_KEY.publicKey())],
      ['from another account', await transfer(KOFI_KEY, AMA_KEY.publicKey())],
      ['short proof', await transfer(AMA_KEY, kofi, { data: transferData({ proof: PROOF_BYTES - 1 }) })],
      ['extra payload field', await transfer(AMA_KEY, kofi, { data: transferData({ extra: true }) })],
      ['short commitment', await transfer(AMA_KEY, kofi, { data: transferData({ short: 'c_transfer' }) })],
      ['signed by another key', await transfer(AMA_KEY, kofi, { signer: THIEF_KEY })],
      ['unsigned', await transfer(AMA_KEY, kofi, { unsigned: true })],
      ['expired', await transfer(AMA_KEY, kofi, { expiry: 5_000 })],
      ['authorization for other calls too', await transfer(AMA_KEY, kofi, { sub: true })],
      ['authorization for another recipient', await transfer(AMA_KEY, kofi, { args: [addr(AMA_KEY.publicKey()), addr(ESI_KEY.publicKey()), transferData()] })],
      ['authorization for another contract', await transfer(AMA_KEY, kofi, { contract: OTHER_TOKEN })],
      ['another function', await invocation(AMA_KEY, TOKEN, 'withdraw', [addr(AMA_KEY.publicKey()), addr(kofi), transferData()])],
      ['another contract', await invocation(AMA_KEY, OTHER_TOKEN, 'confidential_transfer', [addr(AMA_KEY.publicKey()), addr(kofi), transferData()])],
    ];
    for (const [name, request] of cases) {
      await expect(personal.send(caller(AMA), `client-${name.replace(/\W/g, '-')}`.slice(0, 60).padEnd(16, 'x'), 'qkofi', request)).rejects.toThrow('error code 4205');
    }
    await expect(personal.send(caller(AMA), 'client-not-ready-0001', 'qesi', await transfer(AMA_KEY, ESI_KEY.publicKey()))).rejects.toThrow('This person cannot receive private payments yet');
    await expect(personal.send(caller(ESI), 'client-no-account-001', 'qkofi', await transfer(ESI_KEY, kofi))).rejects.toThrow('Your private balance is not ready yet');
    await expect(personal.send(caller(AMA), 'short', 'qkofi', await transfer(AMA_KEY, kofi))).rejects.toThrow('error code 4204');
    expect(await jobs()).toBe(before);
  });

  test('a valid payment is relayed once per client id and stores no amount', async () => {
    const request = await transfer(AMA_KEY, KOFI_KEY.publicKey());
    const sent = await personal.send(caller(AMA), 'client-pay-kofi-0001', '@qkofi', request);
    expect(sent).toMatchObject({ kind: 'transfer', state: 'queued', txHash: null });
    const job = await relayer.job(sent.operationId);
    expect(job).toMatchObject({ request, caller: { kind: 'user', id: AMA, account: AMA_KEY.publicKey() } });
    await expect(personal.send(caller(AMA), 'client-pay-kofi-0001', 'qkofi', request)).resolves.toMatchObject({ operationId: sent.operationId });
    const retry = await transfer(AMA_KEY, KOFI_KEY.publicKey());
    await expect(personal.send(caller(AMA), 'client-pay-kofi-0001', 'qkofi', retry)).rejects.toThrow('operation id already used for a different request');
    const row = (await dbs.confidential.query('select * from personal_payments where operation_id = $1', [sent.operationId])).rows[0];
    expect(Object.keys(row).sort()).toEqual(['client_id', 'created_at', 'kind', 'operation_id', 'recipient_uid', 'request_closed_at', 'request_id', 'sender_uid']);
    expect(row).toMatchObject({ sender_uid: AMA, recipient_uid: KOFI, request_id: null });
  });

  test('payment status is visible only to the sender and follows the relay job', async () => {
    const { rows } = await dbs.confidential.query("select operation_id from personal_payments where client_id = 'client-pay-kofi-0001'");
    const op = rows[0].operation_id;
    await expect(personal.payment(caller(KOFI), op)).resolves.toBeNull();
    await expect(personal.payment(caller(AMA), 'pt-unknown')).resolves.toBeNull();
    await confirm(op);
    await expect(personal.payment(caller(AMA), op)).resolves.toEqual({ operationId: op, kind: 'transfer', state: 'confirmed', txHash: 'e'.repeat(64), requestId: null });
  });

  test('a merge must be for the caller and signed by them', async () => {
    const own = await invocation(AMA_KEY, TOKEN, 'merge', [addr(AMA_KEY.publicKey())]);
    const other = await invocation(KOFI_KEY, TOKEN, 'merge', [addr(KOFI_KEY.publicKey())]);
    await expect(personal.merge(caller(AMA), 'client-merge-other-01', other)).rejects.toThrow('error code 4205');
    await expect(personal.merge(caller(AMA), 'client-merge-thief-01', await invocation(AMA_KEY, TOKEN, 'merge', [addr(AMA_KEY.publicKey())], { signer: THIEF_KEY }))).rejects.toThrow('error code 4205');
    const first = await personal.merge(caller(AMA), 'client-merge-ama-0001', own);
    expect(first).toMatchObject({ kind: 'merge', state: 'queued' });
    const before = await jobs();
    const again = await personal.merge(caller(AMA), 'client-merge-ama-0002', await invocation(AMA_KEY, TOKEN, 'merge', [addr(AMA_KEY.publicKey())]));
    expect(again.operationId).toBe(first.operationId);
    expect(await jobs()).toBe(before);
  });

  test('a merge with nothing incoming is refused instead of spending a transaction', async () => {
    const kofi = chain.registered.get(KOFI_KEY.publicKey())!;
    chain.registered.set(KOFI_KEY.publicKey(), { ...kofi, receiving: '0'.repeat(128) });
    await expect(personal.merge(caller(KOFI), 'client-merge-kofi-001', await invocation(KOFI_KEY, TOKEN, 'merge', [addr(KOFI_KEY.publicKey())]))).rejects.toThrow('Nothing to move');
    chain.registered.set(KOFI_KEY.publicKey(), kofi);
  });

  test('the wallet returns only events that name the caller, with the counterparty tag', async () => {
    const event = (id: string, topics: string[]) => dbs.confidential.query(
      "insert into chain_events (id, stream, ledger, contract, topics, value, tx_hash, closed_at, source) values ($1, 's', $2, $3, $4, 'AAAAAQ==', $5, $6, 'primary')",
      [id, Number(id.slice(-2)), TOKEN, JSON.stringify(topics), 'f'.repeat(64), clock],
    );
    const t = (s: string) => xdr.ScVal.scvSymbol(s).toXDR('base64');
    const a = (k: Keypair) => addr(k.publicKey()).toXDR('base64');
    await event('ev-10', [t('transfer'), a(AMA_KEY), a(KOFI_KEY)]);
    await event('ev-11', [t('transfer'), a(KOFI_KEY), a(ESI_KEY)]);
    await event('ev-12', [t('deposit'), a(THIEF_KEY), a(AMA_KEY)]);
    await dbs.confidential.query(
      "insert into chain_events (id, stream, ledger, contract, topics, value, tx_hash, closed_at, source) values ('ev-13', 's', 13, $1, $2, 'AAAAAQ==', $3, $4, 'primary')",
      [OTHER_TOKEN, JSON.stringify([t('transfer'), a(AMA_KEY), a(KOFI_KEY)]), 'f'.repeat(64), clock],
    );
    const wallet = await personal.wallet(caller(AMA));
    expect(wallet).toMatchObject({ state: 'active', account: AMA_KEY.publicKey(), viewingKey: KEYS[AMA]!.viewingKey, latestLedger: 5_000 });
    expect(wallet!.events.map((e) => [e.id, e.counterparty])).toEqual([['ev-10', 'qkofi'], ['ev-12', null]]);
    await expect(personal.wallet(caller(ESI))).resolves.toBeNull();
    expect(wallet!.hasMore).toBe(false);
    const later = await personal.wallet(caller(AMA), '10:ev-10');
    expect(later!.events.map((e) => e.id)).toEqual(['ev-12']);
    await expect(personal.wallet(caller(AMA), "10:ev-10' or 1=1")).rejects.toThrow('error code 4206');
    const paged = new PersonalAccounts(dbs.confidential, new PgLiveDirectory(dbs.bridge), chain, relayer, { ...PERSONAL_DEFAULTS, eventLimit: 1, token: TOKEN, passphrase: Networks.TESTNET, groupId: 1, now });
    const first = await paged.wallet(caller(AMA));
    expect([first!.events.map((e) => e.id), first!.hasMore]).toEqual([['ev-10'], true]);
    const second = await paged.wallet(caller(AMA), `${first!.events[0]!.ledger}:${first!.events[0]!.id}`);
    expect([second!.events.map((e) => e.id), second!.hasMore]).toEqual([['ev-12'], false]);
  });

  test('a payroll batch reaches each payee named inside it, and only them', async () => {
    const treasury = Keypair.random().publicKey();
    const value = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('to'), val: xdr.ScVal.scvVec([addr(AMA_KEY.publicKey()), ...Array.from({ length: 7 }, () => addr(treasury))]) }),
    ]).toXDR('base64');
    const insert = (id: string, ledger: number, v: string) => dbs.confidential.query(
      "insert into chain_events (id, stream, ledger, contract, topics, value, tx_hash, closed_at, source) values ($1, 's', $2, $3, $4, $5, $6, $7, 'primary')",
      [id, ledger, TOKEN, JSON.stringify([BATCH_TOPIC, addr(treasury).toXDR('base64')]), v, 'e'.repeat(64), clock],
    );
    await insert('ev-20', 20, value);
    await insert('ev-21', 21, 'not-xdr');
    const parties = new BatchParties(dbs.confidential);
    expect(await parties.catchUp()).toBe(2);
    expect(await parties.catchUp()).toBe(0);
    const { rows } = await dbs.confidential.query('select account, event_id from chain_event_parties order by account');
    expect(rows).toEqual([{ account: AMA_KEY.publicKey(), event_id: 'ev-20' }, { account: treasury, event_id: 'ev-20' }].sort((x, y) => (x.account < y.account ? -1 : 1)));
    const ama = await personal.wallet(caller(AMA), '13:ev-13');
    expect(ama!.events.map((e) => [e.id, e.counterparty])).toEqual([['ev-20', null]]);
    const kofi = await personal.wallet(caller(KOFI), '13:ev-13');
    expect(kofi!.events.map((e) => e.id)).toEqual([]);
  });

  test('money from the deposit desk reads as a deposit, while other custody accounts stay unnamed', async () => {
    await dbs.confidential.query(TESTNET_CUSTODY_SCHEMA);
    const desk = Keypair.random();
    const retired = Keypair.random();
    const treasury = Keypair.random();
    const key = (subject: string, k: Keypair, revoked: boolean) => dbs.confidential.query(
      `insert into testnet_custody_keys (key_ref, purpose, subject, network, account, spending_key, viewing_key, sealed, state, created_at, revoked_at)
       values ($1, 'business_prover', $2, $3, $4, $5, $6, 'x', 'x', now(), ${revoked ? 'now()' : 'null'})`,
      [`tk-${subject}`, subject, TESTNET_PASSPHRASE, k.publicKey(), point(), point()],
    );
    await key(SHIELD_SUBJECT, desk, false);
    await key('shield:retired-old', retired, true);
    await key('biz-1', treasury, false);
    const t = (s: string) => xdr.ScVal.scvSymbol(s).toXDR('base64');
    const a = (k: Keypair) => addr(k.publicKey()).toXDR('base64');
    const event = (id: string, from: Keypair) => dbs.confidential.query(
      "insert into chain_events (id, stream, ledger, contract, topics, value, tx_hash, closed_at, source) values ($1, 's', $2, $3, $4, 'AAAAAQ==', $5, $6, 'primary')",
      [id, Number(id.slice(-2)), TOKEN, JSON.stringify([t('transfer'), a(from), a(AMA_KEY)]), 'f'.repeat(64), clock],
    );
    await event('dv-91', desk);
    await event('dv-92', retired);
    await event('dv-93', treasury);
    const wallet = await personal.wallet(caller(AMA));
    const mine = wallet!.events.filter((e) => e.id.startsWith('dv-')).map((e) => [e.id, e.counterparty]);
    expect(mine).toEqual([['dv-91', DEPOSIT_COUNTERPARTY], ['dv-92', null], ['dv-93', null]]);
  });
});

describe('private payments for money requests', () => {
  const REQ = (n: number) => n.toString(16).padStart(32, '0');
  const UNITS = 25_000_000n;
  const ask = async (requestId: string, from: string, to: string, units = UNITS) => {
    await dbs.liveAdmin.query(
      "insert into ops.money_requests(request_id, requester_uid, requester_account, payer_uid, amount, note) values ($1, $2, (select account_id from chain.accounts where uid = $2), $3, $4, 'rent')",
      [requestId, from, to, units.toString()],
    );
  };
  const request = async (requestId: string) => (await dbs.liveAdmin.query('select * from ops.money_requests where request_id = $1', [requestId])).rows[0];
  const claims = async (requestId: string) => (await dbs.liveAdmin.query('select status from ops.money_request_private_payments where request_id = $1 order by created_at', [requestId])).rows.map((r) => r.status);
  const setJob = (op: string, state: string) => dbs.confidential.query("update relay_jobs set state = $2, tx_hash = $3 where operation_id = $1", [op, state, 'e'.repeat(64)]);
  const ctx = (requestId: string, from = AMA_KEY, to = KOFI_KEY) => ({ passphrase: Networks.TESTNET, token: TOKEN, from: from.publicKey(), to: to.publicKey(), requestId });
  const paying = async (requestId: string, v = UNITS * 10n, o: { from?: Keypair; to?: Keypair; proveFor?: string; proveAmount?: bigint } = {}) => {
    const from = o.from ?? AMA_KEY;
    const to = o.to ?? KOFI_KEY;
    const blind = randomScalar();
    const commitment = commitmentHex(v, blind);
    const invocation = await transfer(from, to.publicKey(), { data: transferData({ commitment }) });
    const proof = proveRequestAmount(ctx(o.proveFor ?? requestId, from, to), commitment, o.proveAmount ?? v, blind);
    return { invocation, proof, commitment, blind };
  };

  beforeAll(async () => {
    for (const [uid, account] of [[AMA, 'u-qama000001.obibajk.near'], [KOFI, 'u-qkofi00001.obibajk.near'], [ESI, 'u-qesi000001.obibajk.near']]) {
      await dbs.liveAdmin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active') on conflict do nothing", [account, uid]);
    }
    if ((await personal.view(caller(AMA)))?.state !== 'active') await activate(AMA, AMA_KEY);
    if ((await personal.view(caller(KOFI)))?.state !== 'active') await activate(KOFI, KOFI_KEY);
  });

  test('the verifier accepts the vector produced by the device implementation', () => {
    const v = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'request_proof_vector.json'), 'utf8'));
    expect(verifyRequestAmount(v.ctx, v.cTransfer, BigInt(v.amount), v.proof)).toBe(true);
    expect(verifyRequestAmount({ ...v.ctx, requestId: 'b'.repeat(32) }, v.cTransfer, BigInt(v.amount), v.proof)).toBe(false);
    expect(verifyRequestAmount(v.ctx, v.cTransfer, BigInt(v.amount) + 1n, v.proof)).toBe(false);
  });

  test('a proven payment claims the request, blocks a second payment of either kind, and stores neither amount nor proof', async () => {
    await ask(REQ(1), KOFI, AMA);
    const p = await paying(REQ(1));
    const sent = await personal.send(caller(AMA), 'client-req-0001-pay', '@qkofi', p.invocation, REQ(1), p.proof);
    expect(sent).toMatchObject({ kind: 'transfer', state: 'queued', requestId: REQ(1) });
    expect(await claims(REQ(1))).toEqual(['PENDING']);
    await expect(personal.send(caller(AMA), 'client-req-0001-pay', '@qkofi', p.invocation, REQ(1), p.proof)).resolves.toMatchObject({ operationId: sent.operationId });
    const again = await paying(REQ(1));
    await expect(personal.send(caller(AMA), 'client-req-0001-two', '@qkofi', again.invocation, REQ(1), again.proof)).rejects.toThrow('This request can no longer be paid');
    const busy = await dbs.liveAdmin.query('select ops.money_request_in_flight($1) as busy', [REQ(1)]);
    expect(busy.rows[0].busy).toBe(true);
    const row = (await dbs.confidential.query('select * from personal_payments where operation_id = $1', [sent.operationId])).rows[0];
    const stored = JSON.stringify(row) + JSON.stringify((await dbs.liveAdmin.query('select * from ops.money_request_private_payments')).rows);
    expect(stored).not.toContain(p.proof);
    expect(stored).not.toContain(p.proof.slice(128));
    expect(Object.values(row).map(String)).not.toContain('250000000');
  });

  test('a proof for another amount, request, sender or recipient is refused and claims nothing', async () => {
    await ask(REQ(2), KOFI, AMA);
    const cases = [
      await paying(REQ(2), 249_999_990n),
      await paying(REQ(2), UNITS * 10n, { proveFor: REQ(99) }),
      await paying(REQ(2), 249_999_990n, { proveAmount: UNITS * 10n }),
    ];
    for (const [i, c] of cases.entries()) {
      await expect(personal.send(caller(AMA), `client-req-0002-bad${i}`, '@qkofi', c.invocation, REQ(2), c.proof)).rejects.toThrow('error code 4209');
    }
    const good = await paying(REQ(2));
    await expect(personal.send(caller(AMA), 'client-req-0002-none', '@qkofi', good.invocation, REQ(2), null)).rejects.toThrow('error code 4209');
    await expect(personal.send(caller(AMA), 'client-req-0002-junk', '@qkofi', good.invocation, REQ(2), 'zz')).rejects.toThrow('error code 4209');
    const wrongTo = await paying(REQ(2), UNITS * 10n, { to: ESI_KEY });
    await expect(personal.send(caller(AMA), 'client-req-0002-ctx', '@qkofi', good.invocation, REQ(2), wrongTo.proof)).rejects.toThrow('error code 4209');
    expect(await claims(REQ(2))).toEqual([]);
    expect((await request(REQ(2))).status).toBe('PENDING');
  });

  test('a request can only be paid privately by its payer, to its requester, and one transfer cannot pay two requests', async () => {
    await ask(REQ(3), ESI, AMA);
    const toKofi = await paying(REQ(3));
    await expect(personal.send(caller(AMA), 'client-req-0003-kofi', '@qkofi', toKofi.invocation, REQ(3), toKofi.proof)).rejects.toThrow('error code 4207');
    await ask(REQ(4), KOFI, AMA);
    const asKofi = await paying(REQ(4), UNITS * 10n, { from: KOFI_KEY, to: AMA_KEY });
    await expect(personal.send(caller(KOFI), 'client-req-0004-self', '@qama', asKofi.invocation, REQ(4), asKofi.proof)).rejects.toThrow('This request can no longer be paid');
    await expect(personal.send(caller(AMA), 'client-req-0004-badid', '@qkofi', toKofi.invocation, "x' or 1=1", toKofi.proof)).rejects.toThrow('error code 4207');
    const first = await paying(REQ(1));
    await expect(personal.send(caller(AMA), 'client-pay-kofi-0001', '@qkofi', first.invocation, REQ(4), first.proof)).rejects.toThrow('error code 4207');
    expect(await claims(REQ(3))).toEqual([]);
    expect(await claims(REQ(4))).toEqual([]);
  });

  test('a confirmed payment settles the request automatically, once, with the usual notification and email', async () => {
    const op = (await dbs.confidential.query("select operation_id from personal_payments where client_id = 'client-req-0001-pay'")).rows[0].operation_id;
    await expect(personal.settleRequests()).resolves.toBe(0);
    await setJob(op, 'confirmed');
    await expect(personal.settleRequests()).resolves.toBe(1);
    await expect(personal.settleRequests()).resolves.toBe(0);
    expect(await request(REQ(1))).toMatchObject({ status: 'PAID', paid_op_id: op });
    expect(await claims(REQ(1))).toEqual(['SETTLED']);
    const mail = await dbs.liveAdmin.query("select payload from infra.outbox where topic = 'notify.email' and payload->>'dedupe' = $1", [`money-request:${REQ(1)}:paid`]);
    expect(mail.rows).toHaveLength(1);
    expect(mail.rows[0].payload).toMatchObject({ uid: KOFI, kind: 'MONEY_REQUEST_PAID', data: { requestId: REQ(1), handle: 'qama', units: '25000000', decimals: 6, currency: 'USDC' } });
    const note = await dbs.liveAdmin.query("select 1 from ops.notifications where uid = $1 and kind = 'MONEY_REQUEST_PAID' and ref = $2", [KOFI, REQ(1)]);
    expect(note.rows).toHaveLength(1);
    const audit = await dbs.liveAdmin.query('select actor, action from audit.log where target = $1 order by id', [REQ(1)]);
    expect(audit.rows).toEqual([{ actor: AMA, action: 'request.private_payment_started' }, { actor: 'system', action: 'request.private_payment_settled' }]);
  });

  test('a failed payment releases the request so it can be paid again, and a stale retry sends nothing', async () => {
    await ask(REQ(5), KOFI, AMA);
    const one = await paying(REQ(5));
    const first = await personal.send(caller(AMA), 'client-req-0005-one', '@qkofi', one.invocation, REQ(5), one.proof);
    await setJob(first.operationId, 'failed');
    await expect(personal.settleRequests()).resolves.toBe(1);
    expect(await claims(REQ(5))).toEqual(['FAILED']);
    expect((await request(REQ(5))).status).toBe('PENDING');
    await dbs.confidential.query('delete from relay_jobs where operation_id = $1', [first.operationId]);
    const jobsBefore = await jobs();
    await expect(personal.send(caller(AMA), 'client-req-0005-one', '@qkofi', one.invocation, REQ(5), one.proof)).rejects.toThrow('Nothing was sent. Try again');
    expect(await jobs()).toBe(jobsBefore);
    expect(await claims(REQ(5))).toEqual(['FAILED']);
    const two = await paying(REQ(5));
    await personal.send(caller(AMA), 'client-req-0005-two', '@qkofi', two.invocation, REQ(5), two.proof);
    expect(await claims(REQ(5))).toEqual(['FAILED', 'PENDING']);
  });

  test('a request being paid privately cannot be cancelled, declined or expired underneath the payment', async () => {
    await ask(REQ(6), KOFI, AMA);
    const p = await paying(REQ(6));
    await personal.send(caller(AMA), 'client-req-0006-pay', '@qkofi', p.invocation, REQ(6), p.proof);
    const asUser = async (uid: string, sql: string, params: unknown[]) => {
      const c = await dbs.liveAdmin.connect();
      try {
        await c.query('begin');
        await c.query("select set_config('obiba.uid', $1, true)", [uid]);
        const r = await c.query(sql, params);
        await c.query('commit');
        return r.rows;
      } finally {
        c.release();
      }
    };
    expect(await asUser(KOFI, "select * from ops.close_money_request($1, 'CANCEL')", [REQ(6)])).toEqual([]);
    expect(await asUser(AMA, "select * from ops.close_money_request($1, 'DECLINE')", [REQ(6)])).toEqual([]);
    await dbs.liveAdmin.query("update ops.money_requests set created_at = now() - interval '400 days', opened_at = null where request_id = $1", [REQ(6)]);
    await dbs.liveAdmin.query('select ops.expire_money_requests()');
    expect((await request(REQ(6))).status).toBe('PENDING');
    expect(await asUser(AMA, 'select * from ops.payable_money_request($1)', [REQ(6)])).toEqual([]);
  });
});

describe('testnet test money', () => {
  test('an active private balance can ask once a day, and the faucet sends it from its own key', async () => {
    await expect(personal.requestTestMoney(caller('uid-nobody-001'))).rejects.toThrow('not ready');
    expect(await personal.requestTestMoney(caller(AMA))).toEqual({ state: 'queued', units: '250000000', txHash: null });
    expect((await personal.requestTestMoney(caller(AMA))).state).toBe('queued');
    expect((await dbs.confidential.query('select count(*)::int as n from test_money_requests where uid = $1', [AMA])).rows[0].n).toBe(1);
    const key = Keypair.random();
    const sent: Array<[string, string, bigint]> = [];
    const faucet = new TestFaucet(dbs.confidential, { async prepareDeposit(source, account, units) { sent.push([source.publicKey(), account, units]); return { envelope: 'signed-faucet', hash: 'tx-faucet' }; }, async settleDeposit() { return 'sent'; } }, key, Networks.TESTNET, now);
    expect(await faucet.drain()).toBe(1);
    expect(sent).toEqual([[key.publicKey(), AMA_KEY.publicKey(), 250_000_000n]]);
    expect(await personal.requestTestMoney(caller(AMA))).toEqual({ state: 'sent', units: '250000000', txHash: 'tx-faucet' });
    expect(await faucet.drain()).toBe(0);
    clock += 86_400;
    const failing = new TestFaucet(dbs.confidential, { async prepareDeposit() { throw new Error('rpc down'); }, async settleDeposit() { return 'sending'; } }, key, Networks.TESTNET, now);
    await personal.requestTestMoney(caller(AMA));
    expect(await failing.drain()).toBe(1);
    expect((await dbs.confidential.query("select state from test_money_requests where uid = $1 order by day desc limit 1", [AMA])).rows[0].state).toBe('failed');
    expect((await personal.requestTestMoney(caller(AMA))).state).toBe('queued');
    expect(await faucet.drain()).toBe(1);
    expect(sent).toHaveLength(2);
  });

  test('a lost submission response survives restart and concurrent drains reuse one envelope', async () => {
    clock += 86_400;
    await personal.requestTestMoney(caller(AMA));
    const prepareDeposit = jest.fn(async () => ({ envelope: 'durable-envelope', hash: 'durable-hash' }));
    const settleDeposit = jest.fn<Promise<'sent' | 'sending'>, [string]>()
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValue('sent');
    const adapter = { prepareDeposit, settleDeposit };
    const key = Keypair.random();
    await new TestFaucet(dbs.confidential, adapter, key, Networks.TESTNET, now).drain();
    const saved = (await dbs.confidential.query("SELECT state, envelope, tx_hash FROM test_money_requests WHERE uid = $1 ORDER BY day DESC LIMIT 1", [AMA])).rows[0];
    expect(saved).toEqual({ state: 'sending', envelope: 'durable-envelope', tx_hash: 'durable-hash' });
    expect((await personal.requestTestMoney(caller(AMA))).state).toBe('sending');
    await Promise.all([1, 2].map(() => new TestFaucet(dbs.confidential, adapter, key, Networks.TESTNET, now).drain()));
    expect(prepareDeposit).toHaveBeenCalledTimes(1);
    expect(settleDeposit.mock.calls).toEqual([['durable-envelope'], ['durable-envelope']]);
    expect((await personal.requestTestMoney(caller(AMA))).state).toBe('sent');
  });

  test('test money exists only on Stellar testnet', async () => {
    expect(() => new TestFaucet(dbs.confidential, { async prepareDeposit() { return { envelope: 'x', hash: 'x' }; }, async settleDeposit() { return 'sent'; } }, Keypair.random(), Networks.PUBLIC, now)).toThrow('only available on Stellar testnet');
    const mainnet = new PersonalAccounts(dbs.confidential, new PgLiveDirectory(dbs.bridge), chain, relayer, { ...PERSONAL_DEFAULTS, token: TOKEN, passphrase: Networks.PUBLIC, groupId: 1, now });
    await expect(mainnet.requestTestMoney(caller(AMA))).rejects.toThrow('only available on testnet');
  });
});
