import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { Pool } from 'pg';
import request from 'supertest';
import type { StartedTestContainer } from 'testcontainers';
import { orderDigest, passkeyFromCose, verifyApprovalByKey } from '@obiba/domain';
import type { Harness } from '../../../packages/db/test/harness';
import { BUSINESS_SCHEMA } from '../../../packages/confidential/src/business/schema';
import { PERSONAL_SCHEMA } from '../../../packages/confidential/src/personal/schema';
import { SCHEMA } from '../../../packages/confidential/src/schema';
import { KeyPair, seedUser, startApp, startInfra, token, type TestEnv } from './setup';
import { baseEncode } from 'near-api-js';
import { quoteHash } from '@obiba/intents';
import { LocalSigner } from '@obiba/near';
import { REDIS } from '../src/infra/tokens';
import { SoftAuthenticator } from './webauthn-authenticator';

jest.setTimeout(180_000);

const ORIGIN = 'https://app.obiba.test';
const RP = 'app.obiba.test';
const TREASURY = 'treasury.obiba.test.near';
const USDC = 'usdc.test.near';
const OWNER = 'uid-owner-0001';
const AMA = 'uid-ama-00001';
const phone = new SoftAuthenticator(ORIGIN, RP);
const other = new SoftAuthenticator(ORIGIN, RP);
const cose = (p: SoftAuthenticator) => (p as unknown as { cose: Buffer }).cose;

let db: Harness;
let redis: StartedTestContainer;
let env: TestEnv;
let accounts: Server;
let confidential: Pool;
let business: string;
let employee: string;
let period = 0;
let quotes: Server;
const quoteSigner = new LocalSigner(randomBytes(32).toString('hex'), false);
const quoted = { tamper: null as Record<string, unknown> | null, fee: 0n, last: null as Record<string, unknown> | null, unregistered: false };
const BASE_USDC = 'nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near';
const BASE_ORIGIN = { key: 'USDC_BASE', label: 'USDC on Base', chain: 'evm', network: 'base', chainId: 8453, token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', symbol: 'USDC', assetId: BASE_USDC, signedAssetIds: [BASE_USDC], decimals: 6, minUsd: 2 };

async function answerQuote(raw: string): Promise<string> {
  const body = JSON.parse(raw) as Record<string, string>;
  const out = (BigInt(body.amount!) - quoted.fee).toString();
  const near = randomBytes(32).toString('hex');
  if (!quoted.unregistered) env.chain.registered.add(near);
  const response: Record<string, unknown> = {
    quote: { amountIn: body.amount, minAmountIn: body.amount, amountOut: out, minAmountOut: out, depositAddress: body.originAsset === BASE_USDC ? `0x${randomBytes(20).toString('hex')}` : near, deadline: new Date(Date.now() + 3_600_000).toISOString(), timeEstimate: 20 },
    quoteRequest: { ...body, ...quoted.tamper }, timestamp: new Date().toISOString(), correlationId: randomBytes(8).toString('hex'), signature: '',
  };
  response.signature = `ed25519:${baseEncode(await quoteSigner.sign(new TextEncoder().encode(quoteHash(response as never))))}`;
  quoted.last = body;
  return JSON.stringify(response);
}

const gql = async (query: string, variables: Record<string, unknown>, uid = OWNER) =>
  request(env.app.getHttpServer()).post('/graphql').set('content-type', 'application/json').set('authorization', token(uid)).send({ query, variables });
const code = (res: request.Response) => res.body?.errors?.[0]?.extensions?.code;
const OPEN = 'mutation($b: ID!) { openBusinessTreasury(businessId: $b) { ready contract depositMessage } }';
const BEGIN = 'mutation($b: ID!, $r: ID!, $h: String!) { beginPayrollApproval(businessId: $b, runId: $r, instructionHash: $h) { optionsJson } }';
const DECIDE = 'mutation($b: ID!, $r: ID!, $h: String!, $a: String) { decidePayroll(businessId: $b, runId: $r, decision: APPROVED, instructionHash: $h, approvalJson: $a) }';

async function addPasskey(uid: string, p: SoftAuthenticator) {
  const device = KeyPair.fromRandom('ed25519').getPublicKey().toString();
  await db.admin.query("insert into identity.devices(uid, public_key, initial, status, kind) values ($1, $2, false, 'active', 'passkey')", [uid, device]);
  await db.admin.query(
    "insert into identity.passkeys(uid, credential_id, public_key, device_public_key, wrapped_key, wrap_iv, prf_salt, status, usable_at) values ($1, $2, $3, $4, $5, $6, $7, 'active', now() - interval '2 days')",
    [uid, p.id, cose(p).toString('base64url'), device, randomBytes(48).toString('base64'), randomBytes(12).toString('base64'), randomBytes(32).toString('base64url')],
  );
}

const calm = () => env.app.get<{ flushall(): Promise<unknown> }>(REDIS, { strict: false }).flushall();

async function prepared() {
  period += 1;
  const day = new Date(Date.now() + (period % 4) * 86_400_000).toISOString().slice(0, 10);
  const res = await gql('mutation($b: ID!, $p: String!, $l: [PayrollLineInput!]) { preparePayroll(businessId: $b, period: $p, lines: $l, privacy: CONFIDENTIAL) { runId instructionHash } }', { b: business, p: day, l: [{ employeeId: employee, units: '20000000' }] });
  expect(res.body.errors).toBeUndefined();
  return res.body.data.preparePayroll as { runId: string; instructionHash: string };
}

beforeAll(async () => {
  ({ db, redis } = await startInfra());
  const at = `127.0.0.1:${db.container.getPort()}`;
  await db.admin.query("create role bridge_user login password 'bridge'");
  await db.admin.query('grant obiba_confidential_bridge to bridge_user');
  await db.admin.query('create database confidential');
  const url = `postgres://test:test@${at}/confidential`;
  confidential = new Pool({ connectionString: url });
  for (const sql of [SCHEMA, BUSINESS_SCHEMA, PERSONAL_SCHEMA]) await confidential.query(sql);
  accounts = createServer((req, res) => {
    res.statusCode = req.headers.authorization === `Bearer ${'r'.repeat(40)}` ? 200 : 404;
    res.end(JSON.stringify({ accounts: ['ab'.repeat(32)] }));
  });
  await new Promise<void>((done) => accounts.listen(0, '127.0.0.1', done));
  quotes = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      res.setHeader('content-type', 'application/json');
      res.end(req.method === 'POST' ? await answerQuote(raw) : JSON.stringify([]));
    });
  });
  await new Promise<void>((done) => quotes.listen(0, '127.0.0.1', done));
  env = await startApp(db, redis, {
    APP_ORIGIN: ORIGIN, PASSKEY_ACCOUNTS: 'on', BUSINESS_DATABASE_URL: url, BUSINESS_BRIDGE_DATABASE_URL: `postgres://bridge_user:bridge@${at}/obiba`,
    ONECLICK_BASE_URL: `http://127.0.0.1:${(quotes.address() as { port: number }).port}`, ONECLICK_QUOTE_PUBLIC_KEY: await quoteSigner.publicKey(), DEPOSIT_ORIGINS: JSON.stringify([BASE_ORIGIN]),
    TREASURY_CONTRACT: TREASURY, TREASURY_TOKEN: USDC, TREASURY_SIGNER_URL: `http://127.0.0.1:${(accounts.address() as { port: number }).port}`, TREASURY_SIGNER_READ_TOKEN: 'r'.repeat(40),
  }, { approveOrder: async (orderId: string, token: string) => { asked.push({ orderId, token }); return answer; } });
  await seedUser(db, OWNER, { account: 'u-owner00001.obibajk.near', device: KeyPair.fromRandom('ed25519'), handle: 'owner_np', merchant: true });
  await seedUser(db, AMA, { account: 'u-ama0000001.obibajk.near', device: KeyPair.fromRandom('ed25519'), handle: 'ama_np' });
  await addPasskey(OWNER, phone);
  business = randomBytes(12).toString('hex');
  await db.admin.query("insert into ops.businesses(business_id, owner_uid, owner_account, name, legal_name, category, city, support_email, prefix) values ($1, $2, 'u-owner00001.obibajk.near', 'Shop', 'Shop Ltd', 'Services', 'Accra', 't@example.com', 'KA')", [business, OWNER]);
  await db.admin.query("insert into ops.business_members(business_id, uid, role, added_by) values ($1, $2, 'admin', $2) on conflict do nothing", [business, OWNER]);
});

afterAll(async () => {
  await env?.close();
  accounts?.closeAllConnections();
  accounts?.close();
  quotes?.closeAllConnections();
  quotes?.close();
  await confidential?.end();
  await db?.stop();
  await redis?.stop();
});

test('the owner opens one Treasury tied to their passkey', async () => {
  const first = await gql(OPEN, { b: business });
  expect(first.body.errors).toBeUndefined();
  expect(first.body.data.openBusinessTreasury).toMatchObject({ ready: false, contract: TREASURY });
  expect(first.body.data.openBusinessTreasury.depositMessage).toMatch(/^business:[0-9a-f]{32}$/);
  expect((await gql(OPEN, { b: business })).body.data).toEqual(first.body.data);
  expect(code(await gql(OPEN, { b: business }, AMA))).toBeDefined();
  const row = (await db.admin.query('select founder_key, founder_uid from ops.treasury_businesses')).rows;
  expect(row).toEqual([{ founder_key: passkeyFromCose(cose(phone)), founder_uid: OWNER }]);
  await db.admin.query("update ops.treasury_businesses set state = 'ACTIVE', chain_units = 50000000");
});

const FUND = 'mutation($b: ID!, $a: String!) { prepareTreasuryFunding(businessId: $b, amount: $a) { withdrawal { withdrawalId destination amountIn minAmountOut } op { opId receiver amount accountId } } }';

test('money is added from the owner account, in full, to that business only', async () => {
  await calm();
  const chainId = (await db.admin.query('select chain_id from ops.treasury_businesses')).rows[0].chain_id;
  const res = await gql(FUND, { b: business, a: '12.5' });
  expect(res.body.errors).toBeUndefined();
  const { withdrawal, op } = res.body.data.prepareTreasuryFunding;
  expect(withdrawal).toMatchObject({ destination: 'TREASURY', amountIn: '12500000', minAmountOut: '12500000' });
  expect(op).toMatchObject({ amount: '12500000', accountId: 'u-owner00001.obibajk.near' });
  expect(op.receiver).toMatch(/^[0-9a-f]{64}$/);
  expect(quoted.last).toMatchObject({ recipient: TREASURY, customRecipientMsg: `business:${chainId}`, refundTo: 'u-owner00001.obibajk.near', slippageTolerance: 0 });
  expect(quoted.last).not.toHaveProperty('appFees');

  const saved = async () => (await db.admin.query('select count(*)::int as n from ops.withdrawals')).rows[0].n;
  const before = await saved();
  for (const tamper of [{ customRecipientMsg: `business:${'0'.repeat(32)}` }, { recipient: 'other.near' }, { refundTo: 'other.near' }]) {
    quoted.tamper = tamper;
    expect(code(await gql(FUND, { b: business, a: '1' }))).toBe('SERVICE_PAUSED');
  }
  quoted.tamper = null;
  quoted.fee = 1n;
  expect(code(await gql(FUND, { b: business, a: '1' }))).toBe('SERVICE_PAUSED');
  quoted.fee = 0n;
  quoted.unregistered = true;
  expect(code(await gql(FUND, { b: business, a: '1' }))).toBe('SERVICE_PAUSED');
  quoted.unregistered = false;
  await calm();
  expect(code(await gql(FUND, { b: business, a: '1' }, AMA))).toBe('FORBIDDEN');
  await db.admin.query("update ops.treasury_businesses set state = 'REGISTERING'");
  expect(code(await gql(FUND, { b: business, a: '1' }))).toBe('SERVICE_PAUSED');
  await db.admin.query("update ops.treasury_businesses set state = 'ACTIVE'");
  expect(await saved()).toBe(before);
});

test('a deposit from another network goes to the Treasury contract with the business reference', async () => {
  await calm();
  const chainId = (await db.admin.query('select chain_id from ops.treasury_businesses')).rows[0].chain_id;
  const START = 'mutation($i: StartDepositInput!) { startDeposit(input: $i) { depositId status depositAddress destinationChain } }';
  const input = { origin: 'USDC_BASE', amount: '10', refundAddress: '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', businessId: business };
  const res = await gql(START, { i: input });
  expect(res.body.errors).toBeUndefined();
  expect(res.body.data.startDeposit).toMatchObject({ status: 'AWAITING_DEPOSIT', destinationChain: 'near' });
  expect(quoted.last).toMatchObject({ recipient: TREASURY, customRecipientMsg: `business:${chainId}` });
  const row = (await db.admin.query('select business_id, destination_address, destination_chain from ops.deposits')).rows;
  expect(row).toEqual([{ business_id: business, destination_address: TREASURY, destination_chain: 'near' }]);
  expect(code(await gql(START, { i: input }, AMA))).toBe('FORBIDDEN');
  const personal = await gql(START, { i: { ...input, businessId: null } });
  expect(personal.body.errors).toBeUndefined();
  expect(quoted.last).toMatchObject({ recipient: 'u-owner00001.obibajk.near' });
  expect(quoted.last).not.toHaveProperty('customRecipientMsg');
});

const asked: Array<{ orderId: string; token: string }> = [];
const SIGNED = { ok: true as const, signature: Buffer.alloc(64, 7).toString('base64') };
let answer: { ok: true; signature: string } | { ok: false; reason: string } = SIGNED;

test('the passkey signs the exact order the contract will check', async () => {
  const key = randomBytes(32).toString('hex');
  await db.admin.query("insert into ops.savings_earn_signers(uid, public_key, signer_id) values ($1, 'ed25519:' || $2, $2)", [AMA, key]).catch(async () => {
    await db.admin.query("insert into ops.savings_earn_signers(uid, public_key, signer_id) values ($1, 'ed25519:11111111111111111111111111111112', $2)", [AMA, key]);
  });
  const saved = await gql('mutation($b: ID!, $r: [RecipientInput!]!) { saveRecipients(businessId: $b, rows: $r) }', { b: business, r: [{ name: 'Ama', tag: 'ama_np' }] });
  expect(saved.body.errors).toBeUndefined();
  employee = saved.body.data.saveRecipients[0];
  await confidential.query("insert into business_treasury_accounts(business_id, available_units, updated_at) select id, 50000000, now() from businesses where canonical_id = $1 on conflict (business_id) do update set available_units = 50000000", [business]);
  const run = await prepared();
  const v = { b: business, r: run.runId, h: run.instructionHash };
  expect(code(await gql(DECIDE, { ...v, a: null }))).toBeDefined();
  const begun = await gql(BEGIN, v);
  expect(begun.body.errors).toBeUndefined();
  const options = JSON.parse(begun.body.data.beginPayrollApproval.optionsJson) as { challenge: string; allowCredentials: Array<{ id: string }> };
  const o = (await db.admin.query('select o.body, o.digest, t.chain_id from ops.treasury_orders o join ops.treasury_businesses t using (business_id) where o.run_id = $1', [run.runId])).rows[0];
  const digest = orderDigest('sandbox', TREASURY, o.chain_id, o.body);
  expect(Buffer.from(options.challenge, 'base64url')).toEqual(digest);
  expect(options.allowCredentials.map((c) => c.id)).toEqual([phone.id]);
  answer = { ok: false, reason: 'daily_cap' };
  expect(code(await gql(DECIDE, { ...v, a: phone.assert(options) }))).toBe('PAYROLL_LIMIT');
  expect((await confidential.query('select state from payroll_runs where id = $1', [run.runId])).rows[0].state).not.toBe('approved');
  answer = { ok: false, reason: 'not_frozen' };
  const retry = async () => JSON.parse((await gql(BEGIN, v)).body.data.beginPayrollApproval.optionsJson) as { challenge: string };
  expect(code(await gql(DECIDE, { ...v, a: phone.assert(await retry()) }))).toBe('FORBIDDEN');
  answer = SIGNED;
  expect((await gql(DECIDE, { ...v, a: phone.assert(await retry()) })).body.errors).toBeUndefined();
  expect(asked).toHaveLength(3);
  expect((await db.admin.query('select guardian_sig from ops.treasury_orders where run_id = $1', [run.runId])).rows[0].guardian_sig).toBe(SIGNED.signature);
  const a = (await db.admin.query('select approval from ops.treasury_order_approvals')).rows[0].approval;
  expect(verifyApprovalByKey(a, RP, digest)).toBe(true);
  expect((await confidential.query('select state from payroll_runs where id = $1', [run.runId])).rows[0].state).toBe('approved');
});

test('refuses a signature over anything else and an approval used twice', async () => {
  const run = await prepared();
  const v = { b: business, r: run.runId, h: run.instructionHash };
  const begin = async () => {
    await calm();
    return JSON.parse((await gql(BEGIN, v)).body.data.beginPayrollApproval.optionsJson) as { challenge: string };
  };
  await begin();
  expect(code(await gql(DECIDE, { ...v, a: phone.assert({ challenge: randomBytes(32).toString('base64url') }) }))).toBe('PASSKEY_REJECTED');
  expect(code(await gql(DECIDE, { ...v, a: other.assert(await begin()) }))).toBe('PASSKEY_REJECTED');
  expect(code(await gql(DECIDE, { ...v, a: phone.assert(await begin(), { uv: false }) }))).toBe('PASSKEY_REJECTED');
  const good = phone.assert(await begin());
  expect((await gql(DECIDE, { ...v, a: good })).body.errors).toBeUndefined();
  expect(code(await gql(DECIDE, { ...v, a: good }))).toBeDefined();
  expect(code(await gql(BEGIN, { ...v, r: randomUUID() }))).toBeDefined();
});
