import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import type { StartedTestContainer } from 'testcontainers';
import { PRIVATE_USDC_ASSET_ID } from '@obiba/intents';
import type { Harness } from '../../../packages/db/test/harness';
import { BUSINESS_SCHEMA } from '../../../packages/confidential/src/business/schema';
import { PERSONAL_SCHEMA } from '../../../packages/confidential/src/personal/schema';
import { SCHEMA } from '../../../packages/confidential/src/schema';
import { REDIS } from '../src/infra/tokens';
import { KeyPair, seedUser, startApp, startInfra, token, type TestEnv } from './setup';
import { SoftAuthenticator } from './webauthn-authenticator';

jest.setTimeout(180_000);

const ORIGIN = 'https://app.obiba.test';
const RP = 'app.obiba.test';
const [OWNER, AUDITOR, STRANGER, CLERK] = ['uid-rec-owner', 'uid-rec-auditor', 'uid-rec-stranger', 'uid-rec-clerk'] as const;
const BUSINESS = randomBytes(12).toString('hex');
const SIGNER = randomBytes(32).toString('hex');
const phones = new Map<string, SoftAuthenticator>();
const DAY = 86_400_000;
const start = Math.floor(Date.now() / DAY) * DAY;
const day = (n: number) => new Date(start + n * DAY).toISOString();

let db: Harness;
let redis: StartedTestContainer;
let env: TestEnv;
let books: Pool;
let internal: string;

const ask = async (uid: string, query: string, variables: Record<string, unknown> = {}, over = {}) => {
  const res = await request(env.app.getHttpServer()).post('/graphql').set('content-type', 'application/json').set('authorization', token(uid, over)).send({ query, variables });
  return { data: res.body.data ? Object.values(res.body.data)[0] as any : null, code: res.body.errors?.[0]?.extensions?.code as string | undefined, text: JSON.stringify(res.body) };
};
const BEGIN = 'mutation($i: RecordAccessInput!) { beginRecordAccessApproval(input: $i) { optionsJson } }';
const GRANT = 'mutation($i: RecordAccessInput!, $a: String!) { grantRecordAccess(input: $i, approvalJson: $a) { accessId url expiresAt } }';
const OPEN = 'query($k: String!, $f: String, $t: String) { sharedRecords(key: $k, from: $f, to: $t) { owner business recordsFrom recordsTo accounts { name confidential openingUnits closingUnits needsDevice rows { id kind units label at } } } }';
const LIST = 'query($b: ID) { recordAccess(businessId: $b) { accessId auditor state views lastViews } }';
const CANCEL = 'mutation($a: ID!) { cancelRecordAccess(accessId: $a) }';
const input = (over: Record<string, unknown> = {}) => ({ businessId: null, auditor: '@auditor_rec', from: day(-30), to: day(-10), validDays: 30, ...over });
const calm = () => env.app.get<{ flushall(): Promise<unknown> }>(REDIS, { strict: false }).flushall();
const events = async (id: string) => (await db.admin.query('select kind, uid, reason from ops.record_access_events where access_id = $1 order by id', [id])).rows;

async function grant(i: Record<string, unknown>, uid: string = OWNER) {
  await calm();
  const begun = await ask(uid, BEGIN, { i });
  if (begun.code) return { code: begun.code, key: '', accessId: '' };
  const done = await ask(uid, GRANT, { i, a: phones.get(uid)!.assert(JSON.parse(begun.data.optionsJson)) });
  return { code: done.code, key: (done.data?.url as string | undefined)?.split('#')[1] ?? '', accessId: done.data?.accessId as string };
}
const open = (uid: string, key: string, f: string | null = null, t: string | null = null, over = {}) => ask(uid, OPEN, { k: key, f, t }, over);

async function addPasskey(uid: string) {
  const p = new SoftAuthenticator(ORIGIN, RP);
  phones.set(uid, p);
  const device = KeyPair.fromRandom('ed25519').getPublicKey().toString();
  await db.admin.query("insert into identity.devices(uid, public_key, initial, status, kind) values ($1, $2, false, 'active', 'passkey')", [uid, device]);
  await db.admin.query(
    "insert into identity.passkeys(uid, credential_id, public_key, device_public_key, wrapped_key, wrap_iv, prf_salt, status, usable_at) values ($1, $2, $3, $4, $5, $6, $7, 'active', now() - interval '2 days')",
    [uid, p.id, (p as unknown as { cose: Buffer }).cose.toString('base64url'), device, randomBytes(48).toString('base64'), randomBytes(12).toString('base64'), randomBytes(32).toString('base64url')]);
}

beforeAll(async () => {
  ({ db, redis } = await startInfra());
  const at = `127.0.0.1:${db.container.getPort()}`;
  await db.admin.query("create role bridge_user login password 'bridge'");
  await db.admin.query('grant obiba_confidential_bridge to bridge_user');
  await db.admin.query('create database confidential');
  const url = `postgres://test:test@${at}/confidential`;
  books = new Pool({ connectionString: url });
  for (const sql of [SCHEMA, BUSINESS_SCHEMA, PERSONAL_SCHEMA]) await books.query(sql);
  env = await startApp(db, redis, {
    APP_ORIGIN: ORIGIN, PASSKEY_ACCOUNTS: 'on', NEAR_CONFIDENTIAL_EARN_ENABLED: 'true', BUSINESS_DATABASE_URL: url, BUSINESS_BRIDGE_DATABASE_URL: `postgres://bridge_user:bridge@${at}/obiba`,
    TREASURY_CONTRACT: 'treasury.obiba.test.near', TREASURY_TOKEN: 'usdc.test.near', TREASURY_SIGNER_URL: 'http://127.0.0.1:9', TREASURY_SIGNER_READ_TOKEN: 'r'.repeat(40),
  });
  for (const [i, [uid, handle]] of ([[OWNER, 'owner_rec'], [AUDITOR, 'auditor_rec'], [STRANGER, 'stranger_rec'], [CLERK, 'clerk_rec']] as const).entries()) {
    await seedUser(db, uid, { account: `u-rec000000${i}.obibajk.near`, handle, merchant: uid === OWNER });
  }
  await db.admin.query("update identity.users set display_name = 'Ama Mensah' where uid = $1", [OWNER]);
  for (const uid of [OWNER, CLERK, AUDITOR]) await addPasskey(uid);
  await db.admin.query("insert into ops.businesses(business_id, owner_uid, owner_account, name, legal_name, category, city, support_email, prefix) values ($1, $2, 'u-rec0000000.obibajk.near', 'Kova', 'Kova Ltd', 'Services', 'Accra', 't@example.com', 'KA')", [BUSINESS, OWNER]);
  await db.admin.query("insert into ops.business_members(business_id, uid, role, added_by) values ($1, $2, 'admin', $2), ($1, $3, 'payroll_maker', $2) on conflict do nothing", [BUSINESS, OWNER, CLERK]);
  await db.admin.query("insert into ops.savings_earn_signers(uid, public_key, signer_id) values ($1, 'ed25519:11111111111111111111111111111112', $2)", [OWNER, SIGNER]);
  for (const [n, units] of [[-40, '7000000'], [-20, '3000000'], [-5, '9000000']] as const) {
    await db.admin.query(
      `insert into ops.savings_earn_operations(id, uid, request_key, verb, state, origin_key, origin_asset_id, destination_asset_id, amount_units, quoted_out_units, min_out_units, decimals, recipient_address, refund_address, signed_quote_json, requested_deadline, quote_deadline, settled_at)
       values ($1, $2, $3, 'ADD', 'CONFIRMED', 'USDT_BNB', 'x', $4, '1', $5, $5, 18, $6, '0x1', '{}', now(), now(), $7)`,
      [randomUUID(), OWNER, randomUUID(), PRIVATE_USDC_ASSET_ID, units, SIGNER, day(n)]);
  }
  const own = await ask(OWNER, 'query($b: ID!, $f: String!, $t: String!) { businessStatement(businessId: $b, from: $f, to: $t) { closingUnits } }', { b: BUSINESS, f: day(-30), t: day(0) });
  expect(own.code).toBeUndefined();
  internal = (await books.query('select id from businesses where canonical_id = $1', [BUSINESS])).rows[0].id;
  await books.query("insert into business_treasury_accounts(business_id, available_units, updated_at) values ($1, 6000000, now()) on conflict (business_id) do update set available_units = 6000000", [internal]);
  for (const [n, units] of [[-40, '1000000'], [-20, '2000000'], [-5, '3000000']] as const) {
    await books.query(
      `insert into business_treasury_transfers(id, business_id, client_id, kind, direction, asset, units, state, instruction_hash, source_label, destination_label, created_by, created_at, completed_at)
       values ($1, $2, $3, 'deposit_to_business', 'in', 'USDC', $4, 'completed', $5, 'Deposit', 'Kova Treasury', $6, $7, $7)`,
      [randomUUID(), internal, `seed-${n}-row`, units, '0'.repeat(64), OWNER, day(n)]);
  }
});
afterAll(async () => {
  await env?.close();
  await books?.end();
  await db?.stop();
  await redis?.stop();
});

test('the chosen auditor sees the chosen dates only, and every view is recorded', async () => {
  const g = await grant(input());
  expect(g.code).toBeUndefined();
  expect(g.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const seen = await open(AUDITOR, g.key);
  expect(seen.data).toMatchObject({ business: false, recordsFrom: day(-30), recordsTo: day(-10) });
  const hidden = seen.data.accounts.find((a: { confidential: boolean }) => a.confidential);
  expect(hidden.rows).toEqual([{ id: expect.stringMatching(/^\d+-0$/), kind: 'SAVINGS_ADD', units: '30000000', label: null, at: day(-20) }]);
  for (const secret of [g.key, SIGNER, OWNER, 'ccessToken', 'ublicKey']) expect(seen.text).not.toContain(secret);
  expect((await open(AUDITOR, g.key, day(-15), day(-12))).data.accounts.flatMap((a: { rows: unknown[] }) => a.rows)).toEqual([]);

  for (const [f, t] of [[day(-31), day(-10)], [day(-30), day(-9)], [day(-8), day(-2)]]) expect((await open(AUDITOR, g.key, f, t)).code).toBe('FORBIDDEN');
  expect((await open(AUDITOR, g.key, day(-20), null)).code).toBe('BAD_INPUT');
  expect((await open(STRANGER, g.key)).code).toBe('NOT_FOUND');
  expect((await open(OWNER, g.key)).code).toBe('NOT_FOUND');
  expect((await open(AUDITOR, randomBytes(32).toString('base64url'))).code).toBe('NOT_FOUND');
  expect(await events(g.accessId)).toEqual([
    { kind: 'GRANTED', uid: OWNER, reason: null }, { kind: 'VIEWED', uid: AUDITOR, reason: null }, { kind: 'VIEWED', uid: AUDITOR, reason: null },
    ...[0, 1, 2].map(() => ({ kind: 'REFUSED', uid: AUDITOR, reason: 'DATES' })), { kind: 'REFUSED', uid: STRANGER, reason: 'ACCOUNT' }, { kind: 'REFUSED', uid: OWNER, reason: 'ACCOUNT' },
  ]);
  expect((await ask(OWNER, LIST)).data).toEqual([{ accessId: g.accessId, auditor: '@auditor_rec', state: 'ACTIVE', views: 2, lastViews: [expect.any(String), expect.any(String)] }]);
  expect((await ask(AUDITOR, LIST)).data).toEqual([]);
  const saved = JSON.stringify((await db.admin.query('select * from ops.record_access')).rows);
  expect(saved).not.toContain(g.key);
  await expect(db.admin.query("update ops.record_access set records_to = now()")).rejects.toThrow('can only be cancelled');
  await expect(db.admin.query('delete from ops.record_access_events')).rejects.toThrow('permanent');
  expect(env.logs.join('')).not.toContain(g.key);
});

test('access ends when it expires, when it is cancelled, and while the account is held', async () => {
  const g = await grant(input());
  expect((await open(AUDITOR, g.key)).code).toBeUndefined();
  expect((await ask(AUDITOR, CANCEL, { a: g.accessId })).code).toBe('NOT_FOUND');
  expect((await ask(STRANGER, CANCEL, { a: g.accessId })).code).toBe('NOT_FOUND');
  expect((await ask(OWNER, CANCEL, { a: g.accessId })).data).toBe(true);
  expect((await open(AUDITOR, g.key)).code).toBe('EXPIRED');
  expect((await events(g.accessId)).at(-1)).toEqual({ kind: 'REFUSED', uid: AUDITOR, reason: 'CANCELLED' });

  const old = await grant(input());
  await db.admin.query('alter table ops.record_access disable trigger user');
  await db.admin.query("update ops.record_access set created_at = now() - interval '31 days', expires_at = now() - interval '1 second' where access_id = $1", [old.accessId]);
  await db.admin.query('alter table ops.record_access enable trigger user');
  expect((await open(AUDITOR, old.key)).code).toBe('EXPIRED');
  expect((await events(old.accessId)).at(-1)).toEqual({ kind: 'REFUSED', uid: AUDITOR, reason: 'EXPIRED' });

  const held = await grant(input());
  await db.admin.query("update identity.users set status = 'disabled' where uid = $1", [OWNER]);
  expect((await open(AUDITOR, held.key)).code).toBe('SERVICE_PAUSED');
  await db.admin.query("update identity.users set status = 'active' where uid = $1", [OWNER]);
  expect((await open(AUDITOR, held.key)).code).toBeUndefined();
});

test('an auditor chosen by email needs that confirmed email', async () => {
  const g = await grant(input({ auditor: ` ${STRANGER}@Example.com ` }));
  expect(g.code).toBeUndefined();
  expect((await open(STRANGER, g.key, null, null, { emailVerified: false })).code).toBeDefined();
  expect((await open(AUDITOR, g.key)).code).toBe('NOT_FOUND');
  expect((await open(STRANGER, g.key)).code).toBeUndefined();
});

test('the passkey approves these exact terms, once', async () => {
  await calm();
  const begun = JSON.parse((await ask(OWNER, BEGIN, { i: input() })).data.optionsJson);
  expect((await ask(OWNER, GRANT, { i: input({ from: day(-60) }), a: phones.get(OWNER)!.assert(begun) })).code).toBe('PASSKEY_REJECTED');
  const again = JSON.parse((await ask(OWNER, BEGIN, { i: input() })).data.optionsJson);
  const signed = phones.get(OWNER)!.assert(again);
  expect((await ask(OWNER, GRANT, { i: input(), a: signed })).code).toBeUndefined();
  expect((await ask(OWNER, GRANT, { i: input(), a: signed })).code).toBeDefined();
  expect((await ask(STRANGER, BEGIN, { i: input() })).code).toBe('PASSKEY_REJECTED');
  for (const bad of [{ auditor: '@owner_rec' }, { auditor: '@nobody_rec' }, { auditor: 'not an email' }, { auditor: `${OWNER}@example.com` }, { validDays: 365 }, { from: day(-800) }]) {
    expect((await grant(input(bad))).code).toBe('BAD_INPUT');
  }
});

test('a business shares only its own records, with the right permission, and never the personal ones', async () => {
  expect((await grant(input({ businessId: BUSINESS }), CLERK)).code).toBe('FORBIDDEN');
  const g = await grant(input({ businessId: BUSINESS }));
  expect(g.code).toBeUndefined();
  const seen = await open(AUDITOR, g.key);
  expect(seen.data).toMatchObject({ owner: 'Kova', business: true, accounts: [{ name: 'Kova', confidential: false, openingUnits: '1000000', closingUnits: '3000000', rows: [{ kind: 'deposit_to_business', units: '2000000' }] }] });
  expect(seen.data.accounts).toHaveLength(1);
  const personal = await grant(input());
  expect((await open(AUDITOR, personal.key)).text).not.toContain('Kova');
  const ids = async (b: string | null) => (await ask(OWNER, LIST, { b })).data.map((a: { accessId: string }) => a.accessId) as string[];
  expect(await ids(BUSINESS)).toEqual([g.accessId]);
  expect(await ids(null)).not.toContain(g.accessId);
  expect((await ask(CLERK, LIST, { b: BUSINESS })).data).toEqual([]);
  expect((await books.query("select action from business_audit where business_id = $1 and action = 'treasury.statement.shared'", [internal])).rowCount).toBe(1);
  const role = (to: string) => db.admin.query('update ops.business_members set role = $3 where business_id = $1 and uid = $2', [BUSINESS, CLERK, to]);
  await role('admin');
  const second = await grant(input({ businessId: BUSINESS }), CLERK);
  expect((await open(AUDITOR, second.key)).code).toBeUndefined();
  await role('payroll_maker');
  expect((await open(AUDITOR, second.key)).code).toBe('SERVICE_PAUSED');
  expect((await open(AUDITOR, g.key)).code).toBeUndefined();
  expect((await ask(OWNER, CANCEL, { a: second.accessId })).data).toBe(true);
});

test('an auditor cannot sign, send or change anything', async () => {
  const [personal, business] = [await grant(input()), await grant(input({ businessId: BUSINESS }))];
  await open(AUDITOR, personal.key);
  await open(AUDITOR, business.key);
  const count = async () => (await db.admin.query('select (select count(*) from ops.savings_earn_operations) as a, (select count(*) from ops.withdrawals) as b, (select count(*) from ops.prepared_ops) as c, (select count(*) from ledger.journals) as d')).rows[0];
  const before = await count();
  const op = (await db.admin.query('select id from ops.savings_earn_operations where uid = $1 limit 1', [OWNER])).rows[0].id;
  const tries: Array<[string, Record<string, unknown>]> = [
    ['mutation($b: ID!, $a: String!) { prepareTreasuryFunding(businessId: $b, amount: $a) { withdrawal { withdrawalId } } }', { b: BUSINESS, a: '1' }],
    ['query($b: ID!) { businessTreasury(businessId: $b) { availableUnits } }', { b: BUSINESS }],
    ['query($b: ID!, $f: String!, $t: String!) { businessStatement(businessId: $b, from: $f, to: $t) { closingUnits } }', { b: BUSINESS, f: day(-30), t: day(-10) }],
    ['mutation($b: ID!) { openBusinessTreasury(businessId: $b) { ready } }', { b: BUSINESS }],
    ['mutation($o: ID!, $s: String!) { submitSavingsEarnWithdrawal(operationId: $o, signedDataJson: $s) { state } }', { o: op, s: '{}' }],
    ['mutation($i: PrepareSavingsEarnWithdrawalInput!) { prepareSavingsEarnWithdrawal(input: $i) { operationId } }', { i: { destinationKey: 'USDT_BNB', shareAmountUnits: '1', destinationAddress: '0xF076aFb6d5B7907D964c7Fbf4C7bcB6Cd3af1f54', requestKey: randomUUID(), from: 'BALANCE' } }],
  ];
  for (const [query, variables] of tries) {
    const res = await ask(AUDITOR, query, variables);
    expect([query.slice(0, 60), res.code]).toEqual([query.slice(0, 60), expect.stringMatching(/^(FORBIDDEN|NOT_FOUND|CONFLICT|SERVICE_PAUSED|BAD_INPUT)$/)]);
  }
  const own = await ask(AUDITOR, 'query($f: String!, $t: String!) { accountStatement(from: $f, to: $t) { rows { kind } } }', { f: day(-30), t: day(-10) });
  expect((own.data ?? []).flatMap((a: { rows: unknown[] }) => a.rows)).toEqual([]);
  expect(await count()).toEqual(before);
});
