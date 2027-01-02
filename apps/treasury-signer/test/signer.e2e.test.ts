import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { Server } from 'node:http';
import { base58 } from '@scure/base';
import { Pool } from 'pg';
import {
  intentsPayoutTree,
  orderDigest,
  type IntentsPayoutLine,
  type TreasuryOrder,
} from '@obiba/domain';
import {
  confidentialImtAssetId,
  deriveEd25519SignerId,
  INTENTS_FAR_SALT_HEX,
  INTENTS_NEAR_SALT_HEX,
  MAX_QUOTE_DEADLINE_EXTENSION_MS,
  ONECLICK_OFFICIAL_URL,
  ONECLICK_QUOTE_KEY,
  quoteHash,
  TIDEPOOL_QUOTE_KEY,
  TIDEPOOL_URL,
  verifyEd25519Signature,
  type OneClickStatus,
  type QuoteRequest,
  type QuoteResponse,
} from '@obiba/intents';
import { nativePostgres, type Server as Db } from '../../../packages/db/test/harness';
import { RpcError } from '@obiba/near';
import { LiveSignerChain, type ChainOrderView, type SignerChain } from '../src/chain';
import { loadSignerConfig } from '../src/config';
import { SignerKeys } from '../src/keys';
import { signerServer } from '../src/server';
import { TreasurySignerService } from '../src/signer';
import type { QuoteStatusReader } from '../src/status';
import { prepare } from '../src/store';

jest.setTimeout(60_000);

const NETWORK = 'testnet';
const TREASURY = 'treasury.obiba.testnet';
const TOKEN = 'usdc.obiba.testnet';
const ORIGIN_ASSET = `nep141:${TOKEN}`;
const TOKEN_IMT = confidentialImtAssetId(ORIGIN_ASSET);
const BEARER = 't'.repeat(40);
const BUSINESS = '11'.repeat(16);
const ORDER_ID = '22'.repeat(16);
const SALT = '33'.repeat(32);

class QuoteSigner {
  private readonly pair = generateKeyPairSync('ed25519');
  readonly publicKey: string;

  constructor() {
    const raw = this.pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    this.publicKey = `ed25519:${base58.encode(raw)}`;
  }

  signQuote(req: QuoteRequest, quoteOverrides: Record<string, string | number | undefined> = {}): QuoteResponse {
    const res = {
      quote: {
        depositAddress: `${randomBytes(32).toString('hex')}`,
        amountIn: req.amount,
        minAmountIn: req.amount,
        amountOut: req.amount,
        minAmountOut: req.amount,
        deadline: new Date(Date.parse(req.deadline) + MAX_QUOTE_DEADLINE_EXTENSION_MS).toISOString(),
        ...quoteOverrides,
      },
      quoteRequest: { depositMode: 'SIMPLE', ...req },
      signature: '',
      timestamp: new Date(clock).toISOString(),
    } as unknown as QuoteResponse;
    const hash = quoteHash(res as never);
    res.signature = `ed25519:${base58.encode(sign(null, Buffer.from(hash), this.pair.privateKey))}`;
    return res;
  }
}

function makeNonce(saltHex: string, deadlineIso: string): string {
  const b = Buffer.alloc(32);
  Buffer.from('5628f6c6', 'hex').copy(b, 0);
  b[4] = 0;
  Buffer.from(saltHex, 'hex').copy(b, 5);
  b.writeBigUInt64LE(BigInt(Date.parse(deadlineIso)) * 1_000_000n, 9);
  randomBytes(15).copy(b, 17);
  return b.toString('base64');
}

function makeTransferPayload(args: {
  verifyingContract: 'intents.near' | 'intents.far';
  saltHex: string;
  signerId: string;
  deadline: string;
  receiverId: string;
  tokenId: string;
  amount: string;
}): string {
  return JSON.stringify({
    verifying_contract: args.verifyingContract,
    signer_id: args.signerId,
    deadline: args.deadline,
    nonce: makeNonce(args.saltHex, args.deadline),
    intents: [{ intent: 'transfer', receiver_id: args.receiverId, tokens: { [args.tokenId]: args.amount } }],
  });
}

class FakeChain implements SignerChain {
  orders = new Map<string, ChainOrderView>();
  down = false;
  halted = false;
  pauseUnreadable = false;

  async paused(): Promise<boolean> {
    if (this.pauseUnreadable) throw new Error('rpc down');
    return this.halted;
  }

  async order(business: string, orderId: string): Promise<ChainOrderView | null> {
    if (this.down) throw new Error('rpc down');
    return this.orders.get(`${business}:${orderId}`) ?? null;
  }
}

class FakeStatuses implements QuoteStatusReader {
  map = new Map<string, OneClickStatus>();
  down = false;

  async status(depositAddress: string): Promise<OneClickStatus> {
    if (this.down) throw new Error('1click down');
    return this.map.get(depositAddress) ?? { status: 'PENDING_DEPOSIT' };
  }
}

let clock = Date.parse('2026-12-30T14:00:00.000Z');
let db: Db;
let pool: Pool;
let server: Server;
let baseUrl: string;
let keys: SignerKeys;
let quoteSigner: QuoteSigner;
let chain: FakeChain;
let statuses: FakeStatuses;

function makeOrder(lines: IntentsPayoutLine[], opts: { orderId?: string; total?: string; maxRuns?: number; salt?: string } = {}): {
  order: TreasuryOrder;
  salt: string;
  accounts: string[];
} {
  const orderId = opts.orderId ?? ORDER_ID;
  const salt = opts.salt ?? SALT;
  const maxRuns = opts.maxRuns ?? 2;
  const accounts = keys.accounts(BUSINESS, orderId, maxRuns);
  const tree = intentsPayoutTree(lines, salt);
  const nowNs = BigInt(clock) * 1_000_000n;
  const order: TreasuryOrder = {
    order_id: orderId,
    token: TOKEN,
    root: tree.root,
    line_count: 1,
    total: opts.total ?? tree.total,
    route: 'intents',
    accounts,
    first_at_ns: nowNs.toString(),
    min_interval_ns: (24n * 3600n * 1_000_000_000n).toString(),
    max_runs: maxRuns,
    end_at_ns: (nowNs + 30n * 24n * 3600n * 1_000_000_000n).toString(),
    policy_version: 1,
  };
  return { order, salt, accounts };
}

function setChainOrder(business: string, order: TreasuryOrder, view: Partial<ChainOrderView> = {}) {
  const digest = orderDigest(NETWORK, TREASURY, business, order).toString('hex');
  chain.orders.set(`${business}:${order.order_id}`, {
    digest,
    state: 'active',
    runs: 1,
    next_at_ns: order.first_at_ns,
    run: { number: 0, remaining: '0', inflight: 0, paid: '00' },
    ...view,
  });
}

const payroll: IntentsPayoutLine[] = [
  { recipientType: 'CONFIDENTIAL_INTENTS', destinationAsset: ORIGIN_ASSET, recipient: 'aa'.repeat(32), amount: '1000000', confidentiality: 'basic' },
  { recipientType: 'DESTINATION_CHAIN', destinationAsset: ORIGIN_ASSET, recipient: 'worker.testnet', amount: '2000000' },
];

function buildShield(order: TreasuryOrder, salt: string, run = 0, overrides: Partial<QuoteRequest> = {}, quoteOver: Record<string, string | number | undefined> = {}, lines = payroll) {
  const deadline = new Date(clock + 600_000).toISOString();
  const account = order.accounts[run]!;
  const quote = quoteSigner.signQuote(
    {
      dry: false,
      swapType: 'EXACT_INPUT',
      slippageTolerance: 0,
      originAsset: ORIGIN_ASSET,
      depositType: 'INTENTS',
      destinationAsset: ORIGIN_ASSET,
      amount: order.total,
      refundTo: account,
      refundType: 'INTENTS',
      recipient: account,
      recipientType: 'CONFIDENTIAL_INTENTS',
      confidentiality: 'basic',
      deadline,
      ...overrides,
    },
    quoteOver,
  );
  const payload = makeTransferPayload({
    verifyingContract: 'intents.near',
    saltHex: INTENTS_NEAR_SALT_HEX,
    signerId: account,
    deadline: String(quote.quote.deadline),
    receiverId: String(quote.quote.depositAddress),
    tokenId: ORIGIN_ASSET,
    amount: order.total,
  });
  return { business: BUSINESS, order, salt, lines, run, quote, payload };
}

async function req(method: 'GET' | 'POST', path: string, body?: unknown, token = BEARER) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  db = await nativePostgres();
  pool = new Pool({ connectionString: db.getConnectionUri() });
  await prepare(pool);
  keys = new SignerKeys(randomBytes(32), NETWORK, TREASURY);
  quoteSigner = new QuoteSigner();
  chain = new FakeChain();
  statuses = new FakeStatuses();
  const service = new TreasurySignerService(pool, keys, chain, statuses, {
    networkId: NETWORK,
    treasury: TREASURY,
    quoteKey: quoteSigner.publicKey,
    allowedTokens: new Set([TOKEN]),
    maxLineFeeUnits: 50_000n,
    maxReturnFeeUnits: 50_000n,
    maxShieldFeeUnits: 0n,
    maxConfidentialLossUnits: 0n,
    maxSlippageBps: 100,
    maxQuoteDeadlineMs: 60 * 60_000,
    now: () => clock,
  });
  server = signerServer(service, { token: BEARER });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  server?.close();
  await pool?.end();
  await db?.stop();
});

beforeEach(async () => {
  clock = Date.parse('2026-12-30T14:00:00.000Z');
  chain.orders.clear();
  chain.down = false;
  chain.halted = false;
  chain.pauseUnreadable = false;
  statuses.map.clear();
  statuses.down = false;
  await pool.query('delete from signed_intents');
});

describe('config validation', () => {
  const base = {
    NODE_ENV: 'production',
    SIGNER_TOKEN: 's'.repeat(40),
    SIGNER_SEED_FILE: '/tmp/seed',
    DATABASE_URL: 'postgres://localhost/db',
    NEAR_NETWORK: 'mainnet',
    NEAR_RPC_URLS: 'https://rpc.mainnet.near.org',
    TREASURY_CONTRACT: 'treasury.obibajk.near',
    ALLOWED_TOKENS: '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1',
    ONECLICK_BASE_URL: ONECLICK_OFFICIAL_URL,
    ONECLICK_QUOTE_KEY,
  };

  it('accepts valid mainnet configuration', () => {
    const cfg = loadSignerConfig(base);
    expect(cfg.NEAR_NETWORK).toBe('mainnet');
  });

  it('rejects mainnet outside production, with Tidepool, or with testnet accounts', () => {
    expect(() => loadSignerConfig({ ...base, NODE_ENV: 'development' })).toThrow();
    expect(() => loadSignerConfig({ ...base, ONECLICK_BASE_URL: TIDEPOOL_URL, ONECLICK_QUOTE_KEY: TIDEPOOL_QUOTE_KEY })).toThrow();
    expect(() => loadSignerConfig({ ...base, ONECLICK_QUOTE_KEY: TIDEPOOL_QUOTE_KEY })).toThrow();
    expect(() => loadSignerConfig({ ...base, TREASURY_CONTRACT: 'treasury.testnet' })).toThrow();
    expect(() => loadSignerConfig({ ...base, ALLOWED_TOKENS: 'usdc.testnet' })).toThrow();
  });

  it('rejects Tidepool without its key on testnet', () => {
    expect(() =>
      loadSignerConfig({
        ...base,
        NEAR_NETWORK: 'testnet',
        TREASURY_CONTRACT: 'treasury.obiba.testnet',
        ALLOWED_TOKENS: 'usdc.obiba.testnet',
        ONECLICK_BASE_URL: TIDEPOOL_URL,
        ONECLICK_QUOTE_KEY,
      }),
    ).toThrow();
  });
});

describe('keys and HTTP auth', () => {
  it('derives distinct deterministic implicit accounts per run and order', () => {
    const a1 = keys.accounts(BUSINESS, ORDER_ID, 3);
    const a2 = keys.accounts(BUSINESS, ORDER_ID, 3);
    expect(a1).toEqual(a2);
    expect(new Set(a1).size).toBe(3);
    for (const acc of a1) expect(acc).toMatch(/^[0-9a-f]{64}$/);
    const otherOrder = keys.accounts(BUSINESS, '44'.repeat(16), 1)[0]!;
    const otherNetwork = new SignerKeys(randomBytes(32), 'mainnet', TREASURY).accounts(BUSINESS, ORDER_ID, 1)[0]!;
    expect(otherOrder).not.toBe(a1[0]);
    expect(otherNetwork).not.toBe(a1[0]);
    expect(deriveEd25519SignerId(keys.runKey(BUSINESS, ORDER_ID, 0).publicKey)).toBe(a1[0]);
  });

  it('keeps /healthz open and authenticates /v1/*', async () => {
    expect((await req('GET', '/healthz', undefined, '')).status).toBe(200);
    expect((await req('GET', '/v1/identity', undefined, '')).status).toBe(404);
    expect((await req('GET', '/v1/identity', undefined, 'wrong')).status).toBe(404);
    const id = await req('GET', '/v1/identity');
    expect(id.status).toBe(200);
    expect(id.body.treasury).toBe(TREASURY);
  });
});

describe('auth signing', () => {
  it('signs only empty intents.near auth payloads within 5 minutes', async () => {
    const account = keys.runKey(BUSINESS, ORDER_ID, 0).accountId;
    const deadline = new Date(clock + 60_000).toISOString();
    const valid = JSON.stringify({
      verifying_contract: 'intents.near',
      signer_id: account,
      deadline,
      nonce: makeNonce(INTENTS_NEAR_SALT_HEX, deadline),
      intents: [],
    });
    const ok = await req('POST', '/v1/sign/auth', { business: BUSINESS, orderId: ORDER_ID, run: 0, payload: valid });
    expect(ok.status).toBe(200);
    const signedData = ok.body.signedData as { public_key: string; signature: string; payload: string };
    expect(verifyEd25519Signature(signedData.public_key, signedData.payload, signedData.signature)).toBe(true);

    const nonEmpty = JSON.stringify({ ...JSON.parse(valid), intents: [{ intent: 'transfer' }] });
    expect((await req('POST', '/v1/sign/auth', { business: BUSINESS, orderId: ORDER_ID, run: 0, payload: nonEmpty })).status).toBe(400);
    const far = new Date(clock + 10 * 60_000).toISOString();
    const tooFar = JSON.stringify({ ...JSON.parse(valid), deadline: far, nonce: makeNonce(INTENTS_NEAR_SALT_HEX, far) });
    expect((await req('POST', '/v1/sign/auth', { business: BUSINESS, orderId: ORDER_ID, run: 0, payload: tooFar })).status).toBe(400);
    const wrongSalt = JSON.stringify({ ...JSON.parse(valid), nonce: makeNonce(INTENTS_FAR_SALT_HEX, deadline) });
    expect((await req('POST', '/v1/sign/auth', { business: BUSINESS, orderId: ORDER_ID, run: 0, payload: wrongSalt })).status).toBe(400);
  });
});

describe('chain reader', () => {
  const reader = (err: unknown) => new LiveSignerChain({ view: async () => Promise.reject(err) } as never, TREASURY);

  it('tells a missing order from an unreachable chain', async () => {
    const missing = new RpcError('QUERY_ERROR', 'handler', 'wasm execution failed: Smart contract panicked: ERR_UNKNOWN_ORDER');
    await expect(reader(missing).order(BUSINESS, ORDER_ID)).resolves.toBeNull();
    const down = new RpcError('rpc status 502', 'transport');
    await expect(reader(down).order(BUSINESS, ORDER_ID)).rejects.toBe(down);
  });
});

describe('contract-wide pause reader', () => {
  it('counts anything except a clear false as paused', async () => {
    const calls: unknown[][] = [];
    const reader = (value: unknown) => new LiveSignerChain({ view: async (...args: unknown[]) => (calls.push(args), value) } as never, TREASURY);
    await expect(reader(false).paused()).resolves.toBe(false);
    await expect(reader(true).paused()).resolves.toBe(true);
    await expect(reader(null).paused()).resolves.toBe(true);
    expect(calls[0]).toEqual([TREASURY, 'is_paused', {}]);
  });
});

describe('shield signing', () => {
  const lines = payroll;

  it('signs valid shield, caches identical retry, and enforces chain and quote rules', async () => {
    const { order, salt } = makeOrder(lines, { total: '3010000' });
    setChainOrder(BUSINESS, order);

    const body = buildShield(order, salt);
    const first = await req('POST', '/v1/sign/shield', body);
    expect(first.status).toBe(200);
    expect(first.body.reused).toBe(false);
    const sd = first.body.signedData as { public_key: string; signature: string; payload: string };
    expect(verifyEd25519Signature(sd.public_key, sd.payload, sd.signature)).toBe(true);

    const retry = await req('POST', '/v1/sign/shield', body);
    expect(retry.status).toBe(200);
    expect(retry.body.reused).toBe(true);
    expect((retry.body.signedData as { signature: string }).signature).toBe(sd.signature);

    const second = buildShield(order, salt);
    expect((await req('POST', '/v1/sign/shield', second)).status).toBe(409);

    statuses.down = true;
    expect((await req('POST', '/v1/sign/shield', second)).status).toBe(503);
    statuses.down = false;

    statuses.map.set(String(body.quote.quote.depositAddress), { status: 'PROCESSING' });
    expect((await req('POST', '/v1/sign/shield', second)).status).toBe(409);

    statuses.map.set(String(body.quote.quote.depositAddress), { status: 'SUCCESS' });
    expect((await req('POST', '/v1/sign/shield', second)).status).toBe(409);

    statuses.map.set(String(body.quote.quote.depositAddress), { status: 'PENDING_DEPOSIT' });
    clock += 601_000;
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt))).status).toBe(409);
    clock += MAX_QUOTE_DEADLINE_EXTENSION_MS;
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt))).status).toBe(409);
    clock += 15 * 60_000;
    const third = buildShield(order, salt);
    const afterExpiry = await req('POST', '/v1/sign/shield', third);
    expect(afterExpiry.status).toBe(200);

    statuses.map.set(String(third.quote.quote.depositAddress), { status: 'REFUNDED' });
    const afterRefund = await req('POST', '/v1/sign/shield', buildShield(order, salt));
    expect(afterRefund.status).toBe(200);
  });

  it('rejects tampered order, paused state, unfunded run, bad fee, or appFees', async () => {
    const { order, salt } = makeOrder(lines, { total: '3010000' });
    setChainOrder(BUSINESS, order);

    expect((await req('POST', '/v1/sign/shield', buildShield({ ...order, total: '3010001' }, salt))).status).toBe(409);
    expect((await req('POST', '/v1/sign/shield', buildShield(order, '99'.repeat(32)))).status).toBe(400);
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt, 0, { appFees: [{ recipient: 'evil.near', fee: 10 }] }))).status).toBe(400);
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt, 0, { customRecipientMsg: 'hi' }))).status).toBe(400);
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt, 0, {}, { minAmountOut: '3009999' }))).status).toBe(409);

    const ambiguous = buildShield(order, salt);
    const doubled = ambiguous.payload.replace('"signer_id"', '"signer_id":"someone.near","signer_id"');
    expect(JSON.parse(doubled)).toEqual(JSON.parse(ambiguous.payload));
    expect((await req('POST', '/v1/sign/shield', { ...ambiguous, payload: doubled })).body.error).toBe('bad_payload');

    const tooLong = new Date(clock + 600_000 + MAX_QUOTE_DEADLINE_EXTENSION_MS + 1_000).toISOString();
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt, 0, {}, { deadline: tooLong }))).body.error).toBe('bad_quote');
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt, 0, { depositMode: 'MEMO' }))).body.error).toBe('bad_quote');

    setChainOrder(BUSINESS, order, { state: 'paused' });
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt))).status).toBe(409);

    setChainOrder(BUSINESS, order, { run: { number: 0, remaining: '3010000', inflight: 0, paid: '00' } });
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt))).status).toBe(409);

    setChainOrder(BUSINESS, order, { run: { number: 0, remaining: '0', inflight: 1, paid: '00' } });
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt))).status).toBe(409);
  });
});

describe('line and return signing', () => {
  const lines = payroll;

  function buildLine(order: TreasuryOrder, salt: string, index: number, amountIn?: string, overrides: Partial<QuoteRequest> = {}, quoteOver: Record<string, string | number | undefined> = {}, list = lines) {
    const line = list[index]!;
    const account = order.accounts[0]!;
    const deadline = new Date(clock + 600_000).toISOString();
    const isConf = line.recipientType === 'CONFIDENTIAL_INTENTS';
    const inputAmt = amountIn ?? line.amount;
    const quote = quoteSigner.signQuote(
      {
        dry: false,
        swapType: isConf ? 'EXACT_INPUT' : 'EXACT_OUTPUT',
        slippageTolerance: isConf ? 0 : 50,
        originAsset: ORIGIN_ASSET,
        depositType: 'CONFIDENTIAL_INTENTS',
        destinationAsset: line.destinationAsset,
        amount: line.amount,
        refundTo: account,
        refundType: 'CONFIDENTIAL_INTENTS',
        recipient: line.recipient,
        recipientType: line.recipientType,
        confidentiality: line.confidentiality ?? 'basic',
        deadline,
        ...overrides,
      },
      {
        amountIn: inputAmt,
        minAmountIn: inputAmt,
        amountOut: line.amount,
        minAmountOut: line.amount,
        ...quoteOver,
      },
    );
    const payload = makeTransferPayload({
      verifyingContract: 'intents.far',
      saltHex: INTENTS_FAR_SALT_HEX,
      signerId: account,
      deadline: String(quote.quote.deadline),
      receiverId: String(quote.quote.depositAddress),
      tokenId: TOKEN_IMT,
      amount: inputAmt,
    });
    return { business: BUSINESS, order, salt, lines: list, run: 0, index, quote, payload };
  }

  function buildReturn(order: TreasuryOrder, salt: string, amount: string, amountOut: string, overrides: Partial<QuoteRequest> = {}) {
    const account = order.accounts[0]!;
    const deadline = new Date(clock + 600_000).toISOString();
    const quote = quoteSigner.signQuote(
      {
        dry: false,
        swapType: 'EXACT_INPUT',
        slippageTolerance: 50,
        originAsset: ORIGIN_ASSET,
        depositType: 'CONFIDENTIAL_INTENTS',
        destinationAsset: ORIGIN_ASSET,
        amount,
        refundTo: account,
        refundType: 'CONFIDENTIAL_INTENTS',
        recipient: TREASURY,
        recipientType: 'DESTINATION_CHAIN',
        confidentiality: 'basic',
        customRecipientMsg: `business:${BUSINESS}`,
        deadline,
        ...overrides,
      },
      { amountIn: amount, minAmountIn: amount, amountOut, minAmountOut: amountOut },
    );
    const payload = makeTransferPayload({
      verifyingContract: 'intents.far',
      saltHex: INTENTS_FAR_SALT_HEX,
      signerId: account,
      deadline: String(quote.quote.deadline),
      receiverId: String(quote.quote.depositAddress),
      tokenId: TOKEN_IMT,
      amount,
    });
    return { business: BUSINESS, order, salt, lines, run: 0, amount, quote, payload };
  }

  it('pays confidential and exact-output lines, enforces once-only and budget, and returns change', async () => {
    const { order, salt } = makeOrder(lines, { total: '3010000' });
    setChainOrder(BUSINESS, order);
    const loggedBefore = Number((await req('GET', '/v1/log')).body.seq);

    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 0, '1000000', { recipient: 'bb'.repeat(32) }))).status).toBe(400);
    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 0, '1000000', { confidentiality: 'advanced' }))).status).toBe(400);
    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 0, '1000000', { swapType: 'EXACT_OUTPUT' }))).status).toBe(400);
    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 1, '2060000'))).status).toBe(409);
    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 1, '2003064', {}, { minAmountOut: '1999999' }))).status).toBe(400);

    const l0 = await req('POST', '/v1/sign/line', buildLine(order, salt, 0));
    expect(l0.status).toBe(200);
    const l1 = await req('POST', '/v1/sign/line', buildLine(order, salt, 1, '2003064'));
    expect(l1.status).toBe(200);

    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 0))).status).toBe(409);

    expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, '6937', '3873'))).status).toBe(409);
    expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, '6936', '3872', { recipient: 'attacker.testnet' }))).status).toBe(400);
    expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, '6936', '3872', { customRecipientMsg: `business:${'ff'.repeat(16)}` }))).status).toBe(400);

    const ret = buildReturn(order, salt, '5000', '1936');
    expect((await req('POST', '/v1/sign/return', ret)).status).toBe(200);
    expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, '1936', '1000'))).status).toBe(409);

    statuses.map.set(String(ret.quote.quote.depositAddress), { status: 'SUCCESS' });
    setChainOrder(BUSINESS, order, { state: 'cancelled', run: null, runs: 1 });
    expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, '1936', '1000'))).status).toBe(200);
    expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, '1', '1'))).status).toBe(409);

    const log = await req('GET', '/v1/log');
    expect(log.status).toBe(200);
    expect(log.body.brokenAt).toBeNull();
    expect(Number(log.body.seq) - loggedBefore).toBe(4);

    const entries = await pool.query<{ detail: Record<string, string> }>('select detail from log order by seq');
    for (const row of entries.rows) {
      const text = JSON.stringify(row.detail);
      expect(text).not.toContain('worker.testnet');
      expect(text).not.toContain('2003064');
      expect(text).not.toContain('aa'.repeat(32));
    }

    await expect(pool.query('delete from log')).rejects.toThrow();
  });

  it('returns the money of a refunded line, and never of one still in flight', async () => {
    const { order, salt } = makeOrder(lines);
    setChainOrder(BUSINESS, order);
    const line = buildLine(order, salt, 0);
    expect((await req('POST', '/v1/sign/line', line)).status).toBe(200);
    const all = String(BigInt(order.total));
    const out = String(BigInt(order.total) - 3064n);
    const address = String(line.quote.quote.depositAddress);
    for (const status of ['PENDING_DEPOSIT', 'PROCESSING', 'SUCCESS']) {
      statuses.map.set(address, { status });
      expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, all, out))).body.error).toBe('budget_exceeded');
    }
    statuses.map.set(address, { status: 'REFUNDED' });
    expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, all, out))).status).toBe(200);
  });

  it('signs no money movement while the treasury is paused, and resumes after', async () => {
    const { order, salt } = makeOrder(lines, { total: '3010000' });
    setChainOrder(BUSINESS, order);
    const shield = buildShield(order, salt);
    const line = buildLine(order, salt, 0);
    const back = buildReturn(order, salt, '5000', '1936');
    expect((await req('POST', '/v1/sign/line', line)).status).toBe(200);
    const all = [['shield', shield], ['line', line], ['line', buildLine(order, salt, 1, '2003064')], ['return', back]] as const;

    chain.halted = true;
    for (const [kind, body] of all) {
      const r = await req('POST', `/v1/sign/${kind}`, body);
      expect([r.status, r.body.error]).toEqual([409, 'treasury_paused']);
    }
    chain.halted = false;
    chain.pauseUnreadable = true;
    for (const [kind, body] of all) expect((await req('POST', `/v1/sign/${kind}`, body)).status).toBe(503);
    expect((await pool.query('select 1 from signed_intents')).rowCount).toBe(1);

    chain.pauseUnreadable = false;
    for (const [kind, body] of all) expect((await req('POST', `/v1/sign/${kind}`, body)).status).toBe(200);
  });

  it('recovers a funded run after the order is cancelled, but pays nobody', async () => {
    const { order, salt } = makeOrder(lines, { total: '3010000' });
    setChainOrder(BUSINESS, order, { state: 'cancelled', run: null, runs: 1 });
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt, 0, {}, {}, lines))).status).toBe(200);
    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 0))).body.error).toBe('order_not_active');
    expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, '3010000', '3006936'))).status).toBe(200);
  });

  it('returns change after the order is removed from chain only for a run it shielded', async () => {
    const { order, salt } = makeOrder(lines, { total: '3010000' });
    expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, '5000', '1936'))).body.error).toBe('chain_mismatch');
    setChainOrder(BUSINESS, order);
    expect((await req('POST', '/v1/sign/shield', buildShield(order, salt, 0, {}, {}, lines))).status).toBe(200);
    chain.orders.clear();
    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 0))).body.error).toBe('chain_mismatch');
    expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, '5000', '1936'))).status).toBe(200);
  });

  it('keeps paying lines after anyone closes the funded run', async () => {
    const { order, salt } = makeOrder(lines, { total: '3010000' });
    setChainOrder(BUSINESS, order, { run: null, runs: 1 });
    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 0))).status).toBe(200);
    setChainOrder(BUSINESS, order, { run: null, runs: 0 });
    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 1, '2003064'))).body.error).toBe('run_not_funded');
  });

  it('never counts one deposit address as two payments', async () => {
    const twins: IntentsPayoutLine[] = [lines[0]!, lines[0]!];
    const { order, salt } = makeOrder(twins);
    setChainOrder(BUSINESS, order);
    const first = buildLine(order, salt, 0, undefined, {}, {}, twins);
    expect((await req('POST', '/v1/sign/line', first)).status).toBe(200);
    expect((await req('POST', '/v1/sign/line', { ...first, index: 1 })).body.error).toBe('already_signed');
    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 1, undefined, {}, {}, twins))).status).toBe(200);
  });

  it('pays an exact amount in a token with other decimals', async () => {
    const asset = 'nep141:bnb-usdc.omdep.near';
    const mixed: IntentsPayoutLine[] = [lines[0]!, { recipientType: 'DESTINATION_CHAIN', destinationAsset: asset, recipient: `0x${'ab'.repeat(20)}`, amount: '2000000000000000000' }];
    const { order, salt } = makeOrder(mixed, { total: '3010000' });
    setChainOrder(BUSINESS, order);
    expect((await req('POST', '/v1/sign/line', buildLine(order, salt, 1, '2004000', {}, {}, mixed))).status).toBe(200);
    const short = makeOrder(mixed, { total: '999999' });
    setChainOrder(BUSINESS, short.order);
    expect((await req('POST', '/v1/sign/line', buildLine(short.order, salt, 0, undefined, {}, {}, mixed))).body.error).toBe('bad_payroll');
  });

  it('accepts the largest payroll the order format allows', async () => {
    const many = Array.from({ length: 1024 }, (): IntentsPayoutLine => ({
      recipientType: 'CONFIDENTIAL_INTENTS',
      destinationAsset: 'nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1',
      recipient: randomBytes(32).toString('hex'),
      amount: '1000000',
      confidentiality: 'advanced',
    }));
    many[0] = lines[0]!;
    const { order, salt } = makeOrder(many);
    setChainOrder(BUSINESS, order);
    const body = buildLine(order, salt, 0, undefined, {}, {}, many);
    expect(JSON.stringify(body).length).toBeGreaterThan(262_144);
    expect((await req('POST', '/v1/sign/line', body)).status).toBe(200);
  });

  it('refuses return for an unopened future run', async () => {
    const { order, salt } = makeOrder(lines, { total: '3010000' });
    setChainOrder(BUSINESS, order, { run: null, runs: 0 });
    expect((await req('POST', '/v1/sign/return', buildReturn(order, salt, '5000', '1936'))).status).toBe(409);
  });
});
