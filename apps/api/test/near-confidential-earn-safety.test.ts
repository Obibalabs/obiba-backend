import { generateKeyPairSync, sign } from 'node:crypto';
import {
  ERC20_TRANSFER_TOPIC,
  INTENTS_FAR_SALT_HEX,
  INTENTS_NEAR_SALT_HEX,
  MAX_QUOTE_DEADLINE_EXTENSION_MS,
  MAX_WITHDRAWAL_AUTH_WINDOW_MS,
  OneClickError,
  confidentialImtAssetId,
  defaultEarnInstrument,
  deriveEd25519SignerId,
  quoteHash,
  type QuoteRequest,
  type QuoteResponse,
  type SavingsContext,
  type VaultRpcClient,
} from '@obiba/intents';
import {
  InMemoryNearConfidentialEarnStore,
  PostgresNearConfidentialEarnStore,
  type NearConfidentialEarnStore,
  NearConfidentialEarnProvider,
  type BscReceiptRpc,
  type EarnKeyCopyInput,
  type NearConfidentialClient,
  type NearConfidentialEarnConfig,
} from '../src/modules/savings/near-confidential.provider';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

const LIVE_BALANCE_FILTER =
  'imt:51e8f94d77b5e90dc9852ca6113771e11e8382ce69473a75e313e41665de7cbe:nep141:base-0x0bb69b79bc829e1cfcc34a740110886d98d2bd14.omft.near';
const host = process.env.EARN_TEST_PG_HOST;
const port = Number(process.env.EARN_TEST_PG_PORT ?? 5432);
const app = host ? new Pool({ host, port, user: 'obiba_app', database: 'postgres' }) : null;
const admin = host ? new Pool({ host, port, user: 'postgres', database: 'postgres' }) : null;
afterAll(async () => {
  await app?.end();
  await admin?.end();
});

type TestStore = NearConfidentialEarnStore & { setActiveRecoveryKit(uid: string, key: string): unknown };
function makeStore(): TestStore {
  if (!app || !admin) return new InMemoryNearConfidentialEarnStore();
  return Object.assign(new PostgresNearConfidentialEarnStore(app), {
    async setActiveRecoveryKit(uid: string, key: string) {
      await admin.query("update identity.recovery_kits set status = 'replaced' where uid = $1", [uid]);
      await admin.query("insert into identity.recovery_kits(uid, public_key, status) values ($1, $2, 'active')", [uid, key]);
    },
  });
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58Encode(bytes: Uint8Array): string {
  let num = 0n;
  for (const b of bytes) num = (num << 8n) + BigInt(b);
  let out = '';
  while (num > 0n) {
    out = B58[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out || '1';
}

function makeEd25519Key() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const pubStr = `ed25519:${b58Encode(rawPub)}`;
  const signerId = deriveEd25519SignerId(pubStr)!;
  return {
    publicKey: pubStr,
    signerId,
    signText(text: string): string {
      return `ed25519:${b58Encode(sign(null, Buffer.from(text, 'utf8'), privateKey))}`;
    },
  };
}

function makeVersionedNonce(saltHex: string, deadlineIso: string): string {
  const buf = Buffer.alloc(32, 0x11);
  Buffer.from('5628f6c6', 'hex').copy(buf, 0);
  buf[4] = 0;
  Buffer.from(saltHex, 'hex').copy(buf, 5);
  buf.writeBigUInt64LE(BigInt(Date.parse(deadlineIso)) * 1_000_000n, 9);
  return buf.toString('base64');
}

function makeSignedQuoteFactory() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const quotePublicKey = `ed25519:${b58Encode(rawPub)}`;
  return {
    quotePublicKey,
    signQuote(req: QuoteRequest, quote: Record<string, string | number | undefined>): QuoteResponse {
      const unsigned: QuoteResponse = {
        quote,
        quoteRequest: req as unknown as Record<string, unknown>,
        signature: '',
        timestamp: '2026-12-27T12:00:00.000Z',
      };
      const hash = quoteHash(unsigned as never);
      const sigBytes = sign(null, Buffer.from(hash, 'utf8'), privateKey);
      return { ...unsigned, signature: `ed25519:${b58Encode(sigBytes)}` };
    },
  };
}

function makeCtx(uid: string): SavingsContext {
  return {
    uid,
    scope: 'PERSONAL',
    businessId: null,
    businessActions: [],
    email: `${uid}@example.com`,
    emailVerified: true,
    authTime: Math.floor(Date.now() / 1000),
  };
}

function makeBusinessCtx(uid: string): SavingsContext {
  return {
    uid,
    scope: 'BUSINESS',
    businessId: '0123456789abcdef01234567',
    businessActions: ['business.view', 'payroll.prepare'],
    email: `${uid}@example.com`,
    emailVerified: true,
    authTime: Math.floor(Date.now() / 1000),
  };
}

function makeVaultRpc(block: bigint, usdcForShares: (raw: bigint) => bigint): VaultRpcClient {
  const gt = defaultEarnInstrument();
  return {
    async blockNumber() {
      return block;
    },
    async ethCall(to, data) {
      const input = BigInt(`0x${data.slice(10)}`);
      const out = to === gt.vaultLayers[0]!.contract ? input : usdcForShares(input);
      return `0x${out.toString(16).padStart(64, '0')}`;
    },
  };
}

function makeBscRpc(opts: {
  blockNumber: bigint;
  receiptBlock: bigint;
  status: '0x1' | '0x0';
  token: string;
  recipient: string;
  amount: bigint;
}): BscReceiptRpc {
  const topicRecipient = `0x${opts.recipient.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
  const topicFrom = `0x${'1'.repeat(64)}`;
  return {
    async call<T = unknown>(method: string): Promise<T> {
      if (method === 'eth_blockNumber') {
        return `0x${opts.blockNumber.toString(16)}` as T;
      }
      if (method === 'eth_getTransactionReceipt') {
        return {
          status: opts.status,
          blockNumber: `0x${opts.receiptBlock.toString(16)}`,
          logs: [
            {
              address: opts.token,
              topics: [ERC20_TRANSFER_TOPIC, topicFrom, topicRecipient],
              data: `0x${opts.amount.toString(16).padStart(64, '0')}`,
            },
          ],
        } as T;
      }
      throw new Error(`unexpected rpc method ${method}`);
    },
  };
}

function makeHarness(overrides: {
  enabled?: boolean;
  nowMs?: number;
  shares?: string;
  vaultDisagree?: boolean;
  bscRpc?: BscReceiptRpc;
} = {}) {
  let clock = overrides.nowMs ?? Date.parse('2026-12-27T12:00:00.000Z');
  let currentShares = overrides.shares ?? '0';
  let statusPayload: { status: string; swapDetails?: { destinationChainTxHashes?: Array<{ hash: string }> } } = { status: 'PENDING_DEPOSIT' };
  let submitBehavior: 'ok' | 'timeout' | 'fail' = 'ok';
  let balancesBehavior: 'ok' | 'expired' = 'ok';
  let tamperGeneratedIntent: ((raw: string) => string) | null = null;
  let lastQuoteDeadline = '';

  const quoteSigner = makeSignedQuoteFactory();
  const store = makeStore();
  const gt = defaultEarnInstrument();
  const calls = { quote: 0, generateIntent: 0, submitIntent: 0, status: 0, authenticate: 0, balances: 0 };

  const client: NearConfidentialClient = {
    async tokens() {
      return [];
    },
    async authenticate() {
      calls.authenticate += 1;
      return {
        accessToken: `tok-${calls.authenticate}`,
        refreshToken: 'must-not-be-stored',
        expiresIn: 900,
        refreshExpiresIn: 604800,
      };
    },
    async accountBalances(_token: string, tokenIds?: readonly string[]) {
      calls.balances += 1;
      if (balancesBehavior === 'expired') {
        throw new OneClickError('Unauthorized', 'SESSION_EXPIRED');
      }
      const matches = !tokenIds?.length || tokenIds.includes(LIVE_BALANCE_FILTER);
      return {
        balances: matches ? [{ tokenId: gt.assetId, available: currentShares, source: 'private' }] : [],
      };
    },
    async quote(body) {
      calls.quote += 1;
      const isRedeem = body.originAsset === gt.assetId;
      const deadline = isRedeem
        ? new Date(Date.parse(body.deadline) + MAX_QUOTE_DEADLINE_EXTENSION_MS).toISOString()
        : body.deadline;
      lastQuoteDeadline = deadline;
      return quoteSigner.signQuote(body, {
        depositAddress: isRedeem ? '662467c46f6a6c3078de14e0aa43898c6f2f60f529b0366c9e8d38e5334a0a11' : '0x1111111111111111111111111111111111111111',
        amountIn: body.amount,
        minAmountIn: body.amount,
        amountOut: isRedeem ? '19800000000000000000' : '17697876644690414990237489',
        minAmountOut: isRedeem ? '19602000000000000000' : '17520897878243510840335114',
        deadline,
      });
    },
    async generateIntent(body) {
      calls.generateIntent += 1;
      const payloadObj = {
        verifying_contract: 'intents.far',
        signer_id: body.signerId,
        deadline: lastQuoteDeadline,
        nonce: makeVersionedNonce(INTENTS_FAR_SALT_HEX, lastQuoteDeadline),
        intents: [
          {
            intent: 'transfer',
            receiver_id: body.depositAddress,
            tokens: {
              [confidentialImtAssetId(gt.assetId)]: '17697876644690414990237489',
            },
          },
        ],
      };
      const raw = JSON.stringify(payloadObj);
      return {
        intent: {
          standard: 'raw_ed25519',
          payload: tamperGeneratedIntent ? tamperGeneratedIntent(raw) : raw,
        },
        correlationId: 'corr-1',
      };
    },
    async submitIntent() {
      calls.submitIntent += 1;
      if (submitBehavior === 'timeout') {
        throw new OneClickError('timeout', 'ONECLICK_UNAVAILABLE');
      }
      if (submitBehavior === 'fail') {
        throw new OneClickError('rejected', 'ROUTE_UNSUPPORTED');
      }
      return { intentHash: `intent-hash-${calls.submitIntent}`, correlationId: 'corr-2' };
    },
    async status() {
      calls.status += 1;
      return statusPayload;
    },
  };

  const config: NearConfidentialEarnConfig = {
    NEAR_CONFIDENTIAL_EARN_ENABLED: overrides.enabled ?? true,
    NEAR_NETWORK: 'mainnet',
    ONECLICK_BASE_URL: 'https://1click.chaindefuser.com',
    ONECLICK_API_KEY: 'test-key',
    ONECLICK_QUOTE_PUBLIC_KEY: quoteSigner.quotePublicKey,
    ONECLICK_APP_FEE_BPS: 0,
    ONECLICK_FEE_RECIPIENT: undefined,
    BASE_RPC_PRIMARY_URL: 'https://mainnet.base.org',
    BASE_RPC_SECONDARY_URL: 'https://base-rpc.publicnode.com',
    BSC_RPC_URL: 'https://bsc-dataseed.binance.org',
  };

  const rpcA = makeVaultRpc(75_912_850n, (raw) => (raw === 17697876644690414990237489n ? 19_894_827n : raw / 10n ** 18n));
  const rpcB = makeVaultRpc(
    75_912_846n,
    (raw) => (raw === 17697876644690414990237489n ? (overrides.vaultDisagree ? 19_894_828n : 19_894_827n) : raw / 10n ** 18n),
  );
  const bscRpc =
    overrides.bscRpc ??
    makeBscRpc({
      blockNumber: 50_000_030n,
      receiptBlock: 50_000_010n,
      status: '0x1',
      token: '0x55d398326f99059ff775485246999027b3197955',
      recipient: '0x2222222222222222222222222222222222222222',
      amount: 19_800_000_000_000_000_000n,
    });

  const provider = new NearConfidentialEarnProvider(config, {} as never, {
    client,
    store,
    baseRpcA: rpcA,
    baseRpcB: rpcB,
    bscRpc,
    now: () => clock,
  });

  async function setupUser(uid: string, kitRef = 'kit-pub-active-1') {
    const ctx = makeCtx(uid);
    const key = makeEd25519Key();
    await store.setActiveRecoveryKit(uid, kitRef);
    const { challenge } = await provider.issueSignerChallenge(ctx, key.publicKey);
    await provider.registerSigner(ctx, {
      publicKey: key.publicKey,
      challenge,
      signature: key.signText(challenge),
      passkeyCopy: {
        copyId: 'pk-copy-1',
        kind: 'passkey',
        refId: 'cred-1',
        wrappedKey: 'opaque-pk-ct',
        wrapIv: 'opaque-pk-iv',
      },
      kitCopy: {
        copyId: 'kit-copy-1',
        kind: 'kit',
        refId: kitRef,
        wrappedKey: 'opaque-kit-ct',
        wrapIv: 'opaque-kit-iv',
        ephemeralPub: 'opaque-epk-1',
      },
    });
    return { ctx, key };
  }

  async function unlockUser(ctx: SavingsContext, key: ReturnType<typeof makeEd25519Key>) {
    const deadline = new Date(clock + 600_000).toISOString();
    const payload = JSON.stringify({
      verifying_contract: 'intents.near',
      signer_id: key.signerId,
      deadline,
      nonce: makeVersionedNonce(INTENTS_NEAR_SALT_HEX, deadline),
      intents: [],
    });
    return provider.authenticateSession(ctx, {
      standard: 'raw_ed25519',
      payload,
      public_key: key.publicKey,
      signature: key.signText(payload),
    });
  }

  async function saveCopy(user: { ctx: SavingsContext; key: ReturnType<typeof makeEd25519Key> }, copy: EarnKeyCopyInput) {
    const { challenge } = await provider.issueKeyCopyChallenge(user.ctx, { action: 'save', copy });
    return provider.saveKeyCopy(user.ctx, copy, { challenge, signature: user.key.signText(challenge) });
  }

  async function deleteCopy(user: { ctx: SavingsContext; key: ReturnType<typeof makeEd25519Key> }, copyId: string) {
    const { challenge } = await provider.issueKeyCopyChallenge(user.ctx, { action: 'delete', copyId });
    return provider.deleteKeyCopy(user.ctx, copyId, { challenge, signature: user.key.signText(challenge) });
  }

  return {
    client,
    quoteSigner,
    saveCopy,
    deleteCopy,
    provider,
    store,
    calls,
    setupUser,
    unlockUser,
    setClock(ms: number) {
      clock = ms;
    },
    setShares(s: string) {
      currentShares = s;
    },
    setStatus(s: typeof statusPayload) {
      statusPayload = s;
    },
    setSubmitBehavior(b: typeof submitBehavior) {
      submitBehavior = b;
    },
    setBalancesBehavior(b: typeof balancesBehavior) {
      balancesBehavior = b;
    },
    setTamperGeneratedIntent(fn: typeof tamperGeneratedIntent) {
      tamperGeneratedIntent = fn;
    },
  };
}

const SHARES = '17697876644690414990237489';
const DEST = '0x2222222222222222222222222222222222222222';
const PAID = { status: 'SUCCESS', swapDetails: { destinationChainTxHashes: [{ hash: `0x${'a'.repeat(64)}` }] } };
type Harness = ReturnType<typeof makeHarness>;
type User = Awaited<ReturnType<Harness['setupUser']>>;
const uid = () => `uid-${randomUUID()}`;
const signed = (u: User, payload: string) => ({ standard: 'raw_ed25519', payload, public_key: u.key.publicKey, signature: u.key.signText(payload) });
const withdraw = (h: Harness, u: User, requestKey = randomUUID() as string, shareAmountUnits = SHARES) =>
  h.provider.prepareEarnWithdrawal(u.ctx, { destinationKey: 'USDT_BSC', shareAmountUnits, destinationAddress: DEST, requestKey });
const deposit = (h: Harness, u: User, requestKey: string | null = randomUUID(), amountUnits = '20000000000000000000') =>
  h.provider.quoteEarnDeposit(u.ctx, { originKey: 'USDT_BSC', amountUnits, refundAddress: DEST, dry: false, requestKey });
const stateOf = async (h: Harness, u: User, id: string) => (await h.store.getOperation(u.ctx.uid, id))?.state;
async function user(h: Harness, unlock = true): Promise<User> {
  const u = await h.setupUser(uid());
  if (unlock) await h.unlockUser(u.ctx, u.key);
  return u;
}
const junk = (over: Partial<EarnKeyCopyInput> = {}): EarnKeyCopyInput => ({ copyId: 'pk-copy-1', kind: 'passkey', refId: 'cred-1', wrappedKey: 'JUNK', wrapIv: 'JUNK', ...over });

describe(`Earn money safety on ${host ? 'PostgreSQL' : 'memory'}`, () => {
  it('1 never overwrites a key copy and needs a fresh signature bound to the exact copy', async () => {
    const h = makeHarness({ shares: SHARES });
    const u = await user(h);
    const other = await user(h);
    await expect(h.saveCopy(u, junk())).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    const copy = junk({ copyId: 'pk-copy-2', refId: 'cred-2' });
    const issue = () => h.provider.issueKeyCopyChallenge(u.ctx, { action: 'save', copy });
    const a = await issue();
    await expect(h.provider.saveKeyCopy(u.ctx, copy, { challenge: a.challenge, signature: other.key.signText(a.challenge) })).rejects.toThrow(/signature/);
    await expect(h.provider.saveKeyCopy(u.ctx, copy, { challenge: a.challenge, signature: u.key.signText(a.challenge) })).rejects.toThrow(/challenge/);
    const b = await issue();
    await expect(
      h.provider.saveKeyCopy(u.ctx, { ...copy, wrappedKey: 'changed' }, { challenge: b.challenge, signature: u.key.signText(b.challenge) }),
    ).rejects.toThrow(/challenge/);
    const c = await issue();
    await expect(h.provider.saveKeyCopy(other.ctx, copy, { challenge: c.challenge, signature: other.key.signText(c.challenge) })).rejects.toThrow(/challenge/);
    const proof = { challenge: c.challenge, signature: u.key.signText(c.challenge) };
    expect(await h.provider.saveKeyCopy(u.ctx, copy, proof)).toBe(true);
    await expect(h.provider.saveKeyCopy(u.ctx, copy, proof)).rejects.toThrow(/challenge/);
    const copies = await h.store.listKeyCopies(u.ctx.uid);
    expect(copies.find((k) => k.copyId === 'pk-copy-1')?.wrappedKey).toBe('opaque-pk-ct');
    expect(copies).toHaveLength(3);
  });

  it('1b parallel deletes cannot remove both passkey copies', async () => {
    const h = makeHarness({ shares: SHARES });
    const u = await user(h);
    await h.saveCopy(u, junk({ copyId: 'pk-copy-2', refId: 'cred-2' }));
    const outcomes = await Promise.all(['pk-copy-1', 'pk-copy-2'].map((id) => h.store.removeKeyCopy(u.ctx.uid, id, false)));
    expect(outcomes.sort()).toEqual(['deleted', 'last_copy']);
  });

  it('2 needs a known starting balance and never counts money that was already there', async () => {
    const h = makeHarness({ shares: SHARES });
    const u = await user(h, false);
    await expect(deposit(h, u)).rejects.toMatchObject({ code: 'NEEDS_UNLOCK' });
    expect(h.calls.quote).toBe(0);
    await h.unlockUser(u.ctx, u.key);
    const d = await deposit(h, u);
    h.setStatus({ status: 'SUCCESS' });
    expect(await h.provider.reconcile(u.ctx, d.operationId!)).toMatchObject({ reconciled: false, reason: 'awaiting_confidential_balance' });
    h.setShares((BigInt(SHARES) * 2n).toString());
    expect(await h.provider.reconcile(u.ctx, d.operationId!)).toMatchObject({ state: 'CONFIRMED' });
  });

  it('2b allows one open operation and never confirms two deposits with one arrival', async () => {
    const h = makeHarness();
    const u = await user(h);
    const first = await deposit(h, u);
    const second = await deposit(h, u, randomUUID(), '15000000000000000000');
    expect(await stateOf(h, u, first.operationId!)).toBe('EXPIRED');
    h.setStatus({ status: 'SUCCESS' });
    await expect(deposit(h, u)).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(withdraw(h, u)).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    h.setShares(SHARES);
    expect(await h.provider.reconcile(u.ctx, second.operationId!)).toMatchObject({ state: 'CONFIRMED' });
    expect(await h.provider.reconcile(u.ctx, first.operationId!)).toMatchObject({ reconciled: false, reason: 'awaiting_confidential_balance' });
    h.setShares((BigInt(SHARES) * 2n).toString());
    expect(await h.provider.reconcile(u.ctx, first.operationId!)).toMatchObject({ state: 'CONFIRMED' });
  });

  it('3 refuses a quote for a different amount than requested', async () => {
    const h = makeHarness({ shares: SHARES });
    const u = await user(h);
    const quote = h.client.quote;
    h.client.quote = async (b) => h.quoteSigner.signQuote(b, { ...(await quote(b)).quote, amountIn: SHARES });
    await expect(withdraw(h, u, randomUUID(), '1000')).rejects.toThrow(/amount_in/);
    await expect(deposit(h, u)).rejects.toThrow(/amount_in/);
    expect(h.calls.generateIntent).toBe(0);
  });

  it.each([
    ['zero minimum', {}, { minAmountOut: '0' }],
    ['missing minimum', {}, { minAmountOut: undefined }],
    ['minimum below the agreed slippage', {}, { minAmountOut: '19000000000000000000' }],
    ['minimum above the output', {}, { minAmountOut: '19900000000000000000' }],
    ['missing output', {}, { amountOut: undefined }],
    ['changed slippage', { slippageTolerance: 5000 }, {}],
  ])('4 refuses a quote with %s', async (_name, req, over) => {
    const h = makeHarness({ shares: SHARES });
    const u = await user(h);
    const quote = h.client.quote;
    h.client.quote = async (b) => h.quoteSigner.signQuote({ ...b, ...req }, { ...(await quote(b)).quote, ...over });
    await expect(withdraw(h, u)).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    expect(h.calls.generateIntent).toBe(0);
  });

  it('5 keeps a sent withdrawal open when saving fails, then finishes it', async () => {
    const h = makeHarness({ shares: SHARES });
    const u = await user(h);
    const p = await withdraw(h, u);
    const update = h.store.updateOperation.bind(h.store);
    h.store.updateOperation = async (...args) => {
      if (args[3].state === 'SUBMITTED' || args[3].state === 'SUBMISSION_UNKNOWN') throw new Error('db down');
      return update(...args);
    };
    expect((await h.provider.submitEarnWithdrawal(u.ctx, p.operationId, signed(u, p.intentPayload))).state).toBe('SUBMISSION_UNKNOWN');
    expect(await stateOf(h, u, p.operationId)).toBe('AUTHORIZED');
    h.store.updateOperation = update;
    h.setStatus(PAID);
    expect((await h.provider.submitEarnWithdrawal(u.ctx, p.operationId, signed(u, p.intentPayload))).state).toBe('CONFIRMED');
    expect(h.calls.submitIntent).toBe(1);
  });

  it('5b only a definite rejection is final', async () => {
    for (const [error, state] of [
      [new OneClickError('rejected', 'ROUTE_UNSUPPORTED', undefined, 400), 'FAILED'],
      [new OneClickError('conflict', 'ROUTE_UNSUPPORTED', undefined, 409), 'SUBMISSION_UNKNOWN'],
      [new OneClickError('down', 'ONECLICK_UNAVAILABLE'), 'SUBMISSION_UNKNOWN'],
      [new Error('socket closed'), 'SUBMISSION_UNKNOWN'],
    ] as const) {
      const h = makeHarness({ shares: SHARES });
      const u = await user(h);
      const p = await withdraw(h, u);
      h.client.submitIntent = async () => {
        throw error;
      };
      await expect(h.provider.submitEarnWithdrawal(u.ctx, p.operationId, signed(u, p.intentPayload))).rejects.toBe(error);
      expect(await stateOf(h, u, p.operationId)).toBe(state);
    }
  });

  it('6 recovers a withdrawal left at AUTHORIZED by a crash without sending it again', async () => {
    const h = makeHarness({ shares: SHARES });
    const u = await user(h);
    const p = await withdraw(h, u);
    await h.store.updateOperation(u.ctx.uid, p.operationId, ['AWAITING_AUTHORIZATION'], { state: 'AUTHORIZED', updatedAt: new Date().toISOString() });
    await expect(h.provider.submitEarnWithdrawal(u.ctx, p.operationId, signed(u, p.intentPayload))).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    h.setStatus(PAID);
    expect(await h.provider.reconcile(u.ctx, p.operationId)).toMatchObject({ state: 'CONFIRMED' });
    expect(h.calls.submitIntent).toBe(0);
  });

  it('6b closes a withdrawal that never landed once its deadline has passed', async () => {
    const h = makeHarness({ shares: SHARES });
    const u = await user(h);
    const p = await withdraw(h, u);
    h.setSubmitBehavior('timeout');
    await expect(h.provider.submitEarnWithdrawal(u.ctx, p.operationId, signed(u, p.intentPayload))).rejects.toBeTruthy();
    expect(await h.provider.reconcile(u.ctx, p.operationId)).toMatchObject({ reconciled: false });
    h.setClock(Date.parse(p.quoteDeadline) + 11 * 60_000);
    expect(await h.provider.reconcile(u.ctx, p.operationId)).toMatchObject({ state: 'FAILED', reason: 'not_submitted' });
  });

  it('7 parallel requests use one real quote and one submission', async () => {
    const h = makeHarness({ shares: SHARES });
    const u = await user(h);
    const key = randomUUID();
    const results = await Promise.allSettled([1, 2, 3].map(() => deposit(h, u, key)));
    expect(h.calls.quote).toBe(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    const again = await deposit(h, u, key);
    expect(h.calls.quote).toBe(1);
    await expect(deposit(h, u, key, '1')).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    await expect(deposit(h, u, null)).rejects.toThrow(/requestKey/);
    expect(again.operationId).toBeTruthy();

    const p = await withdraw(h, u);
    await Promise.allSettled([1, 2, 3].map(() => h.provider.submitEarnWithdrawal(u.ctx, p.operationId, signed(u, p.intentPayload))));
    expect(h.calls.submitIntent).toBe(1);
    expect(await stateOf(h, u, p.operationId)).toBe('SUBMITTED');
  });

  it('7b a crashed request frees up without a second live quote', async () => {
    const h = makeHarness();
    const u = await user(h);
    const key = randomUUID();
    let finish: () => void = () => undefined;
    const quote = h.client.quote;
    h.client.quote = async (b) => {
      await new Promise<void>((resolve) => (finish = resolve));
      return quote(b);
    };
    const slow = deposit(h, u, key);
    slow.catch(() => undefined);
    while (!(await h.store.findOperationByRequestKey(u.ctx.uid, key))) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 50));
    await expect(deposit(h, u)).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    h.setClock(Date.parse('2026-12-27T12:03:00.000Z'));
    h.client.quote = quote;
    const next = await deposit(h, u);
    finish();
    await expect(slow).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    expect(await stateOf(h, u, next.operationId!)).toBe('PREPARED');
  });

  it('8 keeps a partial deposit open, expires an unpaid one and records a late payment', async () => {
    const h = makeHarness();
    const u = await user(h);
    const d = await deposit(h, u);
    h.setStatus({ status: 'INCOMPLETE_DEPOSIT' });
    expect(await h.provider.reconcile(u.ctx, d.operationId!)).toMatchObject({ reconciled: false, reason: 'incomplete_deposit' });
    h.setStatus({ status: 'PENDING_DEPOSIT' });
    h.setClock(Date.parse('2026-12-27T13:00:00.000Z'));
    expect(await h.provider.reconcile(u.ctx, d.operationId!)).toMatchObject({ state: 'EXPIRED', reason: 'unpaid' });
    expect(await h.store.hasUnfinishedOperations(u.ctx.uid)).toBe(false);
    h.setStatus({ status: 'SUCCESS' });
    h.setShares(SHARES);
    await h.unlockUser(u.ctx, u.key);
    for (let i = 0; i < 40 && (await stateOf(h, u, d.operationId!)) !== 'CONFIRMED'; i += 1) await new Promise((r) => setTimeout(r, 25));
    expect(await stateOf(h, u, d.operationId!)).toBe('CONFIRMED');
  });

  it('8b tells a refund apart from a failure', async () => {
    const h = makeHarness();
    const u = await user(h);
    const d = await deposit(h, u);
    h.setStatus({ status: 'REFUNDED' });
    expect(await h.provider.reconcile(u.ctx, d.operationId!)).toMatchObject({ state: 'FAILED', reason: 'refunded' });
  });

  it('9 holds a paid withdrawal for review when the receipt does not match', async () => {
    const h = makeHarness({
      shares: SHARES,
      bscRpc: makeBscRpc({ blockNumber: 60n, receiptBlock: 10n, status: '0x1', token: '0x55d398326f99059ff775485246999027b3197955', recipient: DEST, amount: 1n }),
    });
    const u = await user(h);
    const p = await withdraw(h, u);
    await h.provider.submitEarnWithdrawal(u.ctx, p.operationId, signed(u, p.intentPayload));
    h.setStatus(PAID);
    expect(await h.provider.reconcile(u.ctx, p.operationId)).toMatchObject({ reconciled: false, reason: 'receipt_review' });
    expect(await stateOf(h, u, p.operationId)).toBe('SUBMITTED');
  });

  (host ? it : it.skip)('10 and 11 protect key copies from rollback and from staff', async () => {
    const h = makeHarness();
    await user(h);
    const rollback = readFileSync(join(__dirname, '../../../packages/db/migrations/0130_near_confidential_earn.rollback.sql'), 'utf8');
    const c = await admin!.connect();
    try {
      await expect(c.query(rollback)).rejects.toThrow(/signers exist/);
      await c.query('rollback');
      await c.query('set role obiba_ops');
      await expect(c.query('select * from ops.savings_earn_key_copies')).rejects.toThrow(/permission denied/);
      await expect(c.query('select signed_quote_json from ops.savings_earn_operations')).rejects.toThrow(/permission denied/);
      await expect(c.query('select id, state, reason from ops.savings_earn_operations')).resolves.toBeTruthy();
    } finally {
      await c.query('reset role');
      c.release();
    }
  });
});
