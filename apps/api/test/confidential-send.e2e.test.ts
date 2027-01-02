import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { StartedTestContainer } from 'testcontainers';
import { confidentialImtAssetId, INTENTS_FAR_SALT_HEX, OneClickClient, PRIVATE_USDC_ASSET_ID, quoteHash } from '@obiba/intents';
import type { Harness } from '../../../packages/db/test/harness';
import { ConfidentialSends } from '../../worker/src/confidential-sends';
import { REDIS } from '../src/infra/tokens';
import { base58Encode } from './confidential-send-codec';
import { newPersonKey, Person, versionedNonce } from './confidential-send-kit';
import { seedUser, startApp, startInfra, type TestEnv } from './setup';

jest.setTimeout(240_000);

type Mode = 'ok' | 'lost' | 'reject' | 'hold' | 'refund';
interface Deal { from: string; to: string; amount: bigint; deadline: string; status: string; moves: number }

const quoteKeys = generateKeyPairSync('ed25519');
const quoteKey = `ed25519:${base58Encode(quoteKeys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))}`;
const held = new Map<string, bigint>();
const sessions = new Map<string, string>();
const deals = new Map<string, Deal>();
const seen: Array<{ path: string; body: any }> = [];
let mode: Mode = 'ok';
let twist: ((quote: Record<string, any>, request: Record<string, any>) => void) | null = null;

function move(deal: Deal) {
  held.set(deal.from, (held.get(deal.from) ?? 0n) - deal.amount);
  held.set(deal.to, (held.get(deal.to) ?? 0n) + deal.amount);
  deal.moves += 1;
  deal.status = 'SUCCESS';
}

function answer(path: string, url: URL, body: any, auth: string | undefined): [number, unknown] {
  if (path === '/v0/tokens') return [200, []];
  if (path === '/v0/auth/authenticate') {
    const made = Number(Buffer.from(JSON.parse(body.signedData.payload).nonce, 'base64').readBigUInt64LE(17) / 1_000_000n);
    if (Math.abs(Date.now() - made) > 60_000) return [401, { message: 'timestamp validation failed' }];
    const accessToken = randomUUID();
    sessions.set(accessToken, JSON.parse(body.signedData.payload).signer_id);
    return [201, { accessToken, refreshToken: 'r', expiresIn: 900, refreshExpiresIn: 9000 }];
  }
  if (path === '/v0/account/balances') {
    const who = sessions.get((auth ?? '').replace('Bearer ', ''));
    if (!who) return [401, { message: 'no session' }];
    return [200, { balances: [{ tokenId: PRIVATE_USDC_ASSET_ID, available: String(held.get(who) ?? 0n), source: 'private' }] }];
  }
  if (path === '/v0/quote') {
    const quoteRequest = { ...body };
    const quote: Record<string, any> = { depositAddress: randomBytes(32).toString('hex'), amountIn: body.amount, minAmountIn: body.amount, amountOut: body.amount, minAmountOut: body.slippageTolerance === 0 ? body.amount : String((BigInt(body.amount) * 99n) / 100n), deadline: body.deadline };
    twist?.(quote, quoteRequest);
    deals.set(quote.depositAddress, { from: body.refundTo, to: body.recipient, amount: BigInt(body.amount), deadline: quote.deadline, status: 'PENDING_DEPOSIT', moves: 0 });
    const res = { quote, quoteRequest, signature: '', timestamp: new Date().toISOString() };
    return [201, { ...res, signature: `ed25519:${base58Encode(sign(null, Buffer.from(quoteHash(res as never), 'utf8'), quoteKeys.privateKey))}` }];
  }
  if (path === '/v0/generate-intent') {
    const deal = deals.get(body.depositAddress)!;
    const payload = JSON.stringify({
      signer_id: body.signerId, verifying_contract: 'intents.far', deadline: deal.deadline, nonce: versionedNonce(INTENTS_FAR_SALT_HEX, deal.deadline),
      intents: [{ intent: 'transfer', receiver_id: body.depositAddress, tokens: { [confidentialImtAssetId(PRIVATE_USDC_ASSET_ID)]: String(deal.amount) } }],
    });
    return [201, { intent: { standard: 'raw_ed25519', payload }, correlationId: 'c' }];
  }
  if (path === '/v0/submit-intent') {
    const deal = deals.get(JSON.parse(body.signedData.payload).intents[0].receiver_id)!;
    if (mode === 'reject' || (held.get(deal.from) ?? 0n) < deal.amount) return [400, { message: 'insufficient balance' }];
    if (mode === 'hold') deal.status = 'PROCESSING';
    else if (mode === 'refund') deal.status = 'REFUNDED';
    else move(deal);
    return mode === 'lost' ? [502, { message: 'gateway' }] : [201, { intentHash: randomUUID(), correlationId: 'c' }];
  }
  if (path === '/v0/status') return [200, { status: deals.get(url.searchParams.get('depositAddress') ?? '')?.status ?? 'PENDING_DEPOSIT' }];
  return [404, {}];
}

let db: Harness;
let redis: StartedTestContainer;
let env: TestEnv;
let server: Server;
let worker: ConfidentialSends;
const published: Array<{ channel: string; message: string }> = [];
const ama = new Person(() => env, 'uid-send-ama', newPersonKey());
const kofi = new Person(() => env, 'uid-send-kofi', newPersonKey());
const esi = new Person(() => env, 'uid-send-esi', newPersonKey());
const yaw = new Person(() => env, 'uid-send-yaw', newPersonKey());

const calm = () => env.app.get<{ flushall(): Promise<unknown> }>(REDIS, { strict: false }).flushall();
const balances = () => [held.get(ama.key.signerId) ?? 0n, held.get(kofi.key.signerId) ?? 0n].map(Number);
const coins = (p: Person) => held.get(p.key.signerId) ?? 0n;
const stateOf = async (id: string) => (await db.admin.query('select state, reason from ops.savings_earn_operations where id = $1', [id])).rows[0];
const later = (id: string) => db.admin.query("update ops.savings_earn_operations set updated_at = now() - interval '10 seconds' where id = $1", [id]);
const notices = async (uid: string) => (await db.admin.query("select kind, ref, title, body from ops.notifications where uid = $1 and kind like 'PRIVATE_PAYMENT%' order by id", [uid])).rows;
const ref = async () => (await ama.route('@kofi_s')).ref!;

async function start(over: Record<string, string> = {}) {
  env = await startApp(db, redis, {
    NEAR_CONFIDENTIAL_EARN_ENABLED: 'true', NEAR_CONFIDENTIAL_SENDS_ENABLED: 'true', ONECLICK_QUOTE_PUBLIC_KEY: quoteKey,
    ONECLICK_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ...over,
  });
}

beforeAll(async () => {
  server = createServer((q, r) => {
    let raw = '';
    q.on('data', (c) => (raw += c));
    q.on('end', () => {
      const url = new URL(q.url!, 'http://x');
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ path: url.pathname, body });
      const [code, out] = answer(url.pathname, url, body, q.headers.authorization);
      r.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  ({ db, redis } = await startInfra());
  await seedUser(db, ama.uid, { account: 'u-ama0000001.obibajk.near', handle: 'ama_s' });
  await seedUser(db, kofi.uid, { account: 'u-kofi000001.obibajk.near', handle: 'kofi_s' });
  await seedUser(db, esi.uid, { account: 'u-esi0000001.obibajk.near', handle: 'esi_s' });
  await seedUser(db, yaw.uid, { account: 'u-yaw0000001.obibajk.near', handle: 'yaw_s' });
  await start();
  for (const p of [ama, kofi]) await p.register();
  worker = new ConfidentialSends(db.as.worker, new OneClickClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, undefined), { warn: () => undefined } as never, {
    publish: async (channel: string, message: string) => { published.push({ channel, message }); return 1; },
  } as never);
});
afterAll(async () => {
  await env?.close();
  server?.close();
  await db?.stop();
  await redis?.stop();
});
beforeEach(async () => {
  await calm();
  mode = 'ok';
  twist = null;
  published.length = 0;
  held.set(ama.key.signerId, 20_000_000n);
  held.set(kofi.key.signerId, 0n);
  await db.admin.query("update ops.savings_earn_operations set state = 'EXPIRED' where state in ('PREPARED', 'AWAITING_AUTHORIZATION', 'AUTHORIZED', 'SUBMITTED', 'SUBMISSION_UNKNOWN')");
  await db.admin.query('delete from ops.notifications');
});

test('sends the exact amount to the other person, who sees it without doing anything', async () => {
  const to = await ama.route('@kofi_s');
  expect(to).toMatchObject({ handle: 'kofi_s', ready: true });
  const p = await ama.prepareSend(to.ref!, '1500000');
  expect(p).toMatchObject({ destinationAddress: kofi.key.signerId, amountIn: '1500000', minOutUnits: '1500000' });
  const asked = seen.filter((s) => s.path === '/v0/quote').at(-1)!.body;
  expect(asked).toMatchObject({ depositType: 'CONFIDENTIAL_INTENTS', refundType: 'CONFIDENTIAL_INTENTS', recipientType: 'CONFIDENTIAL_INTENTS', refundTo: ama.key.signerId, recipient: kofi.key.signerId, slippageTolerance: 0 });
  expect(asked.appFees).toBeUndefined();
  expect((await ama.submit(p)).state).toBe('SUBMITTED');
  await later(p.operationId);
  expect(await worker.run()).toBe(1);
  expect(await stateOf(p.operationId)).toEqual({ state: 'CONFIRMED', reason: null });
  expect(balances()).toEqual([18_500_000, 1_500_000]);
  expect((await ama.history())[0]).toMatchObject({ verb: 'SEND', amountUnits: '1500000', state: 'CONFIRMED', person: '@kofi_s' });
  expect((await kofi.history())[0]).toMatchObject({ verb: 'RECEIVE', amountUnits: '1500000', state: 'CONFIRMED', person: '@ama_s' });
  expect(await esi.history()).toEqual([]);
  const told = await notices(kofi.uid);
  expect(told).toHaveLength(1);
  expect(told[0].kind).toBe('PRIVATE_PAYMENT_RECEIVED');
  expect(JSON.stringify(told[0])).not.toMatch(/1\.5|1500000|ama/);
  expect(await notices(ama.uid)).toEqual([]);
  expect(published.map((x) => x.channel)).toEqual([expect.stringContaining(ama.uid), expect.stringContaining(kofi.uid)]);
  await kofi.unlock();
  expect(await kofi.balance()).toBe(1_500_000n);
});

test('does not take money for someone who has no Confidential account, or for yourself', async () => {
  expect(await ama.route('@esi_s')).toMatchObject({ ready: false, ref: null });
  expect(await ama.route('@nobody_s')).toMatchObject({ ready: false, ref: null });
  expect(await kofi.route('@kofi_s')).toMatchObject({ ready: false, ref: null });
  const quotes = seen.filter((s) => s.path === '/v0/quote').length;
  expect((await ama.prepareSend(randomUUID(), '1000000').catch((e) => e)) instanceof Error).toBe(true);
  const own = (await db.admin.query('select ref from ops.savings_earn_signers where uid = $1', [ama.uid])).rows[0].ref;
  expect((await ama.prepareSend(own, '1000000').catch((e) => e)) instanceof Error).toBe(true);
  expect(seen.filter((s) => s.path === '/v0/quote').length).toBe(quotes);
});

test('the same request is one payment, and a second one waits for the first', async () => {
  const key = randomUUID();
  const to = await ref();
  const p = await ama.prepareSend(to, '1000000', key);
  expect((await ama.prepareSend(to, '1000000', key)).operationId).toBe(p.operationId);
  await expect(ama.prepareSend(to, '2000000', key)).rejects.toThrow();
  mode = 'hold';
  await ama.submit(p);
  await expect(ama.prepareSend(to, '1000000')).rejects.toThrow('CONFLICT');
  mode = 'ok';
  await Promise.all([ama.submit(p), ama.submit(p)]);
  expect([...deals.values()].at(-1)!.moves).toBe(0);
  move([...deals.values()].at(-1)!);
  await later(p.operationId);
  await Promise.all([worker.run(), worker.run()]);
  expect(balances()).toEqual([19_000_000, 1_000_000]);
  expect(await notices(kofi.uid)).toHaveLength(1);
});

test('a lost reply is found later and never paid twice', async () => {
  const p = await ama.prepareSend(await ref(), '1000000');
  mode = 'lost';
  await ama.submit(p).catch(() => undefined);
  expect((await stateOf(p.operationId)).state).toMatch(/SUBMISSION_UNKNOWN|AUTHORIZED/);
  await later(p.operationId);
  await worker.run();
  await ama.submit(p).catch(() => undefined);
  expect((await stateOf(p.operationId)).state).toBe('CONFIRMED');
  expect(balances()).toEqual([19_000_000, 1_000_000]);
});

test('returned and refused payments leave the money with the sender and tell nobody else', async () => {
  mode = 'refund';
  const p = await ama.prepareSend(await ref(), '1000000');
  await ama.submit(p);
  await later(p.operationId);
  await worker.run();
  expect(await stateOf(p.operationId)).toEqual({ state: 'FAILED', reason: 'refunded' });
  expect((await notices(ama.uid)).map((n) => n.kind)).toEqual(['PRIVATE_PAYMENT_FAILED']);
  expect(await notices(kofi.uid)).toEqual([]);
  mode = 'reject';
  const q = await ama.prepareSend(await ref(), '1000000');
  await expect(ama.submit(q)).rejects.toThrow();
  expect((await stateOf(q.operationId)).state).toBe('FAILED');
  expect(balances()).toEqual([20_000_000, 0]);
  expect((await kofi.history()).filter((h) => h.amountUnits === '1000000' && h.state !== 'CONFIRMED')).toEqual([]);
});

test('refuses a quote that pays someone else, pays less, or was changed', async () => {
  const to = await ref();
  const refused = async (change: typeof twist) => {
    twist = change;
    await expect(ama.prepareSend(to, '1000000')).rejects.toThrow();
    twist = null;
  };
  await refused((_q, r) => { r.recipient = esi.key.signerId; });
  await refused((_q, r) => { r.refundTo = esi.key.signerId; });
  await refused((_q, r) => { r.recipientType = 'INTENTS'; });
  await refused((_q, r) => { r.confidentiality = 'public'; });
  await refused((q) => { q.amountOut = '999999'; q.minAmountOut = '999999'; });
  await refused((q) => { q.minAmountOut = '990000'; });
  const p = await ama.prepareSend(to, '1000000');
  await expect(ama.submit(p, kofi.signed(p.intentPayload))).rejects.toThrow();
  await expect(ama.submit(p, ama.signed(p.intentPayload.replace('1000000', '9000000')))).rejects.toThrow();
  await expect(kofi.submit(p)).rejects.toThrow();
  expect(balances()).toEqual([20_000_000, 0]);
});

test('stops when the other person changes their key or either side is being recovered', async () => {
  const p = await ama.prepareSend(await ref(), '1000000');
  const next = newPersonKey();
  await db.admin.query('update ops.savings_earn_signers set public_key = $2, signer_id = $3 where uid = $1', [kofi.uid, next.publicKey, next.signerId]);
  await expect(ama.submit(p)).rejects.toThrow();
  await db.admin.query('update ops.savings_earn_signers set public_key = $2, signer_id = $3 where uid = $1', [kofi.uid, kofi.key.publicKey, kofi.key.signerId]);
  expect(await stateOf(p.operationId)).toEqual({ state: 'FAILED', reason: 'recipient_changed' });
  await db.admin.query("update identity.users set status = 'disabled' where uid = $1", [kofi.uid]);
  expect((await ama.route('@kofi_s')).ready).toBe(false);
  await db.admin.query("update identity.users set status = 'active' where uid = $1", [kofi.uid]);
  const to = await ref();
  for (const [uid, account] of [[kofi.uid, 'u-kofi000001.obibajk.near'], [ama.uid, 'u-ama0000001.obibajk.near']] as const) {
    const open = await ama.prepareSend(to, '1000000');
    const id = (await db.admin.query("insert into ops.recoveries(uid, account_id, new_public_key, status, guardian_sig, guardian_nonce) values ($1, $2, $3, 'SIGNED', $4, 5) returning id", [uid, account, next.publicKey, `ed25519:${'1'.repeat(80)}`])).rows[0].id;
    await expect(ama.submit(open)).rejects.toThrow();
    await expect(ama.prepareSend(to, '1000000')).rejects.toThrow();
    await db.admin.query('delete from ops.recoveries where id = $1', [id]);
  }
  expect(balances()).toEqual([20_000_000, 0]);
});

test('pays a request once, for the exact amount, and frees it when the payment is not approved', async () => {
  const id = randomBytes(16).toString('hex');
  await db.admin.query(
    `insert into ops.money_requests(request_id, requester_uid, requester_account, payer_uid, amount, status, permission, privacy)
     values ($1, $2, 'u-kofi000001.obibajk.near', $3, 2000000, 'PENDING', 'NOT_NEEDED', 'CONFIDENTIAL')`, [id, kofi.uid, ama.uid]);
  const status = async () => (await db.admin.query('select status from ops.money_requests where request_id = $1', [id])).rows[0].status;
  const to = await ref();
  await expect(ama.prepareSend(to, '1000000', randomUUID(), id)).rejects.toThrow('CONFLICT');
  const lapsed = await ama.prepareSend(to, '2000000', randomUUID(), id);
  await db.admin.query("update ops.savings_earn_operations set auth_expires_at = now() - interval '5 minutes' where id = $1", [lapsed.operationId]);
  await worker.run();
  expect(await status()).toBe('PENDING');
  const p = await ama.prepareSend(to, '2000000', randomUUID(), id);
  await ama.submit(p);
  await later(p.operationId);
  await worker.run();
  expect(await status()).toBe('PAID');
  await expect(ama.prepareSend(to, '2000000', randomUUID(), id)).rejects.toThrow('CONFLICT');
  expect(balances()).toEqual([18_000_000, 2_000_000]);
});

test('a person without an account is not refused: the payment waits, their account opens, and it is then sent once', async () => {
  expect((await ama.route('@esi_s')).ready).toBe(false);
  await expect(kofi.hold('@nobody_here', '1000000')).rejects.toThrow();
  await expect(ama.hold('@ama_s', '1000000')).rejects.toThrow();
  const clientId = randomUUID();
  const kept = await ama.hold('@esi_s', '1200000', clientId);
  expect((await ama.hold('@esi_s', '1200000', clientId)).paymentId).toBe(kept.paymentId);
  const dropped = await ama.hold('@esi_s', '700000');
  const stale = await ama.hold('@esi_s', '800000');
  const mine = async (id: string) => (await ama.waiting()).find((p) => p.paymentId === id);
  expect(await mine(kept.paymentId)).toMatchObject({ direction: 'OUTGOING', state: 'AWAITING_RECIPIENT_ENROLLMENT', rail: 'CONFIDENTIAL', recipientRef: null });
  expect(await esi.waiting()).toHaveLength(3);
  expect((await notices(esi.uid))[0]).toMatchObject({ kind: 'PRIVATE_PAYMENT_INCOMING' });
  expect(balances()).toEqual([20_000_000, 0]);

  await esi.register();
  const ready = (await mine(kept.paymentId))!;
  expect(ready).toMatchObject({ state: 'READY_FOR_SETTLEMENT', amount: '1200000' });
  expect((await ama.route('@esi_s')).ref).toBe(ready.recipientRef);
  expect((await notices(ama.uid)).map((n) => n.kind)).toContain('PRIVATE_PAYMENT_READY');

  await expect(kofi.cancel(kept.paymentId)).rejects.toThrow('NOT_FOUND');
  await calm();
  const half = await ama.prepareSend(ready.recipientRef!, '700000', randomUUID(), null, dropped.paymentId);
  expect(await ama.cancel(dropped.paymentId)).toBe('CANCELLED');
  await expect(ama.submit(half)).rejects.toThrow();
  await expect(ama.prepareSend(ready.recipientRef!, '700000', randomUUID(), null, dropped.paymentId)).rejects.toThrow('CONFLICT');
  await db.admin.query("update ops.private_pending_payments set expires_at = now() - interval '1 minute' where payment_id = $1", [stale.paymentId]);
  await worker.run();
  expect((await mine(stale.paymentId))!.state).toBe('EXPIRED');

  await expect(ama.prepareSend(ready.recipientRef!, '1100000', randomUUID(), null, kept.paymentId)).rejects.toThrow('CONFLICT');
  await expect(ama.prepareSend(await ref(), '1200000', randomUUID(), null, kept.paymentId)).rejects.toThrow('CONFLICT');
  await calm();
  const lapsed = await ama.prepareSend(ready.recipientRef!, '1200000', randomUUID(), null, kept.paymentId);
  await db.admin.query("update ops.savings_earn_operations set auth_expires_at = now() - interval '5 minutes' where id = $1", [lapsed.operationId]);
  await worker.run();
  expect((await mine(kept.paymentId))!.state).toBe('READY_FOR_SETTLEMENT');

  const p = await ama.prepareSend(ready.recipientRef!, '1200000', randomUUID(), null, kept.paymentId);
  await ama.submit(p);
  await expect(ama.cancel(kept.paymentId)).rejects.toThrow('PENDING_SETTLING');
  await later(p.operationId);
  await worker.run();
  expect(await mine(kept.paymentId)).toMatchObject({ state: 'COMPLETED' });
  expect(Number(held.get(esi.key.signerId))).toBe(1_200_000);
  expect((await notices(esi.uid)).filter((n) => n.kind === 'PRIVATE_PAYMENT_RECEIVED')).toHaveLength(1);
  await expect(ama.prepareSend(ready.recipientRef!, '1200000', randomUUID(), null, kept.paymentId)).rejects.toThrow('CONFLICT');
  expect(balances()[0]).toBe(18_800_000);
});

test('a confidential request is paid even when the person asking has no account yet', async () => {
  const ask = async (amount: string) => {
    const id = randomBytes(16).toString('hex');
    await db.admin.query(
      `insert into ops.money_requests(request_id, requester_uid, requester_account, payer_uid, amount, status, permission, privacy)
       values ($1, $2, 'u-yaw0000001.obibajk.near', $3, $4, 'PENDING', 'NOT_NEEDED', 'CONFIDENTIAL')`, [id, yaw.uid, ama.uid, amount]);
    return id;
  };
  const status = async (id: string) => (await db.admin.query('select status from ops.money_requests where request_id = $1', [id])).rows[0].status;
  const mine = async (id: string) => (await ama.waiting()).find((p) => p.paymentId === id)!;
  const paid = await ask('900000');
  const declined = await ask('400000');
  await expect(ama.hold('@yaw_s', '800000', randomUUID(), paid)).rejects.toThrow('CONFLICT');
  await expect(ama.hold('@kofi_s', '900000', randomUUID(), paid)).rejects.toThrow('CONFLICT');
  await expect(kofi.hold('@yaw_s', '900000', randomUUID(), paid)).rejects.toThrow('CONFLICT');
  const kept = await ama.hold('@yaw_s', '900000', randomUUID(), paid);
  expect((await ama.hold('@yaw_s', '900000', randomUUID(), paid)).paymentId).toBe(kept.paymentId);
  const again = randomUUID();
  const dropped = await ama.hold('@yaw_s', '400000', again, declined);
  expect(await status(paid)).toBe('PENDING');
  await db.admin.query("update ops.money_requests set status = 'DECLINED' where request_id = $1", [declined]);
  expect((await mine(dropped.paymentId)).state).toBe('CANCELLED');

  await calm();
  await yaw.register();
  const ready = await mine(kept.paymentId);
  expect(ready.state).toBe('READY_FOR_SETTLEMENT');
  const first = await ama.prepareSend(ready.recipientRef!, '900000', randomUUID(), null, kept.paymentId);
  await ama.prepareSend(ready.recipientRef!, '900000', randomUUID(), paid);
  await expect(ama.submit(first)).rejects.toThrow();
  expect((await mine(kept.paymentId)).state).toBe('READY_FOR_SETTLEMENT');
  const p = await ama.prepareSend(ready.recipientRef!, '900000', randomUUID(), null, kept.paymentId);
  await ama.submit(p);
  await later(p.operationId);
  await worker.run();
  expect(await status(paid)).toBe('PAID');
  expect((await mine(kept.paymentId)).state).toBe('COMPLETED');
  expect(Number(coins(yaw))).toBe(900_000);

  const direct = await ask('300000');
  const waiting = await ama.hold('@yaw_s', '300000', randomUUID(), direct);
  const q = await ama.prepareSend(ready.recipientRef!, '300000', randomUUID(), direct);
  await ama.submit(q);
  await later(q.operationId);
  await worker.run();
  expect(await status(direct)).toBe('PAID');
  expect((await mine(waiting.paymentId)).state).toBe('CANCELLED');
  expect(Number(coins(yaw))).toBe(1_200_000);
});

test('a statement shows both sides of a payment and only prints balances the records prove', async () => {
  const [abena, kwame] = ['abena', 'kwame'].map((n) => new Person(() => env, `uid-send-${n}`, newPersonKey())) as [Person, Person];
  await seedUser(db, abena.uid, { account: 'u-abena00001.obibajk.near', handle: 'abena_s' });
  await seedUser(db, kwame.uid, { account: 'u-kwame00001.obibajk.near', handle: 'kwame_s' });
  for (const p of [abena, kwame]) await p.register();
  const range = { f: new Date(Date.now() - 3_600_000).toISOString(), t: new Date(Date.now() + 3_600_000).toISOString() };
  const read = async (p: Person, r = range) =>
    ((await p.ask('query($f: String!, $t: String!) { accountStatement(from: $f, to: $t) { name confidential decimals openingUnits closingUnits needsDevice rows { kind units label } } }', r)) as Array<Record<string, any>>).find((a) => a.confidential)!;
  expect(await read(abena)).toMatchObject({ openingUnits: null, closingUnits: null, rows: [] });
  await db.admin.query(
    `insert into ops.savings_earn_operations(id, uid, request_key, verb, state, origin_key, origin_asset_id, destination_asset_id, amount_units, quoted_out_units, min_out_units, decimals, recipient_address, refund_address, signed_quote_json, requested_deadline, quote_deadline, settled_units)
     values ($1, $2, $3, 'ADD', 'CONFIRMED', 'USDT_BNB', 'x', $4, '5000000000000000000', '4990000', '4900000', 18, $5, '0x1', '{}', now(), now(), '4995000')`,
    [randomUUID(), abena.uid, randomUUID(), PRIVATE_USDC_ASSET_ID, abena.key.signerId]);
  held.set(abena.key.signerId, 4_995_000n);
  const p = await abena.prepareSend((await abena.route('@kwame_s')).ref!, '1500000');
  await abena.submit(p);
  await later(p.operationId);
  await worker.run();
  const rows = [{ kind: 'SAVINGS_ADD', units: '49950000', label: null }, { kind: 'SAVINGS_SEND', units: '-15000000', label: expect.any(String) }];
  expect(await read(abena)).toMatchObject({ openingUnits: null, closingUnits: null, rows });
  await abena.unlock();
  await kwame.unlock();
  expect(await read(abena)).toEqual({ name: 'Confidential', confidential: true, decimals: 7, needsDevice: false, openingUnits: '0', closingUnits: '34950000', rows });
  expect(await read(kwame)).toMatchObject({ openingUnits: '0', closingUnits: '15000000', rows: [{ kind: 'SAVINGS_RECEIVE', units: '15000000', label: expect.any(String) }] });
  expect(await read(abena, { f: new Date(Date.now() - 7_200_000).toISOString(), t: range.f })).toMatchObject({ openingUnits: '0', closingUnits: '0', rows: [] });
  held.set(kwame.key.signerId, 1_500_001n);
  expect(await read(kwame)).toMatchObject({ openingUnits: null, closingUnits: null, rows: [{ units: '15000000' }] });
});

test('is off unless switched on, and stops with the transfers switch', async () => {
  const to = await ref();
  const client = env.app.get<{ set(k: string, v: string): Promise<unknown> }>(REDIS, { strict: false });
  await client.set('ks:transfers', '1');
  await expect(ama.prepareSend(to, '1000000')).rejects.toThrow('SERVICE_PAUSED');
  await calm();
  const p = await ama.prepareSend(to, '1000000');
  await env.close();
  await start({ NEAR_CONFIDENTIAL_SENDS_ENABLED: 'false' });
  expect((await ama.route('@kofi_s')).ready).toBe(false);
  await expect(ama.prepareSend(to, '1000000')).rejects.toThrow();
  await expect(ama.submit(p)).rejects.toThrow();
  expect(balances()).toEqual([20_000_000, 0]);
});

test('logs never hold an amount, a key or a name', () => {
  const text = env.logs.join('');
  for (const secret of [kofi.key.signerId, ama.key.signerId, 'kofi_s', '1500000']) expect(text).not.toContain(secret);
});
