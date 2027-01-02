import { randomBytes, createPrivateKey, sign as edSign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer as createHttp, request as forward, type Server } from 'node:http';
import { createServer } from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { Worker, type ConnectionOptions } from 'bullmq';
import Redis from 'ioredis';
import { KeyPair, PublicKey, actions } from 'near-api-js';
import pino from 'pino';
import type { StartedTestContainer } from 'testcontainers';
import { base58 } from '@scure/base';
import { createPool } from '@obiba/db';
import { INGEST_QUEUE, ed25519KeyString, passkeyApproval, type IngestJob } from '@obiba/domain';
import { PRIVATE_USDC_ASSET_ID, confidentialImtAssetId, quoteHash } from '@obiba/intents';
import { LocalSigner, provisionActionsV2 } from '@obiba/near';
import { RpcNearChain } from '../../api/src/infra/near-chain';
import { seedKit, seedUser, startApp, startInfra, type TestEnv } from '../../api/test/setup';
import { SoftAuthenticator } from '../../api/test/webauthn-authenticator';
import { Ingestor } from '../../indexer/src/ingestor';
import type { Harness } from '../../../packages/db/test/harness';
import { codeHash, failures, startSandbox, wasm, type Sandbox } from '../../../packages/near/test/sandbox';
import { loadWorkerConfig } from '../src/config';
import { WorkerRuntime } from '../src/runtime';

jest.mock('../../api/src/config', () => {
  const real = jest.requireActual('../../api/src/config');
  return { ...real, loadConfig: (env: NodeJS.ProcessEnv) => ({ ...real.loadConfig(env), ONECLICK_QUOTE_PUBLIC_KEY: env.JOURNEY_QUOTE_KEY }) };
});

const WEB = process.env.OBIBA_WEB_BUILD;
const run = WEB ? test : test.skip;
jest.setTimeout(280_000);
const NEAR = 10n ** 24n;
const OFFICIAL = 'https://1click.chaindefuser.com';
const USDC = '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1';
const RP = 'app.obiba.test';
const SUFFIX = '.obiba.test.near';
const UID = 'uid-journey-ama1';
const FRIEND = 'uid-journey-kofi';
const ME = `ama${SUFFIX}`;
const KOFI = `kofi${SUFFIX}`;
const OUTSIDE = 'outside.test.near';
const SOLVER = 'solver.test.near';
const FEES = 'fees.test.near';
const RELAY = 'relay.test.near';
const SHOTS = process.env.OBIBA_SHOTS ?? join(tmpdir(), 'obiba-money-shots');
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain', '.wasm': 'application/wasm' };
const seeds = { factory: randomBytes(32).toString('hex'), relayer: randomBytes(32).toString('hex'), token: randomBytes(32).toString('hex') };
const guardian = new LocalSigner(randomBytes(32).toString('hex'), false);
const quoteKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]), format: 'der', type: 'pkcs8' });
const quotePublic = 'ed25519:' + base58.encode(createRawPublic());
function createRawPublic(): Uint8Array {
  const { createPublicKey } = require('node:crypto') as typeof import('node:crypto');
  return createPublicKey(quoteKey).export({ format: 'der', type: 'spki' }).subarray(-32);
}

let db: Harness;
let redis: StartedTestContainer;
let sb: Sandbox;
let api: TestEnv;
let runtime: WorkerRuntime;
let ingestWorker: Worker;
let ingestRedis: Redis;
let browser: any;
let rpcUrl = '';
const servers: Server[] = [];
const port = (s: Server) => (s.address() as { port: number }).port;
const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return port(s);
};
const body = (q: NodeJS.ReadableStream) => new Promise<any>((r) => {
  let raw = '';
  q.on('data', (c) => (raw += c));
  q.on('end', () => r(raw ? JSON.parse(raw) : null));
});
const ok = async (p: ReturnType<Sandbox['send']>) => {
  const s = await p;
  expect(failures(s)).toEqual([]);
  return s;
};
const held = async (account: string) => BigInt(await sb.rpc.view<string>(USDC, 'ft_balance_of', { account_id: account }));
async function until<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 45_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

const provider = { cash: new Map<string, bigint>(), quotes: new Map<string, { body: any; out: bigint; state: string; near: string[]; out_tx: string[] }>(), tokens: new Map<string, string>(), asked: [] as any[] };
const token = new LocalSigner(seeds.token, false);
let solverNonce: Promise<unknown> = Promise.resolve();
const pay = (from: LocalSigner, signer: string, to: string, amount: bigint) => {
  const next = solverNonce.then(() => ok(sb.send(from, signer, USDC, [actions.functionCall('ft_transfer', { receiver_id: to, amount: amount.toString() }, 30_000_000_000_000n, 1n)])));
  solverNonce = next.catch(() => undefined);
  return next.then((s) => s.transaction.hash);
};
const storage = (to: string) => {
  const next = solverNonce.then(() => ok(sb.send(sb.root, sb.rootId, USDC, [actions.functionCall('storage_deposit', { account_id: to }, 30_000_000_000_000n, NEAR / 100n)])));
  solverNonce = next.catch(() => undefined);
  return next;
};

async function settle(address: string): Promise<void> {
  const q = provider.quotes.get(address)!;
  const { body: b } = q;
  q.state = 'PROCESSING';
  if (b.recipientType === 'CONFIDENTIAL_INTENTS') provider.cash.set(b.recipient, (provider.cash.get(b.recipient) ?? 0n) + q.out);
  else if (b.destinationAsset === PRIVATE_USDC_ASSET_ID) {
    const hash = await pay(sb.root, SOLVER, b.recipient, q.out);
    q.near = [hash];
    q.out_tx = [hash];
  }
  q.state = 'SUCCESS';
}

async function oneClick(req: any, res: any): Promise<void> {
  res.setHeader('content-type', 'application/json');
  const url = new URL(req.url, 'http://x');
  const input = req.method === 'POST' ? await body(req) : null;
  const send = (v: unknown) => res.end(JSON.stringify(v));
  if (url.pathname === '/v0/tokens') return send([]);
  if (url.pathname === '/v0/auth/authenticate') {
    const signer = JSON.parse(input.signedData.payload).signer_id as string;
    provider.tokens.set(`tok-${signer}`, signer);
    return send({ accessToken: `tok-${signer}`, refreshToken: 'r', expiresIn: 900, refreshExpiresIn: 604_800 });
  }
  if (url.pathname === '/v0/account/balances') {
    const signer = provider.tokens.get(String(req.headers.authorization).slice(7))!;
    return send({ balances: [{ tokenId: PRIVATE_USDC_ASSET_ID, available: (provider.cash.get(signer) ?? 0n).toString(), source: 'private' }] });
  }
  if (url.pathname === '/v0/status') {
    if (process.env.OBIBA_LOG) process.stdout.write(`STATUS ${new Date().toISOString()} ${provider.quotes.get(url.searchParams.get('depositAddress')!)?.state}\n`);
    const address = url.searchParams.get('depositAddress')!;
    const q = provider.quotes.get(address)!;
    if (q.state === 'PENDING_DEPOSIT' && /^[0-9a-f]{64}$/.test(address) && q.body.depositType === 'ORIGIN_CHAIN' && (await held(address)) >= BigInt(q.body.amount)) void settle(address);
    return send({ status: q.state, swapDetails: { nearTxHashes: q.near, destinationChainTxHashes: q.out_tx.map((hash) => ({ hash })), originChainTxHashes: q.state === 'PENDING_DEPOSIT' ? [] : [{ hash: `0x${'5'.repeat(64)}` }], amountOut: q.out.toString(), depositedAmount: q.body.amount } });
  }
  if (url.pathname === '/v0/quote') {
    provider.asked.push(input);
    const fee = (input.appFees ?? []).reduce((n: number, f: { fee: number }) => n + f.fee, 0);
    const units = BigInt(input.amount);
    const out = (units * BigInt(10_000 - fee)) / 10_000n;
    const onNear = input.depositType !== 'ORIGIN_CHAIN' || input.originAsset === PRIVATE_USDC_ASSET_ID;
    const address = onNear ? randomBytes(32).toString('hex') : `0x${randomBytes(20).toString('hex')}`;
    const min = input.originAsset === input.destinationAsset && fee === 0 ? out : (out * BigInt(10_000 - input.slippageTolerance)) / 10_000n;
    const dollars = (v: bigint) => (Number(v) / 1e6).toFixed(6);
    const deadline = input.depositType === 'CONFIDENTIAL_INTENTS' ? input.deadline : new Date(Date.parse(input.deadline)).toISOString();
    const quote = { ...(input.dry ? {} : { depositAddress: address }), amountIn: input.amount, amountInFormatted: dollars(units), amountInUsd: dollars(units), minAmountIn: input.amount, amountOut: out.toString(), amountOutFormatted: dollars(out), amountOutUsd: dollars(out), minAmountOut: min.toString(), deadline, timeWhenInactive: deadline, timeEstimate: 20 };
    const unsigned: any = { quote, quoteRequest: { ...input, appFees: input.appFees ?? [] }, signature: '', timestamp: new Date().toISOString(), correlationId: randomBytes(8).toString('hex') };
    unsigned.signature = `ed25519:${base58.encode(edSign(null, Buffer.from(quoteHash(unsigned)), quoteKey))}`;
    if (!input.dry) {
      provider.quotes.set(address, { body: input, out, state: 'PENDING_DEPOSIT', near: [], out_tx: [] });
      if (onNear && input.depositType === 'ORIGIN_CHAIN') await storage(address);
    }
    return send(unsigned);
  }
  if (url.pathname === '/v0/generate-intent') {
    const q = provider.quotes.get(input.depositAddress)!;
    const nonce = Buffer.alloc(32, 0x11);
    Buffer.from('5628f6c600e110f317', 'hex').copy(nonce, 0);
    randomBytes(15).copy(nonce, 17);
    const at = q.body.deadline;
    nonce.writeBigUInt64LE(BigInt(Date.parse(at)) * 1_000_000n, 9);
    return send({ intent: { standard: 'raw_ed25519', payload: JSON.stringify({ verifying_contract: 'intents.far', signer_id: input.signerId, deadline: at, nonce: nonce.toString('base64'), intents: [{ intent: 'transfer', receiver_id: input.depositAddress, tokens: { [confidentialImtAssetId(q.body.originAsset)]: q.body.amount } }] }) }, correlationId: 'c' });
  }
  if (url.pathname === '/v0/submit-intent') {
    const payload = JSON.parse((input.signedData ?? input.signedIntent ?? input.intent).payload);
    const address = payload.intents[0].receiver_id as string;
    const q = provider.quotes.get(address)!;
    provider.cash.set(payload.signer_id, (provider.cash.get(payload.signer_id) ?? 0n) - BigInt(q.body.amount));
    void settle(address);
    return send({ intentHash: `intent-${address.slice(0, 20)}`, correlationId: 'c' });
  }
  res.writeHead(404).end('{}');
}

const call = async (method: string, params: unknown) => {
  const r = (await (await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result?: any; error?: unknown };
  if (r.error) throw new Error(`${method} ${JSON.stringify(r.error).slice(0, 300)}`);
  return r.result;
};
const index = { next: 0, txs: [] as Array<{ hash: string; signer: string; height: number; text: string }> };
let scanning: Promise<void> | null = null;
async function scan(): Promise<void> {
  const head = Number((await sb.rpc.finalBlock()).height);
  for (; index.next <= head; index.next++) {
    const block = await call('block', { block_id: index.next }).catch(() => null);
    for (const c of (block?.chunks ?? []).filter((x: any) => x.height_included === index.next)) {
      const chunk = await call('chunk', { chunk_id: c.chunk_hash });
      for (const t of chunk.transactions) {
        const full = await call('EXPERIMENTAL_tx_status', { tx_hash: t.hash, sender_account_id: t.signer_id, wait_until: 'FINAL' });
        index.txs.push({ hash: t.hash, signer: t.signer_id, height: index.next, text: JSON.stringify([full.receipts, full.receipts_outcome]) });
      }
    }
  }
}
async function txIndex(req: any, res: any): Promise<void> {
  const input = await body(req);
  scanning ??= scan().finally(() => (scanning = null));
  await scanning;
  res.setHeader('content-type', 'application/json');
  if (req.url === '/v0/account') {
    const rows = index.txs.filter((t) => t.text.includes(input.account_id) && t.height <= (input.max_block_height ?? Infinity)).reverse();
    return void res.end(JSON.stringify({ account_txs: rows.map((t) => ({ transaction_hash: t.hash, tx_block_height: t.height, is_success: true })) }));
  }
  res.end(JSON.stringify({ transactions: index.txs.filter((t) => input.tx_hashes.includes(t.hash)).map((t) => ({ transaction: { hash: t.hash, signer_id: t.signer } })) }));
}

async function baseRpc(req: any, res: any): Promise<void> {
  const q = await body(req);
  const one = (x: any) => ({ jsonrpc: '2.0', id: x.id, result: x.method === 'eth_call' ? `0x${'0'.repeat(63)}1` : x.method === 'eth_chainId' ? '0x2105' : '0x1000000' });
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
}

const jwt = () => {
  const now = Math.floor(Date.now() / 1000);
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ uid: UID, sub: UID, user_id: UID, email: 'ama@example.com', email_verified: true, emailVerified: true, auth_time: now, authTime: now, iat: now, exp: now + 3600, secondFactor: null, provider: 'password', firebase: { sign_in_provider: 'password' } })}.s`;
};

beforeAll(async () => {
  if (!WEB) return;
  mkdirSync(SHOTS, { recursive: true });
  [{ db, redis }, sb] = await Promise.all([startInfra(), startSandbox()]);
  rpcUrl = (sb.rpc as unknown as { urls: string[] }).urls[0]!;
  await db.admin.query("select ops.use_network('mainnet')");
  const rootKey = PublicKey.from(await sb.root.publicKey());
  const ft = wasm('obiba_mock_ft');
  const hash = base58.encode(codeHash(ft));
  await call('sandbox_patch_state', { records: [
    { Account: { account_id: USDC, account: { amount: (100n * NEAR).toString(), locked: '0', code_hash: hash, storage_usage: 300_000, version: 'V1' } } },
    { Contract: { account_id: USDC, code: Buffer.from(ft).toString('base64') } },
    { AccessKey: { account_id: USDC, public_key: await token.publicKey(), access_key: { nonce: 0, permission: 'FullAccess' } } },
  ] });
  await until(async () => sb.rpc.viewAccount(USDC).then(() => true, () => false), 'the token account');
  const ftCall = (name: string, args: object, yocto: bigint) => actions.functionCall(name, args, 20_000_000_000_000n, yocto);
  await ok(sb.send(token, USDC, USDC, [
    ftCall('new', { owner_id: USDC, total_supply: '1000000000000000' }, 0n), ...[OUTSIDE, SOLVER, FEES, ME, KOFI].map((a) => ftCall('storage_deposit', { account_id: a }, NEAR / 100n)),
    ftCall('ft_transfer', { receiver_id: SOLVER, amount: '1000000000' }, 1n), ftCall('ft_transfer', { receiver_id: OUTSIDE, amount: '100000000' }, 1n),
  ]));
  const factory = new LocalSigner(seeds.factory, false);
  const relayer = new LocalSigner(seeds.relayer, false);
  await ok(sb.send(sb.root, sb.rootId, 'obiba.test.near', [actions.createAccount(), actions.transfer(50n * NEAR), actions.addFullAccessKey(PublicKey.from(await factory.publicKey()))]));
  await ok(sb.send(sb.root, sb.rootId, RELAY, [actions.createAccount(), actions.transfer(20n * NEAR), actions.addFullAccessKey(PublicKey.from(await relayer.publicKey()))]));
  await Promise.all([OUTSIDE, SOLVER, FEES].map((a) => ok(sb.send(sb.root, sb.rootId, a, [actions.createAccount(), actions.transfer(NEAR * 5n), actions.addFullAccessKey(rootKey)]))));

  const intentsPort = await listen(createHttp((q, r) => void oneClick(q, r).catch((e) => r.writeHead(500).end(JSON.stringify({ message: String(e) })))));
  const indexPort = await listen(createHttp((q, r) => void txIndex(q, r).catch(() => r.writeHead(500).end('{}'))));
  const basePort = await listen(createHttp((q, r) => void baseRpc(q, r)));
  const plain = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: any) => plain(typeof input === 'string' && input.startsWith(OFFICIAL) ? `http://127.0.0.1:${intentsPort}${input.slice(OFFICIAL.length)}` : input, init)) as typeof fetch;
  const at = (p: number) => `http://127.0.0.1:${p}`;
  const shared = { NEAR_NETWORK: 'mainnet', NEAR_RPC_URLS: rpcUrl, ONECLICK_BASE_URL: OFFICIAL, PAY_CONTRACT: `pay${SUFFIX}`, PASSKEY_ACCOUNTS: 'on' };
  api = await startApp(db, redis, {
    ...shared, USDC_CONTRACT: USDC, ACCOUNT_SUFFIX: SUFFIX, APP_ORIGIN: `https://${RP}`, CORS_ORIGINS: `https://${RP}`, JOURNEY_QUOTE_KEY: quotePublic, ONECLICK_FEE_RECIPIENT: FEES, ONECLICK_API_KEY: 'journey-test-key',
    NEAR_CONFIDENTIAL_EARN_ENABLED: 'true', BASE_RPC_PRIMARY_URL: at(basePort), BASE_RPC_SECONDARY_URL: at(basePort), BSC_RPC_URL: at(basePort), PERSISTED_OPERATIONS_FILE: join(WEB, '../persisted-operations.json'),
  });
  const real = new RpcNearChain(api.config) as any;
  for (const m of ['supportsRestrictedInvoices', 'finalBlockHeight', 'policy', 'passkeyPolicy', 'storageRegistered', 'accessKeyNonce', 'tokenBalance', 'payTokens']) (api.chain as any)[m] = real[m].bind(real);
  await api.app.listen(0, '127.0.0.1');

  const redisUrl = `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`;
  const pg = `${db.container.getHost()}:${db.container.getPort()}/obiba`;
  const tokens = JSON.stringify([{ token: USDC, decimals: 6, currency: 'USDC' }]);
  runtime = new WorkerRuntime(loadWorkerConfig({
    ...shared, NODE_ENV: 'test', DATABASE_URL: `postgres://worker_user:worker@${pg}`, REDIS_URL: redisUrl, FACTORY_ACCOUNT: 'obiba.test.near', RELAYER_ACCOUNT: RELAY, TOKENS: tokens, GUARDIAN_PUBLIC_KEY: await guardian.publicKey(), PASSKEY_RP_ID: RP,
    ACCOUNT_FUNDING_YOCTO: (10n ** 15n).toString(), DEVICE_ALLOWANCE_YOCTO: (NEAR / 4n).toString(), STORAGE_DEPOSIT_YOCTO: '12500000000000000000000', ACCOUNT_CODE_HASH: base58.encode(codeHash(wasm('obiba_account'))),
    GOVERNANCE_CONTRACT: 'gov.test.near', SECURITY_ALERT_EMAILS: 'alerts@example.com', SIGNER: 'local', INTENTS_TX_SENDER: SOLVER, FACTORY_SEED_HEX: seeds.factory, RELAYER_SEED_HEX: seeds.relayer, TX_INDEX_URL: at(indexPort), EVM_RPC_URLS: JSON.stringify(Object.fromEntries(['ethereum', 'base', 'arbitrum'].map((c) => [c, at(basePort)]))), LOG_LEVEL: process.env.OBIBA_LOG ?? 'fatal',
    RECOVERY_DESKS: process.env.OBIBA_DESKS,
  }));
  runtime.start();
  const ingestor = new Ingestor(createPool({ connectionString: `postgres://indexer_user:indexer@${pg}` }), sb.rpc, { tokens: JSON.parse(tokens), accountSuffix: SUFFIX, payContract: `pay${SUFFIX}`, treasury: FEES }, pino({ level: 'fatal' }));
  ingestRedis = new Redis(redisUrl, { maxRetriesPerRequest: null });
  ingestWorker = new Worker(INGEST_QUEUE, async (job) => {
    const { tx_hash, sender, deposit_id } = job.data as IngestJob;
    const r = await ingestor.ingest(tx_hash, sender, deposit_id);
    if (process.env.OBIBA_LOG) process.stdout.write(`INGEST ${new Date().toISOString()} ${tx_hash} ${sender} ${deposit_id ?? '-'} ${JSON.stringify(r)}\n`);
    if (r === 'pending') throw new Error('pending');
    return r;
  }, { connection: ingestRedis as unknown as ConnectionOptions });

  const dir = mkdtempSync(join(tmpdir(), 'obiba-tls-'));
  spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=obiba.test', '-keyout', join(dir, 'k'), '-out', join(dir, 'c')], { stdio: 'ignore' });
  const apiPort = port(api.app.getHttpServer());
  const edge = createServer({ key: readFileSync(join(dir, 'k')), cert: readFileSync(join(dir, 'c')) }, (q, r) => {
    const path = new URL(q.url!, 'https://x').pathname;
    if (path.startsWith('/graphql') || path.startsWith('/v1/')) {
      const up = forward({ host: '127.0.0.1', port: apiPort, path: q.url, method: q.method, headers: { ...q.headers, 'x-forwarded-for': '10.0.0.1, 10.0.0.2' } }, (a) => { r.writeHead(a.statusCode!, a.headers); a.pipe(r); });
      up.on('error', () => (r.headersSent ? r.destroy() : r.writeHead(502).end()));
      r.on('close', () => up.destroy());
      return void q.pipe(up);
    }
    let file = join(WEB, decodeURIComponent(path));
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file)) file = existsSync(`${file}.html`) ? `${file}.html` : join(WEB, '404.html');
    r.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  });
  edge.on('upgrade', (q, socket, headBytes) => {
    const up = forward({ host: '127.0.0.1', port: apiPort, path: q.url, method: 'GET', headers: { ...q.headers, 'x-forwarded-for': '10.0.0.1, 10.0.0.2' } });
    up.on('upgrade', (a, other, first) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(a.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
      if (first.length) socket.write(first);
      if (headBytes.length) other.write(headBytes);
      other.pipe(socket).pipe(other);
      other.on('error', () => socket.destroy());
      socket.on('error', () => other.destroy());
    });
    up.on('error', () => socket.destroy());
    up.end();
  });
  const edgePort = await listen(edge as unknown as Server);
  const { chromium } = createRequire(join(WEB, '../package.json'))('@playwright/test');
  browser = await chromium.launch({ args: [`--host-resolver-rules=MAP *.obiba.test:443 127.0.0.1:${edgePort}`, '--ignore-certificate-errors'] });
});

afterAll(async () => {
  await browser?.close();
  servers.forEach((s) => s.close());
  await ingestWorker?.close();
  ingestRedis?.disconnect();
  await runtime?.stop();
  await api?.close();
  await redis?.stop();
  await db?.stop();
  await sb?.stop();
});

async function account(uid: string, name: string, cose: Buffer, credentialId: string) {
  const id = `${name}${SUFFIX}`;
  await seedUser(db, uid, { handle: name });
  await db.admin.query("update identity.users set account_name = $2, display_name = $3, email = $2 || '@example.com', phone_e164 = $4, created_at = now() - interval '90 days' where uid = $1", [uid, name, name === 'ama' ? 'Ama Owusu' : 'Kofi Mensah', name === 'ama' ? '+233241234567' : '+233241234568']);
  await db.admin.query("begin; set local session_replication_role = replica; update identity.users set privacy_mode = 'confidential' where account_name = '" + name + "'; commit");
  const auth = new SoftAuthenticator(`https://${RP}`, RP);
  const passkey = passkeyApproval(cose, JSON.parse(auth.assert({ challenge: Buffer.alloc(32).toString('base64url') })).response).key;
  await ok(sb.send(new LocalSigner(seeds.factory, false), 'obiba.test.near', id, provisionActionsV2({
    passkey, guardianPublicKey: await guardian.publicKey(), deskPublicKeys: await Promise.all([1, 2].map((b) => new LocalSigner(Buffer.alloc(32, b).toString('hex'), false).publicKey())), payContract: `pay${SUFFIX}`, intentsContract: 'intents.near', governanceContract: 'gov.test.near',
    networkId: 'mainnet', rpId: RP, tokens: [{ token: USDC, decimals: 6 }], dailyLimitUsd: 100_000_000n, fundingYocto: NEAR, code: { wasm: wasm('obiba_account') },
  } as never)));
  const device = KeyPair.fromRandom('ed25519').getPublicKey().toString();
  await db.admin.query("insert into chain.accounts(account_id, uid, status, contract_version) values ($1, $2, 'active', 2)", [id, uid]);
  await db.admin.query("insert into identity.devices(uid, public_key, kind, initial, status) values ($1, $2, 'passkey', true, 'active')", [uid, device]);
  await db.admin.query("insert into identity.passkeys(uid, credential_id, public_key, device_public_key, prf_salt, wrapped_key, wrap_iv, status) values ($1, $2, $3, $4, $5, $6, $7, 'active')",
    [uid, credentialId, cose.toString('base64url'), device, randomBytes(32).toString('base64url'), randomBytes(48).toString('base64'), randomBytes(12).toString('base64')]);
  await seedKit(db, uid);
}

run('money goes in, moves, and goes out through the real screens', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const errors: string[] = [];
  const failed: string[] = [];
  const counts = new Map<string, Map<string, number>>();
  const times: number[] = [];
  let current = 'start';
  page.on('request', (r: any) => {
    if (!r.url().includes('/graphql')) return;
    const name = /"operationName":"(\w+)"/.exec(r.postData() ?? '')?.[1] ?? '?';
    const mine = counts.get(current) ?? new Map<string, number>();
    mine.set(name, (mine.get(name) ?? 0) + 1);
    counts.set(current, mine);
    times.push(Date.now());
  });
  page.on('pageerror', (e: Error) => errors.push(e.message));
  page.on('response', async (r: any) => { if (r.url().includes('/graphql')) { const t = await r.text().catch(() => ''); if (t.includes('"errors"')) failed.push(`${r.request().postData()?.slice(0, 120)} -> ${t.slice(0, 300)}`); } });
  await context.route(/^https:\/\/(?!app\.obiba\.test)/, async (route: any) => {
    const url = route.request().url() as string;
    const json = (v: unknown) => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(v) });
    if (url.includes('signInWithPassword')) return json({ localId: UID, email: 'ama@example.com', idToken: jwt(), refreshToken: 'r', expiresIn: '3600', registered: true });
    if (url.includes('accounts:lookup')) return json({ users: [{ localId: UID, email: 'ama@example.com', emailVerified: true, providerUserInfo: [{ providerId: 'password', email: 'ama@example.com', federatedId: 'ama@example.com', rawId: 'ama@example.com' }], validSince: '1', lastLoginAt: String(Date.now()), createdAt: '1700000000000' }] });
    if (url.includes('securetoken')) return json({ access_token: jwt(), id_token: jwt(), refresh_token: 'r', expires_in: '3600', token_type: 'Bearer', user_id: UID, project_id: 'obiba-test' });
    return route.abort();
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, hasPrf: true, automaticPresenceSimulation: true, isUserVerified: true } });
  page.setDefaultTimeout(12_000);
  let taps = 0;
  cdp.on('WebAuthn.credentialAsserted', () => taps++);
  let n = 0;
  const problems: string[] = [];
  const only = (process.env.OBIBA_ONLY ?? '').split(',').filter(Boolean);
  const shot = (name: string) => page.screenshot({ path: join(SHOTS, `${String(++n).padStart(2, '0')}-${name}.png`), fullPage: true });
  const step = async (name: string, fn: () => Promise<void>) => {
    if (problems.length || (only.length > 0 && name !== 'sign-in' && !only.includes(name))) return;
    current = name;
    const limits = await ingestRedis.keys('rl:graphql*');
    if (limits.length) await ingestRedis.del(...limits);
    const from = taps;
    const began = Date.now();
    try {
      await fn();
    } catch (e) {
      await shot(`${name}-stuck`);
      problems.push(`${name}: ${(e as Error).message.slice(0, 500)}\nURL ${page.url()}\nAPI ${failed.slice(-4).join('\n')}\nPAGE ${errors.join('|')}\n${(await page.locator('main').innerText()).slice(0, 900)}\n${(await page.getByRole('dialog').allInnerTexts()).join(' ').slice(0, 600)}`);
      process.stdout.write(`${name}: FAILED\n`);
      return;
    }
    await shot(name);
    process.stdout.write(`${name}: ${((Date.now() - began) / 1000).toFixed(1)}s, prompts ${taps - from}\n`);
  };

  await page.goto(`https://${RP}/sign-in`);
  const made = await page.evaluate(async () => {
    const g = globalThis as any;
    const c = await g.navigator.credentials.create({ publicKey: { rp: { id: g.location.hostname, name: 'Obiba' }, user: { id: new Uint8Array(16).fill(1), name: 'ama', displayName: 'Ama' }, challenge: new Uint8Array(32), pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey: 'required', userVerification: 'required' }, extensions: { prf: {} } } });
    return { id: c.id as string, data: [...new Uint8Array(c.response.getAuthenticatorData())] as number[] };
  });
  const data = Buffer.from(made.data);
  const keyAt = 55 + data.readUInt16BE(53);
  const coseEnd = data.indexOf(Buffer.from('225820', 'hex'), keyAt) + 3 + 32;
  await account(UID, 'ama', data.subarray(keyAt, coseEnd), made.id);
  const kofi = new SoftAuthenticator(`https://${RP}`, RP);
  await account(FRIEND, 'kofi', (kofi as unknown as { cose: Buffer }).cose, kofi.credentialId.toString('base64url'));
  const service = (uid: string) => db.admin.query("select coalesce(sum(b.posted), 0)::text as posted, coalesce(sum(b.held), 0)::text as held from ledger.accounts a join ledger.balances b on b.account_id = a.id where a.domain = 'REAL' and a.kind = 'WALLET' and a.ref = 'wallet:' || (select account_id from chain.accounts where uid = $1)", [uid]).then((r) => r.rows[0]);
  const agrees = async (acct: string, uid: string, units: bigint, what: string) => {
    let last = '';
    await until(async () => {
      const [chain, kept] = [await held(acct), await service(uid)];
      last = `chain ${chain}, records ${JSON.stringify(kept)}, wanted ${units}`;
      return chain === units && kept.posted === units.toString() && kept.held === '0';
    }, what).catch((e: Error) => { throw new Error(`${e.message}: ${last}`); });
  };

  await step('sign-in', async () => {
    await page.getByLabel('Email').fill('ama@example.com');
    await page.getByLabel('Password', { exact: true }).fill('long-enough-password-1');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('button', { name: 'Continue with passkey' }).click();
    await page.waitForURL(/\/home/, { timeout: 30_000 });
    await page.getByText('Your money').or(page.getByText('Accounts')).first().waitFor();
  });
  if (process.env.OBIBA_STOP === 'sign-in') return;

  const home = async (publicText: string, hiddenText?: string) => {
    await page.goto(`https://${RP}/home`);
    await page.getByRole('tab', { name: 'All accounts' }).click();
    await page.getByText(publicText, { exact: true }).first().waitFor();
    if (hiddenText) await page.getByText(hiddenText, { exact: true }).first().waitFor();
  };
  const choosePublic = async () => {
    await page.goto(`https://${RP}/receive`);
    await page.getByRole('tab', { name: 'From a wallet' }).waitFor();
    const change = page.getByText('Change', { exact: true });
    await change.waitFor();
    if (await page.getByRole('button', { name: 'Receive into: Confidential' }).isVisible()) {
      await change.click();
      await page.getByText('Public Personal 1').last().click();
    }
    await page.getByRole('tab', { name: 'From a wallet' }).click();
  };

  await step('direct deposit', async () => {
    await choosePublic();
    await page.getByText('Waiting for your deposit').waitFor();
    await pay(sb.root, OUTSIDE, ME, 20_000_000n);
    await page.getByText(/Deposit successful|Deposit received/).first().waitFor({ timeout: 30_000 });
    await shot('deposit-seen');
    await page.getByText('Deposit successful').first().waitFor({ timeout: 30_000 });
    await agrees(ME, UID, 20_000_000n, 'the deposit');
  });
  await step('home after deposit', () => home('$20.00'));

  await step('public to confidential', async () => {
    await page.goto(`https://${RP}/receive`);
    await page.goto(`https://${RP}/transfer`);
    await page.getByRole('button', { name: /Public to Confidential/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Amount', { exact: true }).fill('15');
    await dialog.getByRole('button', { name: 'Review' }).click();
    await shot('public-to-confidential-review');
    await dialog.getByRole('button', { name: 'Add $15.00' }).click();
    await page.getByText('Your money is here.').waitFor({ timeout: 45_000 });
    await agrees(ME, UID, 5_000_000n, 'the move in');
    expect([...provider.cash.values()]).toEqual([15_000_000n]);
  });
  await step('home after the move', () => home('$5.00', '$15.00'));

  await step('confidential to public', async () => {
    await page.goto(`https://${RP}/transfer`);
    await page.getByRole('button', { name: /Confidential to Public/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Amount', { exact: true }).fill('4');
    await dialog.getByRole('button', { name: 'Review' }).click();
    await shot('confidential-to-public-review');
    await dialog.getByRole('button', { name: 'Move $4.00' }).click();
    await page.getByText('Your money has arrived.').waitFor({ timeout: 45_000 });
    await agrees(ME, UID, 9_000_000n, 'the move out');
    expect([...provider.cash.values()]).toEqual([11_000_000n]);
  });

  await step('send to a person', async () => {
    await page.goto(`https://${RP}/send/obiba?to=kofi`);
    await page.getByRole('button', { name: /Kofi/ }).first().click();
    await page.getByLabel('Amount').first().fill('1');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /^Send \$1/ }).click();
    await agrees(KOFI, FRIEND, 1_000_000n, 'the payment received');
    await agrees(ME, UID, 8_000_000n, 'the payment sent');
  });

  await step('send to an outside wallet', async () => {
    const before = await held(OUTSIDE);
    await page.goto(`https://${RP}/send/wallet?to=${OUTSIDE}`);
    await page.getByRole('button', { name: new RegExp(OUTSIDE) }).first().click();
    await page.getByLabel('Amount').first().fill('2');
    await page.getByRole('button', { name: 'Continue' }).click();
    await shot('outside-review');
    await page.getByRole('button', { name: /^Send \$2/ }).click();
    await until(async () => (await held(OUTSIDE)) === before + 1_980_000n, 'the outside wallet to be paid less 1%');
    await page.getByText(/^(Completed|Complete|Sent|Delivered|Withdrawal complete|Arrived)/).first().waitFor({ timeout: 40_000 });
    await agrees(ME, UID, 6_000_000n, 'the outside payment');
  });

  await step('deposit from another network', async () => {
    await choosePublic();
    await page.goto(`https://${RP}/add/crypto?origin=USDC_BASE`);
    await page.getByRole('textbox').first().fill('10');
    await page.getByLabel(/Refund address/).fill('0x52908400098527886E0F7030069857D2E4169EE7');
    await page.waitForTimeout(2_000);
    await shot('cross-quote');
    const mine = await held(ME);
    await page.getByRole('button', { name: 'Review deposit' }).click();
    await page.getByRole('button', { name: 'Continue to authorize' }).waitFor();
    await shot('cross-review');
    await page.getByRole('button', { name: 'Continue to authorize' }).click();
    await until(async () => [...provider.quotes.values()].some((q) => q.body.originAsset.includes('base') && q.state === 'PENDING_DEPOSIT'), 'a deposit address', 12_000);
    await page.waitForTimeout(2_500);
    await shot('cross-address');
    const [address, quote] = [...provider.quotes].find(([, q]) => q.body.originAsset.includes('base'))!;
    quote.state = 'PROCESSING';
    await page.getByText('Deposit in progress').waitFor({ timeout: 30_000 });
    await shot('cross-processing');
    await settle(address);
    await page.getByText('USDC added to your balance').first().waitFor({ timeout: 40_000 });
    await agrees(ME, UID, mine + quote.out, 'the converted deposit');
  });

  await step('activity', async () => {
    await page.goto(`https://${RP}/activity`);
    await page.getByText('Added money').first().waitFor();
    await page.waitForTimeout(1_500);
    if (only.length > 0) return;
    const list = await page.locator('main').innerText();
    const times = (text: string) => list.split(text).length - 1;
    for (const line of ['+$20.00', '\u2212$15.00', '+$4.00', '\u2212$1.00', '\u2212$2.00', '+$10.00']) expect([line, times(line)]).toEqual([line, 1]);
    expect(list.match(/[+\u2212]\$/g)).toHaveLength(6);
    expect(list).not.toMatch(/chain transfer|intents|1click|solver/i);
  });
  for (const q of [
    'select id, status, provider_status, tx_hashes, credited_event, check_failures, last_error, next_check_at, updated_at from ops.deposits',
    'select * from ops.deposit_settlements',
    'select tx_hash, from_account, to_account, amount, block_height from chain.events order by block_height',
  ]) process.stdout.write(`DB ${JSON.stringify((await db.admin.query(q)).rows)}\n`);
  process.stdout.write(`ACTIVITY\n${(await page.locator('main').innerText()).slice(0, 2500)}\n`);
  for (const [k, v] of counts) process.stdout.write(`REQUESTS ${k}: ${[...v.values()].reduce((a, b) => a + b, 0)} ${[...v].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([n, c]) => `${n}:${c}`).join(' ')}\n`);
  process.stdout.write(`BUSIEST MINUTE ${Math.max(...times.map((t) => times.filter((x) => x >= t && x < t + 60_000).length))}\n`);
  if (failed.length) process.stdout.write(`API ERRORS\n${[...new Set(failed)].join('\n').slice(0, 3000)}\n`);
  if (problems.length) throw new Error(problems.join('\n\n=====\n\n'));
  expect(errors).toEqual([]);
  void ed25519KeyString;
});
