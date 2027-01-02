import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { base58 } from '@scure/base';
import { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import pino from 'pino';
import { approvalByKey, buildNearPayroll, businessId, nearPayrollOrderId, orderDigest, verifyApprovalByKey, verifyEd25519, type TreasuryOrder } from '@obiba/domain';
import {
  confidentialImtAssetId, INTENTS_FAR_SALT_HEX, INTENTS_NEAR_SALT_HEX, MAX_QUOTE_DEADLINE_EXTENSION_MS, quoteHash, validateRawEd25519MultiPayload,
  type QuoteRequest, type QuoteResponse,
} from '@obiba/intents';
import { openBusinessService, signerAccounts, type BusinessService, type VerifiedCaller } from '@obiba/confidential';
import { SCHEMA } from '../../../packages/confidential/src/schema';
import { BUSINESS_SCHEMA } from '../../../packages/confidential/src/business/schema';
import { PERSONAL_SCHEMA } from '../../../packages/confidential/src/personal/schema';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { matchEvidence, type SettledPayout } from '../../api/src/modules/financial-proofs/evidence';
import { SignerKeys } from '../../treasury-signer/src/keys';
import { signerServer } from '../../treasury-signer/src/server';
import { TreasurySignerService } from '../../treasury-signer/src/signer';
import { prepare as prepareSigner } from '../../treasury-signer/src/store';
import { HttpTreasurySigner, type TreasuryCall, type TreasuryChain } from '../src/treasury-clients';
import { TreasuryRuns } from '../src/treasury-runs';
import { LocalSigner } from '@obiba/near';
import { Safeguards } from '../../guardian/src/safeguards';

jest.setTimeout(120_000);

const NETWORK = 'testnet';
const TREASURY = 'treasury.obiba.testnet';
const TOKEN = 'usdc.obiba.testnet';
const ASSET = `nep141:${TOKEN}`;
const IMT = confidentialImtAssetId(ASSET);
const RP = 'app.testnet.obibajk.com';
const sha = (b: string | Uint8Array) => createHash('sha256').update(b).digest();
let clock = Date.now();

function phone() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const y = Buffer.from(jwk.y!, 'base64url');
  const key = Buffer.concat([Buffer.from([2 + (y[31]! & 1)]), Buffer.from(jwk.x!, 'base64url')]).toString('base64');
  const approve = (digest: Uint8Array) => {
    const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: Buffer.from(digest).toString('base64url'), origin: `https://${RP}`, crossOrigin: false }));
    const auth = Buffer.concat([sha(RP), Buffer.from([0x1d, 0, 0, 0, 0])]);
    return approvalByKey(key, { authenticatorData: auth.toString('base64url'), clientDataJSON: client.toString('base64url'), signature: sign('sha256', Buffer.concat([auth, sha(client)]), pair.privateKey).toString('base64url') });
  };
  return { key, approve };
}

class Contract implements TreasuryChain {
  halted = false;
  frozen = '0';
  members = new Map<string, string>();
  version = 1;
  money = new Map<string, bigint>();
  runs = new Map<string, { order: TreasuryOrder; state: 'active' | 'paused' | 'cancelled'; runs: number; run: { number: number; remaining: string; inflight: number } | null }>();
  calls: string[] = [];
  bounceFunding = 0;
  loseReply: string | null = null;
  constructor(private readonly deposit: (account: string, units: bigint) => void) {}
  async paused() { return this.halted; }
  async business(id: string) {
    const key = this.members.get(id);
    return key ? { members: [{ key, roles: 3 }], threshold: 1, policy_version: this.version, nonce: '0', recovery_at_ns: null, action_nonce: '0', daily_limit: '0', approved_today: '0', pending_limit: null, frozen_until_ns: this.frozen } : null;
  }
  async balance(id: string) { return this.money.get(id) ?? 0n; }
  async order(b: string, id: string) {
    const o = this.runs.get(`${b}:${id}`);
    return o ? { digest: orderDigest(NETWORK, TREASURY, b, o.order).toString('hex'), state: o.state, runs: o.runs, next_at_ns: '0', run: o.run && { ...o.run, paid: '00' } } : null;
  }
  async call(call: TreasuryCall) {
    this.calls.push(call.method);
    const refused = this.apply(call);
    if (this.loseReply === call.method) { this.loseReply = null; throw new Error('timeout'); }
    return { refused };
  }
  private apply(call: TreasuryCall): string | null {
    if (call.method === 'register_business') {
      this.members.set(businessId(NETWORK, TREASURY, call.args.founder, call.args.salt), call.args.founder);
      return null;
    }
    if (call.method === 'begin_recovery' || call.method === 'complete_recovery') throw new Error('unused');
    const b = call.args.business;
    if (call.method === 'approve_order') {
      const { order, approvals, guardian_sig } = call.args;
      if (this.halted) return 'ERR_PAUSED';
      if (this.runs.has(`${b}:${order.order_id}`)) return 'ERR_ORDER_EXISTS';
      const d = orderDigest(NETWORK, TREASURY, b, order);
      if (!guardian_sig || !verifyEd25519(guardianKey, d, Buffer.from(guardian_sig, 'base64'))) return 'ERR_GUARDIAN_REQUIRED';
      if (approvals.length !== 1 || approvals[0]!.key !== this.members.get(b) || !verifyApprovalByKey(approvals[0]!, RP, d)) return 'ERR_NOT_ALLOWED';
      this.runs.set(`${b}:${order.order_id}`, { order, state: 'active', runs: 0, run: null });
      return null;
    }
    const o = this.runs.get(`${b}:${call.args.order_id}`)!;
    const total = BigInt(o.order.total);
    if (call.method === 'open_run') {
      if (o.run) return 'ERR_RUN_OPEN';
      if (o.runs) return 'ERR_NO_RUNS_LEFT';
      if ((this.money.get(b) ?? 0n) < total) return 'ERR_INSUFFICIENT_BALANCE';
      this.money.set(b, this.money.get(b)! - total);
      o.run = { number: 0, remaining: o.order.total, inflight: 0 };
      o.runs = 1;
      return null;
    }
    if (call.method === 'fund_run') {
      if (o.state !== 'active') return 'ERR_ORDER_NOT_ACTIVE';
      if (!o.run || o.run.remaining !== o.order.total) return 'ERR_LINE_ALREADY_PAID';
      if (this.bounceFunding > 0) { this.bounceFunding -= 1; return null; }
      o.run.remaining = '0';
      this.deposit(o.order.accounts[0]!, total);
      return null;
    }
    if (!o.run) return 'ERR_NO_RUN';
    if (o.run.remaining === o.order.total && o.state !== 'cancelled') return 'ERR_RUN_NOT_FINISHED';
    this.money.set(b, this.money.get(b)! + BigInt(o.run.remaining));
    o.run = null;
    return null;
  }
}

class Intents {
  readonly publicKey: string;
  private readonly pair = generateKeyPairSync('ed25519');
  open = new Map<string, unknown>();
  private quotes = new Map<string, { req: QuoteRequest; deadline: string; status: string; polls: number }>();
  held = new Map<string, bigint>();
  submits = 0;
  refuse = new Set<string>();
  loseSubmit = false;
  slow = 0;
  onReturn: (msg: string, units: bigint) => void = () => undefined;
  constructor() {
    this.publicKey = `ed25519:${base58.encode(this.pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))}`;
  }
  add(k: string, v: bigint) { this.held.set(k, (this.held.get(k) ?? 0n) + v); }
  async quote(req: QuoteRequest): Promise<QuoteResponse> {
    const depositAddress = randomBytes(32).toString('hex');
    const deadline = new Date(Date.parse(req.deadline) + MAX_QUOTE_DEADLINE_EXTENSION_MS).toISOString();
    const fee = req.recipientType === 'DESTINATION_CHAIN' ? 3064n : 0n;
    const out = (BigInt(req.amount) - fee).toString();
    const res = { quote: { depositAddress, amountIn: req.amount, minAmountIn: req.amount, amountOut: out, minAmountOut: out, deadline }, quoteRequest: { depositMode: 'SIMPLE', ...req }, signature: '', timestamp: new Date(clock).toISOString() } as unknown as QuoteResponse;
    res.signature = `ed25519:${base58.encode(sign(null, Buffer.from(quoteHash(res as never)), this.pair.privateKey))}`;
    this.quotes.set(depositAddress, { req, deadline, status: 'PENDING_DEPOSIT', polls: 0 });
    return res;
  }
  async generateIntent({ signerId, depositAddress }: { signerId: string; depositAddress: string }) {
    const q = this.quotes.get(depositAddress)!;
    const far = q.req.depositType === 'CONFIDENTIAL_INTENTS';
    const nonce = randomBytes(32);
    Buffer.from('5628f6c6', 'hex').copy(nonce, 0);
    nonce[4] = 0;
    Buffer.from(far ? INTENTS_FAR_SALT_HEX : INTENTS_NEAR_SALT_HEX, 'hex').copy(nonce, 5);
    nonce.writeBigUInt64LE(BigInt(Date.parse(q.deadline)) * 1_000_000n, 9);
    return { correlationId: 'c', intent: { standard: 'raw_ed25519' as const, payload: JSON.stringify({ verifying_contract: far ? 'intents.far' : 'intents.near', signer_id: signerId, deadline: q.deadline, nonce: nonce.toString('base64'), intents: [{ intent: 'transfer', receiver_id: depositAddress, tokens: { [far ? IMT : ASSET]: q.req.amount } }] }) } };
  }
  async submitIntent({ signedData }: { signedData: any }) {
    this.submits += 1;
    const ok = validateRawEd25519MultiPayload(signedData);
    if (!ok.ok) throw new Error('bad signature');
    const body = JSON.parse(signedData.payload);
    const address = body.intents[0].receiver_id as string;
    const q = this.quotes.get(address)!;
    if (q.status === 'PENDING_DEPOSIT') {
      const from = `${q.req.depositType === 'INTENTS' ? 'open' : 'private'}:${body.signer_id}`;
      const amount = BigInt(q.req.amount);
      if ((this.held.get(from) ?? 0n) < amount) throw new Error('insufficient');
      if (this.refuse.has(q.req.recipient)) q.status = 'REFUNDED';
      else {
        this.add(from, -amount);
        q.status = 'SUCCESS';
        if (q.req.recipientType === 'DESTINATION_CHAIN') this.onReturn(q.req.customRecipientMsg!, amount - 3064n);
        else this.add(`private:${q.req.recipient}`, amount);
      }
    }
    if (this.loseSubmit) { this.loseSubmit = false; throw new Error('timeout'); }
    return { intentHash: base58.encode(sha(signedData.payload)), correlationId: 'c' };
  }
  async status(address: string) {
    const q = this.quotes.get(address)!;
    if (q.status === 'SUCCESS' && q.polls++ < this.slow) return { status: 'PROCESSING' };
    return { status: q.status };
  }
  async authenticate(signed: any) {
    const made = Number(Buffer.from(JSON.parse(signed.payload).nonce, 'base64').readBigUInt64LE(17) / 1_000_000n);
    if (Math.abs(clock - made) > 60_000) throw new Error('timestamp validation failed');
    const ok = validateRawEd25519MultiPayload(signed, { emptyIntents: true, verifyingContract: 'intents.near' });
    if (!ok.ok) throw new Error(ok.reason);
    return { accessToken: ok.signerId, refreshToken: 'r', expiresIn: 60, refreshExpiresIn: 60 };
  }
  async accountBalances(token: string) {
    return { balances: [{ tokenId: IMT, available: (this.held.get(`private:${token}`) ?? 0n).toString(), source: 'private' }] };
  }
}

let h: Harness;
let signerPool: Pool;
let http: HttpServer;
let bridge: Pool;
let chain: Contract;
let intents: Intents;
let signer: HttpTreasurySigner;
let runner: TreasuryRuns;
let restart: () => void;
let business: BusinessService;
let confidential: Pool;
const halt = { value: false };
const guardianSigner = new LocalSigner(randomBytes(32).toString('hex'), false);
let guardianKey: string;
let safeguards: Safeguards;
const ORDER_CAP = 5_000_000_000n;
const DAY_CAP = 6_000_000_000n;

async function guard(runId: string, uid: string): Promise<string> {
  const c = (await h.as.app.query('select * from ops.treasury_order_challenge($1, $2)', [runId, uid])).rows[0];
  const answer = await safeguards.approveOrder(c.order_id, uid);
  if (!answer.ok) return answer.reason;
  return (await h.as.app.query('select ops.cosign_treasury_order($1, $2, $3, $4) as s', [runId, uid, c.digest, answer.signature])).rows[0].s;
}
const cache = pino({ level: 'silent' });

const one = async (sql: string, args: unknown[] = []) => (await h.admin.query(sql, args)).rows[0];
const book = async (ref: string) => (await one("select coalesce(sum(b.posted - b.held), 0)::text as v from ledger.accounts a join ledger.balances b on b.account_id = a.id where a.domain = 'REAL' and a.currency = 'USDC' and a.ref = $1", [ref])).v as string;

async function person(): Promise<{ uid: string; account: string }> {
  const uid = `uid-${randomBytes(8).toString('hex')}`;
  const account = randomBytes(32).toString('hex');
  await h.admin.query("insert into identity.users(uid, display_name, email) values ($1, 'P', $1 || '@example.com')", [uid]);
  await h.admin.query('insert into ops.savings_earn_signers(uid, public_key, signer_id) values ($1, $2, $3)', [uid, `ed25519:${base58.encode(Buffer.from(account, 'hex'))}`, account]);
  return { uid, account };
}

async function shop(units: bigint) {
  const id = randomBytes(12).toString('hex');
  const uid = `uid-biz-${id.slice(0, 12)}`;
  await h.admin.query("insert into identity.users(uid, display_name, email) values ($1, 'Owner', $1 || '@example.com')", [uid]);
  await h.admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [`u-${id.slice(0, 10)}.obiba.testnet`, uid]);
  await h.admin.query("insert into ops.businesses(business_id, owner_uid, owner_account, name, legal_name, category, city, support_email, prefix) values ($1, $2, $3, 'Shop', 'Shop Ltd', 'Services', 'Accra', 't@example.com', 'KA')", [id, uid, `u-${id.slice(0, 10)}.obiba.testnet`]);
  await h.admin.query("insert into ops.business_members(business_id, uid, role, added_by) values ($1, $2, 'admin', $2) on conflict do nothing", [id, uid]);
  const owner = phone();
  const salt = randomBytes(16).toString('hex');
  const chainId = businessId(NETWORK, TREASURY, owner.key, salt);
  expect((await h.as.app.query('select ops.register_near_treasury($1, $2, $3, $4, $5) as s', [id, uid, chainId, owner.key, salt])).rows[0].s).toBe('OK');
  await runner.run();
  chain.money.set(chainId, units);
  await runner.run();
  expect(await book(`business_treasury_personal:${id}`)).toBe(units.toString());
  return { id, uid, owner, chainId };
}

async function payroll(biz: Awaited<ReturnType<typeof shop>>, people: Array<{ uid: string; account: string; units: string }>, by = biz.owner) {
  const runId = randomUUID();
  const hash = sha(runId).toString('hex');
  const orderId = nearPayrollOrderId(runId, hash);
  const [runAccount] = await signer.accounts(biz.chainId, orderId, 1);
  const payees = people.map((p) => ({ ...p, payoutId: randomUUID(), employeeId: randomUUID() }));
  const d = buildNearPayroll({ networkId: NETWORK, treasury: TREASURY, token: TOKEN, business: biz.chainId, orderId, runAccount: runAccount!, policyVersion: 1, salt: randomBytes(32).toString('hex'), payees, nowMs: clock });
  const drafted = (await bridge.query('select bridge.draft_treasury_order($1, $2, $3, $4, $5, $6, $7) as s', [runId, biz.id, hash, JSON.stringify(d.order), d.digest, d.salt, JSON.stringify(d.lines)])).rows[0].s;
  expect(drafted).toBe('OK');
  const open = async (i = 0) => (await bridge.query('select bridge.open_near_payout($1, $2, $3, $4, $5, $6) as s', [payees[i]!.payoutId, biz.id, runId, payees[i]!.employeeId, payees[i]!.uid, payees[i]!.units])).rows[0].s;
  const approve = async () => {
    const c = (await h.as.app.query('select * from ops.treasury_order_challenge($1, $2)', [runId, biz.uid])).rows[0];
    const saved = (await h.as.app.query('select ops.approve_treasury_order($1, $2, $3, $4, $5) as s', [runId, biz.uid, c.digest, by.key, JSON.stringify(by.approve(Buffer.from(c.digest, 'hex')))])).rows[0].s;
    return saved === 'OK' ? guard(runId, biz.uid) : saved;
  };
  const state = async () => (await one('select state from ops.treasury_orders where run_id = $1', [runId])).state as string;
  const payouts = async () => (await bridge.query('select payout_id, status, failure from bridge.payroll_payout_states($1)', [runId])).rows;
  const status = async (i: number) => (await payouts()).find((p) => p.payout_id === payees[i]!.payoutId)!.status;
  const until = async (want: string, limit = 80, stepMs = 5_000) => {
    for (let i = 0; i < limit && (await state()) !== want; i++) {
      clock += stepMs;
      await runner.run();
    }
    expect(await state()).toBe(want);
  };
  return { runId, orderId, d, payees, open, approve, state, payouts, status, until };
}

const privately = (p: { account: string }) => intents.held.get(`private:${p.account}`) ?? 0n;
async function squares(biz: { id: string; chainId: string }) {
  await runner.run();
  expect(await book(`business_treasury_personal:${biz.id}`)).toBe((chain.money.get(biz.chainId) ?? 0n).toString());
  expect((await one('select short_since from ops.treasury_businesses where business_id = $1', [biz.id])).short_since).toBeNull();
}

beforeAll(async () => {
  h = await startDb();
  await h.admin.query("create role bridge_user login password 'bridge'");
  await h.admin.query('grant obiba_confidential_bridge to bridge_user');
  const at = `127.0.0.1:${h.container.getPort()}`;
  bridge = new Pool({ connectionString: `postgres://bridge_user:bridge@${at}/obiba` });
  await h.admin.query('create database signer');
  signerPool = new Pool({ connectionString: `postgres://test:test@${at}/signer` });
  await prepareSigner(signerPool);
  intents = new Intents();
  guardianKey = await guardianSigner.publicKey();
  safeguards = new Safeguards(h.as.guardian, { view: async (_c: string, _m: string, args: { business: string }) => chain.business(args.business) } as never, guardianSigner, {
    verify: async (token: string) => ({ uid: token, emailVerified: true, authTime: 0, secondFactor: null }), credentialsChangedAt: async () => null,
  }, { networkId: NETWORK, rpId: RP, decimals: new Map([[TOKEN, 6]]), treasury: { contract: TREASURY, orderMaxUsd: ORDER_CAP, dailyMaxUsd: DAY_CAP } }, () => clock);
  chain = new Contract((account, units) => intents.add(`open:${account}`, units));
  intents.onReturn = (msg, units) => { const id = msg.replace('business:', ''); chain.money.set(id, (chain.money.get(id) ?? 0n) + units); };
  const service = new TreasurySignerService(signerPool, new SignerKeys(randomBytes(32), NETWORK, TREASURY), chain as never, { status: (a: string) => intents.status(a) } as never, {
    networkId: NETWORK, treasury: TREASURY, quoteKey: intents.publicKey, allowedTokens: new Set([TOKEN]), maxLineFeeUnits: 0n, maxReturnFeeUnits: 50_000n, maxShieldFeeUnits: 0n,
    maxConfidentialLossUnits: 0n, maxSlippageBps: 100, maxQuoteDeadlineMs: 60 * 60_000, now: () => clock,
  });
  http = signerServer(service, { token: 't'.repeat(40), readToken: 'r'.repeat(40) });
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
  signer = new HttpTreasurySigner(`http://127.0.0.1:${(http.address() as { port: number }).port}`, 't'.repeat(40));
  restart = () => {
    runner = new TreasuryRuns(h.as.worker, cache, { chain, signer, oneclick: intents as never, quoteKey: intents.publicKey, treasury: TREASURY, token: TOKEN, paused: async () => halt.value, now: () => clock });
  };
  restart();
  await h.admin.query('create database confidential');
  confidential = new Pool({ connectionString: `postgres://test:test@${at}/confidential` });
  for (const sql of [SCHEMA, BUSINESS_SCHEMA, PERSONAL_SCHEMA]) await confidential.query(sql);
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  business = openBusinessService({
    databaseUrl: `postgres://test:test@${at}/confidential`, bridgeDatabaseUrl: `postgres://bridge_user:bridge@${at}/obiba`, appOrigin: `https://${RP}`,
    near: { networkId: NETWORK, treasury: TREASURY, token: TOKEN, accounts: signerAccounts(url, 'r'.repeat(40)) }, now: () => Math.floor(clock / 1000),
  });
});

afterAll(async () => {
  http?.closeAllConnections();
  http?.close();
  await business?.close();
  await confidential?.end();
  await signerPool?.end();
  await bridge?.end();
  await h?.stop();
});

beforeEach(() => {
  halt.value = false;
  chain.halted = false;
  chain.loseReply = null;
  chain.bounceFunding = 0;
  intents.refuse.clear();
  intents.slow = 0;
  intents.loseSubmit = false;
});

test('an approved payroll reaches every person once and the books match the contract', async () => {
  const biz = await shop(50_000_000n);
  const [a, b, d] = [await person(), await person(), await person()];
  const p = await payroll(biz, [{ ...a, units: '10000000' }, { ...b, units: '5000000' }, { ...d, units: '7000000' }]);
  expect(await p.approve()).toBe('OK');
  expect(await p.open()).toBe('OK');
  expect(await p.open(2)).toBe('OK');
  expect(await book(`business_treasury_personal:${biz.id}`)).toBe('28000000');
  await p.until('DONE');
  expect([privately(a), privately(b), privately(d)]).toEqual([10_000_000n, 5_000_000n, 7_000_000n]);
  expect((await p.payouts()).map((x) => x.status)).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED']);
  expect(chain.money.get(biz.chainId)).toBe(28_000_000n);
  await squares(biz);
  const before = intents.submits;
  await runner.run();
  expect(intents.submits).toBe(before);
});

test('lost replies and restarts at every step never pay twice', async () => {
  const biz = await shop(20_000_000n);
  const a = await person();
  const p = await payroll(biz, [{ ...a, units: '9000000' }]);
  await p.approve();
  await p.open();
  for (const method of ['approve_order', 'open_run', 'fund_run', 'close_run']) {
    chain.loseReply = method;
    for (let i = 0; i < 60 && chain.loseReply; i++) {
      if (i % 3 === 0) intents.loseSubmit = true;
      clock += 120_000;
      restart();
      await runner.run();
    }
    expect(chain.loseReply).toBeNull();
  }
  await p.until('DONE', 80, 120_000);
  expect(privately(a)).toBe(9_000_000n);
  expect(chain.money.get(biz.chainId)).toBe(11_000_000n);
  await squares(biz);
});

test('a refused person is not paid and their money goes back to the business', async () => {
  const biz = await shop(30_000_000n);
  const [a, b] = [await person(), await person()];
  intents.refuse.add(b.account);
  const p = await payroll(biz, [{ ...a, units: '10000000' }, { ...b, units: '6000000' }]);
  await p.approve();
  await p.open();
  await p.until('DONE', 200);
  expect(privately(a)).toBe(10_000_000n);
  expect(privately(b)).toBe(0n);
  expect([await p.status(0), await p.status(1)]).toEqual(['COMPLETED', 'FAILED']);
  expect(chain.money.get(biz.chainId)).toBe(20_000_000n - 3_064n);
  await squares(biz);
});

test('a pause stops new payments until it is lifted', async () => {
  const biz = await shop(10_000_000n);
  const a = await person();
  const p = await payroll(biz, [{ ...a, units: '4000000' }]);
  await p.approve();
  await p.open();
  await p.until('PAYING');
  const before = intents.submits;
  for (const flip of [(v: boolean) => (chain.halted = v), (v: boolean) => (halt.value = v)]) {
    flip(true);
    for (let i = 0; i < 5; i++) { clock += 60_000; await runner.run(); }
    expect(intents.submits).toBe(before);
    expect(privately(a)).toBe(0n);
    flip(false);
  }
  await p.until('DONE', 80, 60_000);
  expect(privately(a)).toBe(4_000_000n);
  await squares(biz);
});

test('an approval from a passkey the contract does not know refunds the business', async () => {
  const biz = await shop(10_000_000n);
  const a = await person();
  const p = await payroll(biz, [{ ...a, units: '4000000' }], phone());
  await p.approve();
  await p.open();
  await p.until('DONE');
  expect(chain.runs.has(`${biz.chainId}:${p.orderId}`)).toBe(false);
  expect(await p.status(0)).toBe('FAILED');
  expect(await book(`business_treasury_personal:${biz.id}`)).toBe('10000000');
  await squares(biz);
});

test('someone whose key was replaced after approval is not paid on the old key', async () => {
  const biz = await shop(20_000_000n);
  const [a, b] = [await person(), await person()];
  const p = await payroll(biz, [{ ...a, units: '4000000' }, { ...b, units: '3000000' }]);
  await p.approve();
  await p.open();
  await h.admin.query('update ops.savings_earn_signers set signer_id = $2 where uid = $1', [b.uid, randomBytes(32).toString('hex')]);
  await p.until('DONE');
  expect(privately(b)).toBe(0n);
  expect([await p.status(0), await p.status(1)]).toEqual(['COMPLETED', 'FAILED']);
  await squares(biz);
});

test('a cancelled person is skipped and a fully cancelled payroll never starts', async () => {
  const biz = await shop(20_000_000n);
  const [a, b] = [await person(), await person()];
  const cancel = async (id: string) => (await bridge.query('select bridge.cancel_payroll_payout($1) as s', [id])).rows[0].s;
  const p = await payroll(biz, [{ ...a, units: '4000000' }, { ...b, units: '3000000' }]);
  await p.approve();
  await p.open();
  expect(await cancel(p.payees[1]!.payoutId)).toBe('OK');
  await p.until('PAYING');
  expect(await cancel(p.payees[0]!.payoutId)).toBe('BUSY');
  await p.until('DONE');
  expect([privately(a), privately(b)]).toEqual([4_000_000n, 0n]);
  await squares(biz);
  const q = await payroll(biz, [{ ...a, units: '1000000' }]);
  await q.approve();
  await q.open();
  expect(await cancel(q.payees[0]!.payoutId)).toBe('OK');
  await q.until('VOID');
  expect(chain.runs.has(`${biz.chainId}:${q.orderId}`)).toBe(false);
  await squares(biz);
});

test('returned funding is retried, a cancelled order gives everything back', async () => {
  const biz = await shop(20_000_000n);
  const a = await person();
  chain.bounceFunding = 2;
  const p = await payroll(biz, [{ ...a, units: '4000000' }]);
  await p.approve();
  await p.open();
  await p.until('DONE');
  expect(privately(a)).toBe(4_000_000n);
  chain.bounceFunding = 1_000;
  const q = await payroll(biz, [{ ...a, units: '5000000' }]);
  await q.approve();
  await q.open();
  for (let i = 0; i < 10; i++) { clock += 5_000; await runner.run(); }
  chain.runs.get(`${biz.chainId}:${q.orderId}`)!.state = 'cancelled';
  await q.until('DONE');
  expect(await q.status(0)).toBe('FAILED');
  expect(chain.money.get(biz.chainId)).toBe(16_000_000n);
  await squares(biz);
});

test('a stranger closing the funded run early does not stop the payroll', async () => {
  const biz = await shop(20_000_000n);
  const a = await person();
  const p = await payroll(biz, [{ ...a, units: '4000000' }]);
  await p.approve();
  await p.open();
  const key = `${biz.chainId}:${p.orderId}`;
  for (let i = 0; i < 20 && chain.runs.get(key)?.run?.remaining !== '0'; i++) { clock += 5_000; await runner.run(); }
  expect(await p.state()).toBe('FUNDING');
  await chain.call({ method: 'close_run', args: { business: biz.chainId, order_id: p.orderId } });
  await p.until('DONE');
  expect(privately(a)).toBe(4_000_000n);
  await squares(biz);
});

test('a payroll larger than the contract balance is refused before anything moves', async () => {
  const biz = await shop(5_000_000n);
  const a = await person();
  const p = await payroll(biz, [{ ...a, units: '5000001' }]);
  await p.approve();
  expect(await p.open()).toBe('INSUFFICIENT_BACKING');
  chain.money.set(biz.chainId, 50_000_000n);
  await runner.run();
  expect(await p.open()).toBe('INSUFFICIENT_BACKING');
  expect(await p.state()).toBe('VOID');
  await squares(biz);
  const q = await payroll(biz, [{ ...a, units: '5000001' }]);
  expect(await q.open()).toBe('NOT_APPROVED');
  expect(await q.state()).toBe('VOID');
});

test('the guardian refuses a payroll over its limits, a frozen business and another sign-in', async () => {
  const biz = await shop(20_000_000_000n);
  const over = await payroll(biz, [{ ...(await person()), units: '5000000001' }]);
  expect(await over.approve()).toContain('within_order_cap');
  expect((await bridge.query('select bridge.near_order_approved($1, $2) as ok', [over.runId, sha(over.runId).toString('hex')])).rows[0].ok).toBe(false);
  const first = await payroll(biz, [{ ...(await person()), units: '4000000000' }]);
  expect(await first.approve()).toBe('OK');
  expect(await guard(first.runId, biz.uid)).toBe('OK');
  const second = await payroll(biz, [{ ...(await person()), units: '2000000001' }]);
  expect(await second.approve()).toBe('daily_cap');
  const third = await payroll(biz, [{ ...(await person()), units: '1000000' }]);
  chain.frozen = String(BigInt(clock + 60_000) * 1_000_000n);
  expect(await third.approve()).toBe('not_frozen');
  chain.frozen = '0';
  expect(await safeguards.approveOrder(third.orderId, 'uid-somebody')).toEqual({ ok: false, reason: 'identity_matches' });
  expect(await guard(third.runId, biz.uid)).toBe('OK');
  await h.admin.query("update identity.users set status = 'disabled' where uid = $1", [biz.uid]);
  expect(await safeguards.approveOrder(third.orderId, biz.uid)).toEqual({ ok: false, reason: 'user_active' });
});

test('a payroll nobody at the guardian signed never reaches the contract', async () => {
  const biz = await shop(10_000_000n);
  const p = await payroll(biz, [{ ...(await person()), units: '1000000' }]);
  const c = await one('select digest from ops.treasury_orders where run_id = $1', [p.runId]);
  await h.as.app.query('select ops.approve_treasury_order($1, $2, $3, $4, $5)', [p.runId, biz.uid, c.digest, biz.owner.key, JSON.stringify(biz.owner.approve(Buffer.from(c.digest, 'hex')))]);
  expect((await bridge.query('select bridge.near_order_approved($1, $2) as ok', [p.runId, sha(p.runId).toString('hex')])).rows[0].ok).toBe(false);
  expect(await guard(p.runId, biz.uid)).toBe('OK');
  expect((await bridge.query('select bridge.near_order_approved($1, $2) as ok', [p.runId, sha(p.runId).toString('hex')])).rows[0].ok).toBe(true);
});

test('two payrolls cannot share the same money', async () => {
  const biz = await shop(6_000_000n);
  const a = await person();
  const [p, q] = [await payroll(biz, [{ ...a, units: '4000000' }]), await payroll(biz, [{ ...a, units: '4000000' }])];
  await p.approve();
  await q.approve();
  expect(await p.open()).toBe('OK');
  expect(await q.open()).toBe('INSUFFICIENT_BACKING');
  await p.until('DONE');
  await squares(biz);
});

describe('from the business screens to paid salaries', () => {
  const as = (uid: string): VerifiedCaller => ({ uid, email: null, emailVerified: true, authTime: Math.floor(clock / 1000) });
  const today = (days = 0) => new Date(clock + days * 86_400_000).toISOString().slice(0, 10);
  const steps = async () => { for (const s of business.steps.slice(0, 2)) await s.run(); };
  const mirror = async (id: string) => (await confidential.query('select a.available_units::text as free, a.reserved_units::text as held from business_treasury_accounts a join businesses b on b.id = a.business_id where b.canonical_id = $1', [id])).rows[0];

  async function team(units: bigint, salaries: string[]) {
    const biz = await shop(units);
    const people = [];
    for (const [i, salary] of salaries.entries()) {
      const p = await person();
      const tag = `t${randomBytes(6).toString('hex')}`;
      await h.admin.query('update identity.users set handle = $2 where uid = $1', [p.uid, tag]);
      people.push({ ...p, tag, units: salary, name: `Person ${i}` });
    }
    const ids = await business.desk.saveRecipients(as(biz.uid), biz.id, people.map((p) => ({ name: p.name, tag: p.tag })), true) as unknown as string[];
    await steps();
    return { biz, people, lines: people.map((p, i) => ({ employeeId: ids[i]!, units: `${p.units}0` })) };
  }

  async function sign(biz: Awaited<ReturnType<typeof shop>>, run: { runId: string; instructionHash: string }) {
    await business.desk.draftNearOrder(as(biz.uid), biz.id, run.runId, run.instructionHash);
    const c = (await h.as.app.query('select * from ops.treasury_order_challenge($1, $2)', [run.runId, biz.uid])).rows[0];
    expect((await h.as.app.query('select ops.approve_treasury_order($1, $2, $3, $4, $5) as s', [run.runId, biz.uid, c.digest, c.founder_key, JSON.stringify(biz.owner.approve(Buffer.from(c.digest, 'hex')))])).rows[0].s).toBe('OK');
    expect(await guard(run.runId, biz.uid)).toBe('OK');
    return c.digest as string;
  }

  async function finish(biz: { uid: string; id: string }, runId: string) {
    for (let i = 0; i < 120; i++) {
      clock += 5_000;
      await steps();
      await runner.run();
      const run = await business.desk.run(as(biz.uid), biz.id, runId) as { state: string };
      if (!['approved', 'executing'].includes(run.state)) return run.state;
    }
    return 'stuck';
  }

  test('one signature pays the whole team and both balances agree', async () => {
    const { biz, people, lines } = await team(40_000_000n, ['9000000', '6000000']);
    expect(await mirror(biz.id)).toEqual({ free: '40000000', held: '0' });
    const run = await business.desk.prepare(as(biz.uid), biz.id, today(), lines, false, undefined, 'confidential') as { runId: string; instructionHash: string };
    await expect(business.desk.decide(as(biz.uid), biz.id, run.runId, 'APPROVED', run.instructionHash)).rejects.toThrow('The business owner must approve this payroll');
    const digest = await sign(biz, run);
    expect(await sign(biz, run)).toBe(digest);
    await business.desk.decide(as(biz.uid), biz.id, run.runId, 'APPROVED', run.instructionHash);
    expect(await finish(biz, run.runId)).toBe('settled');
    expect(people.map(privately)).toEqual([9_000_000n, 6_000_000n]);
    await squares(biz);
    await steps();
    expect(await mirror(biz.id)).toEqual({ free: '25000000', held: '0' });
    expect(await statement(biz)).toMatchObject({ openingUnits: '0', closingUnits: '25000000', rows: [{ kind: 'deposit_to_business', units: '40000000' }, { kind: 'payroll', units: '-15000000' }] });
    const moves = (await withUserTx(h.as.app, people[0]!.uid, (c) => c.query('select kind, amount_units, label from ops.my_confidential_moves()'))).rows;
    expect(moves).toEqual([{ kind: 'SALARY', amount_units: '9000000', label: 'Shop' }]);
  });

  async function evidence(uid: string) {
    const payouts = (await withUserTx(h.as.app, uid, (c) => c.query<SettledPayout>("select payout_id, business_id, destination, units::text as units, settled_at, problem, employer, employer_legal from ops.my_salary_evidence('{}')"))).rows;
    const found = matchEvidence(uid, payouts, await business.desk.salaryRecords(as(uid), payouts.map((p) => p.payout_id)));
    return { paid: found.payments.map((p) => p.units.toString()), problems: [...found.problems] };
  }

  test('a salary counts as income only from a confirmed employer, with every record in place', async () => {
    const { biz, people, lines } = await team(40_000_000n, ['9000000']);
    const { uid } = people[0]!;
    const run = await business.desk.prepare(as(biz.uid), biz.id, today(), lines, false, undefined, 'confidential') as { runId: string; instructionHash: string };
    await sign(biz, run);
    await business.desk.decide(as(biz.uid), biz.id, run.runId, 'APPROVED', run.instructionHash);
    expect(await finish(biz, run.runId)).toBe('settled');
    for (let i = 0; i < 5; i++) { clock += 5_000; await steps(); await runner.run(); }
    expect(await evidence(uid)).toEqual({ paid: [], problems: ['employer_unverified'] });
    await h.admin.query("select ops.review_employer($1, 'VERIFIED', 'Checked by call', 'staff@obiba.test')", [biz.id]);
    expect(await evidence(uid)).toEqual({ paid: ['9000000'], problems: [] });

    const order = (await one('select order_id from ops.treasury_orders where run_id = $1', [run.runId])).order_id;
    const chainId = (await one('select chain_id from ops.treasury_businesses where business_id = $1', [biz.id])).chain_id;
    const broken: Array<[string, string, string]> = [
      ["update ops.treasury_moves set state = 'SENT' where order_id = $1 and kind = 'line'", "update ops.treasury_moves set state = 'SETTLED' where order_id = $1 and kind = 'line'", 'ledger'],
      ["update ops.treasury_moves set amount_out = amount_out - 1 where order_id = $1 and kind = 'line'", "update ops.treasury_moves set amount_out = amount_out + 1 where order_id = $1 and kind = 'line'", 'ledger'],
      ["update ops.treasury_order_approvals set key = repeat('A', 44) where order_id = $1", `update ops.treasury_order_approvals set key = '${biz.owner.key}' where order_id = $1`, 'ledger'],
      ["update ops.treasury_order_lines set state = 'FAILED' where order_id = $1", "update ops.treasury_order_lines set state = 'PAID' where order_id = $1", 'ledger'],
    ];
    for (const [breakIt, mend, problem] of broken) {
      await h.admin.query(breakIt, [order]);
      expect(await evidence(uid)).toEqual({ paid: [], problems: [problem] });
      await h.admin.query(mend, [order]);
    }
    expect((await evidence(uid)).paid).toEqual(['9000000']);
    const account = `u-${randomBytes(5).toString('hex')}.obiba.testnet`;
    await h.admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [account, uid]);
    await h.admin.query("insert into ops.business_members(business_id, uid, role, added_by) values ($1, $2, 'treasury_operator', $3)", [biz.id, uid, biz.uid]);
    const { id } = await one(
      `insert into ops.deposits(uid, account_id, origin_asset, deposit_address, amount_in, min_amount_out, quote, status, business_id, destination_chain, created_at)
       values ($1, $2, 'USDC_BASE', $3, 1000000, 1000000, '{}', 'AWAITING_DEPOSIT', $4, 'near', (select completed_at - interval '1 day' from ops.payroll_payouts where run_id = $5)) returning id`,
      [uid, account, randomBytes(20).toString('hex'), biz.id, run.runId]);
    expect((await evidence(uid)).paid).toEqual(['9000000']);
    await h.admin.query("update ops.deposits set status = 'COMPLETED' where id = $1", [id]);
    expect(await evidence(uid)).toEqual({ paid: [], problems: ['self_funded'] });
    await h.admin.query('delete from ops.deposits where id = $1', [id]);
    const op = randomBytes(16).toString('hex');
    await h.admin.query('alter table ops.withdrawals disable trigger all');
    await h.admin.query(
      `insert into ops.withdrawals(uid, account_id, op_id, destination, recipient, deposit_address, amount_in, amount_out, min_amount_out, quote, status, created_at)
       values ($1, $2, $3, 'TREASURY', $4, $3, 1000000, '1000000', '1000000', $5, 'COMPLETED', (select completed_at - interval '1 day' from ops.payroll_payouts where run_id = $6))`,
      [uid, account, op, TREASURY, JSON.stringify({ quoteRequest: { customRecipientMsg: `business:${chainId}` } }), run.runId]);
    expect(await evidence(uid)).toEqual({ paid: [], problems: ['self_funded'] });
    await h.admin.query('delete from ops.withdrawals where op_id = $1', [op]);
    await h.admin.query('alter table ops.withdrawals enable trigger all');
  });

  async function statement(biz: { uid: string; id: string }) {
    return business.desk.businessStatement(as(biz.uid), biz.id, new Date(clock - 40 * 86_400_000), new Date(clock + 86_400_000), 100);
  }

  test('a person who cannot be paid is reported and both balances still agree', async () => {
    const { biz, people, lines } = await team(40_000_000n, ['9000000', '6000000']);
    intents.refuse.add(people[1]!.account);
    const run = await business.desk.prepare(as(biz.uid), biz.id, today(), lines, false, undefined, 'confidential') as { runId: string; instructionHash: string };
    await sign(biz, run);
    await business.desk.decide(as(biz.uid), biz.id, run.runId, 'APPROVED', run.instructionHash);
    expect(await finish(biz, run.runId)).toBe('partially_failed');
    for (let i = 0; i < 40; i++) { clock += 5_000; await runner.run(); }
    await squares(biz);
    await steps();
    expect(await mirror(biz.id)).toEqual({ free: chain.money.get(biz.chainId)!.toString(), held: '0' });
    expect(chain.money.get(biz.chainId)).toBe(31_000_000n - 3_064n);
    const found = await statement(biz);
    expect(found).toMatchObject({ openingUnits: '0', closingUnits: '30996936' });
    expect(found.rows.map((r) => [r.kind, r.units])).toEqual([['deposit_to_business', '40000000'], ['payroll', '-9000000'], ['fee', '-3064']]);
    await steps();
    expect(await statement(biz)).toMatchObject({ closingUnits: '30996936', rows: found.rows });
  });

  test('refuses public payroll and an approval far ahead of the pay date', async () => {
    const { biz, lines } = await team(40_000_000n, ['1000000']);
    await expect(business.desk.prepare(as(biz.uid), biz.id, today(), lines, false, undefined, 'public')).rejects.toThrow('Choose confidential payroll');
    const run = await business.desk.prepare(as(biz.uid), biz.id, today(9), lines, false, undefined, 'confidential') as { runId: string; instructionHash: string };
    await expect(business.desk.draftNearOrder(as(biz.uid), biz.id, run.runId, run.instructionHash)).rejects.toThrow('within 5 days');
  });
});
