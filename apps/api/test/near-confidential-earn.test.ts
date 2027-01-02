import { decideFee } from '@obiba/domain';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  ConfidentialSavingsRegistry,
  ERC20_TRANSFER_TOPIC,
  INTENTS_FAR_SALT_HEX,
  INTENTS_NEAR_SALT_HEX,
  MAX_QUOTE_DEADLINE_EXTENSION_MS,
  MAX_WITHDRAWAL_AUTH_WINDOW_MS,
  OneClickError,
  PRIVATE_USDC_ASSET_ID,
  confidentialImtAssetId,
  defaultEarnInstrument,
  deriveEd25519SignerId,
  quoteHash,
  type ConfidentialSavingsProvider,
  type QuoteRequest,
  type QuoteResponse,
  type SavingsContext,
  type VaultRpcClient,
} from '@obiba/intents';
import {
  InMemoryNearConfidentialEarnStore,
  NearConfidentialEarnProvider,
  type BscReceiptRpc,
  type EarnKeyCopyInput,
  type NearConfidentialClient,
  type NearConfidentialEarnConfig,
} from '../src/modules/savings/near-confidential.provider';
import { SavingsProviders } from '../src/modules/savings.resolver';
import { ConfidentialPayoutRouting } from '../src/modules/savings/routing';

const LIVE_BALANCE_FILTER =
  'imt:51e8f94d77b5e90dc9852ca6113771e11e8382ce69473a75e313e41665de7cbe:nep141:base-0x0bb69b79bc829e1cfcc34a740110886d98d2bd14.omft.near';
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

function signed(key: { publicKey: string; signText(text: string): string }, payload: string) {
  return { standard: 'raw_ed25519', payload, public_key: key.publicKey, signature: key.signText(payload) };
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
  cash?: string;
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
  const store = new InMemoryNearConfidentialEarnStore();
  const gt = defaultEarnInstrument();
  let currentCash = overrides.cash ?? '0';
  let lastBody: QuoteRequest | null = null;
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
        balances: [
          ...(matches ? [{ tokenId: gt.assetId, available: currentShares, source: 'private' as const }] : []),
          ...(!tokenIds?.length || tokenIds.includes(confidentialImtAssetId(PRIVATE_USDC_ASSET_ID)) ? [{ tokenId: PRIVATE_USDC_ASSET_ID, available: currentCash, source: 'private' as const }] : []),
        ],
      };
    },
    async quote(body) {
      calls.quote += 1;
      lastBody = body;
      const isRedeem = body.depositType === 'CONFIDENTIAL_INTENTS';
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
              [confidentialImtAssetId(lastBody!.originAsset)]: lastBody!.amount,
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
    fees: { decide: async (kind) => decideFee(kind, 100, 'fees.near') },
  });

  async function setupUser(uid: string, kitRef = 'kit-pub-active-1') {
    const ctx = makeCtx(uid);
    const key = makeEd25519Key();
    store.setActiveRecoveryKit(uid, kitRef);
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
    setCash(s: string) {
      currentCash = s;
    },
    lastBody: () => lastBody!,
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

describe('NearConfidentialEarnProvider Stage 2 backend guarantees', () => {
  it('omits near-confidential-earn from SavingsProviders registry when NEAR_CONFIDENTIAL_EARN_ENABLED is false', () => {
    const baseConfig = {
      NEAR_CONFIDENTIAL_EARN_ENABLED: false,
      NEAR_NETWORK: 'mainnet',
      STELLAR_NETWORK: 'testnet',
      STARKNET_NETWORK: 'sepolia',
      STARKNET_RPC_URL: '',
      ONECLICK_BASE_URL: 'https://1click.chaindefuser.com',
      ONECLICK_API_KEY: null,
      ONECLICK_QUOTE_PUBLIC_KEY: null,
      ONECLICK_FEE_RECIPIENT: null,
      BASE_RPC_PRIMARY_URL: 'https://mainnet.base.org',
      BASE_RPC_SECONDARY_URL: 'https://base-rpc.publicnode.com',
      BSC_RPC_URL: 'https://bsc-dataseed.binance.org',
    };
    const routing = new ConfidentialPayoutRouting();
    const disabled = new SavingsProviders({} as never, {} as never, {} as never, baseConfig as never, routing, {} as never);
    expect(disabled.registry.list().map((p) => p.id)).toEqual(['stellar-confidential', 'starknet-strk20']);

    const enabled = new SavingsProviders(
      {} as never,
      {} as never,
      {} as never,
      { ...baseConfig, NEAR_CONFIDENTIAL_EARN_ENABLED: true } as never,
      new ConfidentialPayoutRouting(),
      {} as never,
    );
    expect(enabled.registry.list().map((p) => p.id)).toEqual([
      'stellar-confidential',
      'starknet-strk20',
      'near-confidential-earn',
    ]);
  });

  it('registers signer only with valid Ed25519 challenge signature, derives signerId from stored key, and refuses overwrite', async () => {
    const h = makeHarness();
    const ctx = makeCtx('uid-alice');
    const key = makeEd25519Key();
    const otherKey = makeEd25519Key();
    h.store.setActiveRecoveryKit('uid-alice', 'kit-active-1');

    const { challenge } = await h.provider.issueSignerChallenge(ctx, key.publicKey);
    await expect(
      h.provider.registerSigner(ctx, {
        publicKey: key.publicKey,
        challenge,
        signature: otherKey.signText(challenge),
        passkeyCopy: { copyId: 'pk-1', kind: 'passkey', refId: 'c1', wrappedKey: 'ct', wrapIv: 'iv' },
        kitCopy: { copyId: 'k-1', kind: 'kit', refId: 'kit-active-1', wrappedKey: 'ct', wrapIv: 'iv', ephemeralPub: 'epk' },
      }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_NOT_READY' });

    const registered = await h.provider.registerSigner(ctx, {
      publicKey: key.publicKey,
      challenge,
      signature: key.signText(challenge),
      passkeyCopy: { copyId: 'pk-1', kind: 'passkey', refId: 'c1', wrappedKey: 'ct', wrapIv: 'iv' },
      kitCopy: { copyId: 'k-1', kind: 'kit', refId: 'kit-active-1', wrappedKey: 'ct', wrapIv: 'iv', ephemeralPub: 'epk' },
    });
    expect(registered.signerId).toBe(key.signerId);

    const account = await h.provider.describeAccount(ctx);
    expect(account.accountRef).toBe(key.signerId);
    expect(account.status).toBe('ACTIVE');

    await expect(h.provider.issueSignerChallenge(ctx, otherKey.publicKey)).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
  });

  it('enforces per-user isolation and refuses Business scope and payroll routing', async () => {
    const h = makeHarness({ shares: '17697876644690414990237489' });
    const alice = await h.setupUser('uid-alice');
    const bob = await h.setupUser('uid-bob');
    await h.unlockUser(alice.ctx, alice.key);

    const aliceAcct = await h.provider.describeAccount(alice.ctx);
    const aliceBal = await h.provider.readBalance(alice.ctx, aliceAcct);
    expect(aliceBal.availableUnits).toBe('19894827');

    const bobAcct = await h.provider.describeAccount(bob.ctx);
    const bobBal = await h.provider.readBalance(bob.ctx, bobAcct);
    expect(bobBal.needsUnlock).toBe(true);
    expect(bobBal.availableUnits).toBeNull();

    const prep = await h.provider.prepareEarnWithdrawal(alice.ctx, {
      destinationKey: 'USDT_BSC',
      shareAmountUnits: '17697876644690414990237489',
      destinationAddress: '0x2222222222222222222222222222222222222222',
      requestKey: '11111111-1111-4111-8111-111111111111',
    });

    await expect(
      h.provider.submitEarnWithdrawal(bob.ctx, prep.operationId, {
        standard: 'raw_ed25519',
        payload: prep.intentPayload,
        public_key: bob.key.publicKey,
        signature: bob.key.signText(prep.intentPayload),
      }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_NOT_READY' });

    expect(await h.provider.reconcile(bob.ctx, prep.operationId)).toMatchObject({ reconciled: false, reason: 'not_found' });
    await h.saveCopy(alice, {
      copyId: 'alice-only-copy',
      kind: 'passkey',
      refId: 'cred-alice-2',
      wrappedKey: 'ct',
      wrapIv: 'iv',
    });
    expect(await h.deleteCopy(bob, 'alice-only-copy')).toBe(false);
    const aliceRecord = await h.provider.readSignerRecord(alice.ctx);
    expect(aliceRecord.copies.some((c) => c.copyId === 'alice-only-copy')).toBe(true);

    const biz = makeBusinessCtx('uid-alice');
    const bizDesc = await h.provider.describeAccount(biz);
    expect(bizDesc.status).toBe('ABSENT');
    expect(bizDesc.unavailableReason).toBe('unsupported_scope');
    await expect(h.provider.readBalance(biz, bizDesc)).rejects.toMatchObject({ code: 'SCOPE_UNSUPPORTED' });
    await expect(h.provider.quoteEarnDeposit(biz, {
      originKey: 'USDT_BSC',
      amountUnits: '20000000000000000000',
      refundAddress: '0x2222222222222222222222222222222222222222',
      dry: true,
    })).rejects.toMatchObject({ code: 'SCOPE_UNSUPPORTED' });
    const route = await h.provider.resolvePayoutRoute(biz, { reference: 'emp-1', uid: 'uid-alice', handle: null });
    expect(route.ready).toBe(false);
    expect(route.unavailableReason).toBe('unsupported');
  });

  it('takes deposits with only a passkey copy and blocks deleting last copy unless balance is verified zero with no unfinished ops', async () => {
    const h = makeHarness({ shares: '17697876644690414990237489' });
    const alice = await h.setupUser('uid-alice', 'kit-v1');

    h.store.setActiveRecoveryKit('uid-alice', 'kit-v2');
    await h.saveCopy(alice, {
      copyId: 'kit-copy-2',
      kind: 'kit',
      refId: 'kit-v2',
      wrappedKey: 'ct2',
      wrapIv: 'iv2',
      ephemeralPub: 'epk2',
    });

    const dryQuote = await h.provider.quoteEarnDeposit(alice.ctx, {
      originKey: 'USDT_BSC',
      amountUnits: '20000000000000000000',
      refundAddress: '0x2222222222222222222222222222222222222222',
      dry: true,
    });
    expect(dryQuote.dry).toBe(true);

    await expect(h.deleteCopy(alice, 'pk-copy-1')).rejects.toMatchObject({ code: 'BALANCE_UNAVAILABLE' });
    await expect(h.deleteCopy(alice, 'kit-copy-2')).rejects.toMatchObject({ code: 'BALANCE_UNAVAILABLE' });

    await h.unlockUser(alice.ctx, alice.key);
    await expect(h.deleteCopy(alice, 'pk-copy-1')).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });

    h.setShares('0');
    await h.provider.quoteEarnDeposit(alice.ctx, {
      originKey: 'USDT_BSC',
      amountUnits: '20000000000000000000',
      refundAddress: '0x2222222222222222222222222222222222222222',
      dry: false,
      requestKey: '22222222-2222-4222-8222-222222222222',
    });
    await expect(h.deleteCopy(alice, 'pk-copy-1')).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });

    const ops = await h.store.listOperations('uid-alice', 10);
    h.setStatus({ status: 'REFUNDED' });
    await h.provider.reconcile(alice.ctx, ops[0]!.id);
    expect(await h.deleteCopy(alice, 'pk-copy-1')).toBe(true);
  });

  it('handles deposit idempotency, confidential balance completion proof, refunds, partial deposits, and session expiry', async () => {
    const h = makeHarness({ shares: '0' });
    const alice = await h.setupUser('uid-alice');
    await h.unlockUser(alice.ctx, alice.key);

    const q1 = await h.provider.quoteEarnDeposit(alice.ctx, {
      originKey: 'USDT_BSC',
      amountUnits: '20000000000000000000',
      refundAddress: '0x2222222222222222222222222222222222222222',
      dry: false,
      requestKey: '33333333-3333-4333-8333-333333333333',
    });
    const q2 = await h.provider.quoteEarnDeposit(alice.ctx, {
      originKey: 'USDT_BSC',
      amountUnits: '20000000000000000000',
      refundAddress: '0x2222222222222222222222222222222222222222',
      dry: false,
      requestKey: '33333333-3333-4333-8333-333333333333',
    });
    expect(q1.operationId).toBe(q2.operationId);
    expect(h.calls.quote).toBe(1);

    h.setStatus({ status: 'SUCCESS' });
    const r1 = await h.provider.reconcile(alice.ctx, q1.operationId!);
    expect(r1).toMatchObject({ reconciled: false, reason: 'awaiting_confidential_balance' });

    h.setShares('17697876644690414990237489');
    const r2 = await h.provider.reconcile(alice.ctx, q1.operationId!);
    expect(r2).toMatchObject({ reconciled: true, state: 'CONFIRMED' });

    const qPartial = await h.provider.quoteEarnDeposit(alice.ctx, {
      originKey: 'USDT_BSC',
      amountUnits: '20000000000000000000',
      refundAddress: '0x2222222222222222222222222222222222222222',
      dry: false,
      requestKey: '44444444-4444-4444-8444-444444444444',
    });
    h.setStatus({ status: 'INCOMPLETE_DEPOSIT' });
    expect(await h.provider.reconcile(alice.ctx, qPartial.operationId!)).toMatchObject({ reconciled: false, reason: 'incomplete_deposit' });

    h.setBalancesBehavior('expired');
    const acct = await h.provider.describeAccount(alice.ctx);
    const bal = await h.provider.readBalance(alice.ctx, acct);
    expect(bal.needsUnlock).toBe(true);
    expect(bal.availableUnits).toBeNull();
  });

  it('returns balance unavailable (never zero) when Base RPCs disagree', async () => {
    const h = makeHarness({ shares: '17697876644690414990237489', vaultDisagree: true });
    const alice = await h.setupUser('uid-alice');
    await h.unlockUser(alice.ctx, alice.key);
    const acct = await h.provider.describeAccount(alice.ctx);
    const bal = await h.provider.readBalance(alice.ctx, acct);
    expect(bal.availableUnits).toBeNull();
    expect(bal.unavailableReason).toBe('balance_unavailable');
    expect(bal.needsUnlock).toBe(false);
  });

  it('validates withdrawal intent before returning, enforces 5m expiry, byte-for-byte match, timeout recovery, and BSC receipt proof', async () => {
    const startMs = Date.parse('2026-12-27T12:00:00.000Z');
    const h = makeHarness({ nowMs: startMs, shares: '17697876644690414990237489' });
    const alice = await h.setupUser('uid-alice');

    h.setTamperGeneratedIntent((raw) => raw.replace('intents.far', 'intents.near'));
    await expect(
      h.provider.prepareEarnWithdrawal(alice.ctx, {
        destinationKey: 'USDT_BSC',
        shareAmountUnits: '17697876644690414990237489',
        destinationAddress: '0x2222222222222222222222222222222222222222',
        requestKey: '55555555-5555-4555-8555-555555555555',
      }),
    ).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });

    h.setTamperGeneratedIntent(null);
    const prep1 = await h.provider.prepareEarnWithdrawal(alice.ctx, {
      destinationKey: 'USDT_BSC',
      shareAmountUnits: '17697876644690414990237489',
      destinationAddress: '0x2222222222222222222222222222222222222222',
      requestKey: '66666666-6666-4666-8666-666666666666',
    });
    expect(prep1.destinationAddress).toBe('0x2222222222222222222222222222222222222222');
    expect(prep1.minOutUnits).toBe('19602000000000000000');
    expect(prep1.authExpiresAt).toBe(new Date(startMs + MAX_WITHDRAWAL_AUTH_WINDOW_MS).toISOString());

    const quoteCallsBefore = h.calls.quote;
    const prep2 = await h.provider.prepareEarnWithdrawal(alice.ctx, {
      destinationKey: 'USDT_BSC',
      shareAmountUnits: '17697876644690414990237489',
      destinationAddress: '0x2222222222222222222222222222222222222222',
      requestKey: '66666666-6666-4666-8666-666666666666',
    });
    expect(prep2.operationId).toBe(prep1.operationId);
    expect(h.calls.quote).toBe(quoteCallsBefore);

    const tamperedPayload = `${prep1.intentPayload} `;
    await expect(
      h.provider.submitEarnWithdrawal(alice.ctx, prep1.operationId, {
        standard: 'raw_ed25519',
        payload: tamperedPayload,
        public_key: alice.key.publicKey,
        signature: alice.key.signText(tamperedPayload),
      }),
    ).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });

    await expect(
      h.provider.submitEarnWithdrawal(alice.ctx, prep1.operationId, {
        standard: 'raw_ed25519',
        payload: prep1.intentPayload,
        public_key: alice.key.publicKey,
        signature: `ed25519:${b58Encode(Buffer.alloc(64, 9))}`,
      }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_NOT_READY' });

    const validSigned = {
      standard: 'raw_ed25519',
      payload: prep1.intentPayload,
      public_key: alice.key.publicKey,
      signature: alice.key.signText(prep1.intentPayload),
    };

    h.setSubmitBehavior('timeout');
    await expect(h.provider.submitEarnWithdrawal(alice.ctx, prep1.operationId, validSigned)).rejects.toMatchObject({
      code: 'ONECLICK_UNAVAILABLE',
    });
    expect(h.calls.submitIntent).toBe(1);

    h.setStatus({ status: 'PROCESSING' });
    const afterTimeout = await h.provider.submitEarnWithdrawal(alice.ctx, prep1.operationId, validSigned);
    expect(afterTimeout.state).toBe('SUBMITTED');
    expect(h.calls.submitIntent).toBe(1);

    h.setStatus({ status: 'SUCCESS' });
    expect(await h.provider.reconcile(alice.ctx, prep1.operationId)).toMatchObject({
      reconciled: false,
      reason: 'awaiting_bsc_tx_hash',
    });

    const validBscTx = `0x${'a'.repeat(64)}`;
    h.setStatus({ status: 'SUCCESS', swapDetails: { destinationChainTxHashes: [{ hash: validBscTx }] } });
    expect(await h.provider.reconcile(alice.ctx, prep1.operationId)).toMatchObject({
      reconciled: true,
      state: 'CONFIRMED',
      txRef: validBscTx,
    });

    const prepExp = await h.provider.prepareEarnWithdrawal(alice.ctx, {
      destinationKey: 'USDT_BSC',
      shareAmountUnits: '17697876644690414990237489',
      destinationAddress: '0x2222222222222222222222222222222222222222',
      requestKey: '77777777-7777-4777-8777-777777777777',
    });
    h.setClock(startMs + MAX_WITHDRAWAL_AUTH_WINDOW_MS + 1_000);
    await expect(
      h.provider.submitEarnWithdrawal(alice.ctx, prepExp.operationId, {
        standard: 'raw_ed25519',
        payload: prepExp.intentPayload,
        public_key: alice.key.publicKey,
        signature: alice.key.signText(prepExp.intentPayload),
      }),
    ).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
  });

  it('aggregates Stellar, Starknet, and Near Earn balances without double counting', async () => {
    const h = makeHarness({ shares: '17697876644690414990237489' });
    const alice = await h.setupUser('uid-alice');
    await h.unlockUser(alice.ctx, alice.key);

    const makeStub = (id: string, units: string): ConfidentialSavingsProvider => ({
      id,
      chain: id === 'stellar-confidential' ? 'stellar' : 'starknet',
      maturity: 'production_ready',
      capabilities: {
        supportsDeposits: true,
        supportsPrivateTransfers: false,
        supportsWithdrawals: true,
        supportsViewingKeyCustody: false,
        supportsViewingKeyRecovery: false,
        requiresDeviceAuthorization: true,
        serverObservableBalance: true,
        serverObservableHistory: true,
        supportsReconciliation: false,
      },
      async describeAccount(ctx) {
        return {
          providerId: id,
          accountRef: `${id}-ref`,
          accountAddress: `${id}-addr`,
          status: 'ACTIVE',
          scope: ctx.scope,
          chain: this.chain,
          network: 'mainnet',
          privacyMode: 'confidential',
          asset: { symbol: 'USDC', decimals: 6, contract: null, issuer: null },
          balanceSource: 'CUSTODY',
          balanceRole: 'PRODUCT_BALANCE',
          custody: 'DEVICE_KEYS',
          maturity: 'production_ready',
          deviceFlow: 'stub',
          addableUnits: null,
          supportedVerbs: ['ADD', 'WITHDRAW'],
          unavailableReason: null,
        };
      },
      async readBalance() {
        return {
          providerId: id,
          accountRef: `${id}-ref`,
          decimals: 6,
          availableUnits: units,
          pendingUnits: '0',
          confirmedUnits: units,
          unshieldedUnits: '0',
          source: 'CUSTODY',
          role: 'PRODUCT_BALANCE',
          verifiedAt: '2026-12-27T12:00:00.000Z',
          stale: false,
          unavailableReason: null,
          needsUnlock: false,
        };
      },
      async readHistory() {
        return [];
      },
      async resolvePayoutRoute(_ctx, r) {
        return { providerId: id, reference: r.reference, recipientRef: null, rail: 'none', ready: false, requiresRecipientSetup: false, unavailableReason: 'unsupported' };
      },
      async prepareOperation() {
        throw new Error('not used');
      },
    });

    const registry = new ConfidentialSavingsRegistry([
      makeStub('stellar-confidential', '10000000'),
      makeStub('starknet-strk20', '25000000'),
      h.provider,
    ]);
    const agg = await registry.aggregate(alice.ctx);
    expect(agg.balance.complete).toBe(true);
    expect(agg.balance.totalUnits).toBe('54894827');
    expect(agg.balance.availableUnits).toBe('54894827');
    expect(agg.balance.sources.map((s) => [s.providerId, s.availableUnits, s.counted])).toEqual([
      ['stellar-confidential', '10000000', true],
      ['starknet-strk20', '25000000', true],
      ['near-confidential-earn', '19894827', true],
    ]);
  });

  it('supports backward-compatible authorizeOperation, pendingAuthorization, own-record history, and withdrawal when Earn is switched off', async () => {
    const h = makeHarness({ enabled: true, shares: '17697876644690414990237489' });
    const alice = await h.setupUser('uid-alice');
    const prep = await h.provider.prepareEarnWithdrawal(alice.ctx, {
      destinationKey: 'USDT_BSC',
      shareAmountUnits: '17697876644690414990237489',
      destinationAddress: '0x2222222222222222222222222222222222222222',
      requestKey: '88888888-8888-4888-8888-888888888888',
    });

    const pending = await h.provider.pendingAuthorization(alice.ctx);
    expect(pending?.requestId).toBe(prep.operationId);
    expect(pending?.payload.destinationAddress).toBe('0x2222222222222222222222222222222222222222');

    const signed = {
      standard: 'raw_ed25519',
      payload: prep.intentPayload,
      public_key: alice.key.publicKey,
      signature: alice.key.signText(prep.intentPayload),
    };
    const ok = await h.provider.authorizeOperation(alice.ctx, {
      digest: prep.operationId,
      signature: [signed.signature],
      payloadJson: JSON.stringify(signed),
    });
    expect(ok).toBe(true);

    const acct = await h.provider.describeAccount(alice.ctx);
    const history = await h.provider.readHistory(alice.ctx, acct, 10);
    expect(history).toHaveLength(1);
    expect(history[0]?.verb).toBe('WITHDRAW');
    expect(history[0]?.state).toBe('SUBMITTED');

    const disabledHarness = makeHarness({ enabled: false, shares: '17697876644690414990237489' });
    await disabledHarness.store.createSignerWithCopies(
      'uid-existing',
      { uid: 'uid-existing', publicKey: alice.key.publicKey, signerId: alice.key.signerId, earnOn: false, emptyAt: null, createdAt: '2026-12-27T11:00:00.000Z' },
      [
        { uid: 'uid-existing', copyId: 'pk-1', kind: 'passkey', refId: 'c1', wrappedKey: 'ct', wrapIv: 'iv', ephemeralPub: null, createdAt: '2026-12-27T11:00:00.000Z' },
      ],
    );
    const existingCtx = makeCtx('uid-existing');
    const existingDesc = await disabledHarness.provider.describeAccount(existingCtx);
    expect(existingDesc.status).toBe('ACTIVE');
    expect(existingDesc.supportedVerbs).toEqual(['WITHDRAW']);
    const unlocked = await disabledHarness.unlockUser(existingCtx, alice.key);
    expect(unlocked.authenticated).toBe(true);
    const w = await disabledHarness.provider.prepareEarnWithdrawal(existingCtx, {
      destinationKey: 'USDT_BSC',
      shareAmountUnits: '17697876644690414990237489',
      destinationAddress: '0x2222222222222222222222222222222222222222',
      requestKey: '99999999-9999-4999-8999-999999999999',
    });
    expect(w.state).toBe('AWAITING_AUTHORIZATION');
  });

  describe('one private balance with Earn on or off', () => {
    const SHARES = '17697876644690414990237489';
    const WALLET = '0x2222222222222222222222222222222222222222';
    const key = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

    it('adds resting and earning money together and shows both parts', async () => {
      const h = makeHarness({ shares: SHARES, cash: '7000000' });
      const alice = await h.setupUser('uid-alice');
      expect(await h.provider.readPosition(alice.ctx)).toMatchObject({ on: false, balanceUnits: null, needsUnlock: true });
      await h.unlockUser(alice.ctx, alice.key);
      const position = await h.provider.readPosition(alice.ctx);
      expect(position).toMatchObject({ balanceUnits: '7000000', earningShares: SHARES, needsUnlock: false });
      const balance = await h.provider.readBalance(alice.ctx, await h.provider.describeAccount(alice.ctx));
      expect(balance.availableUnits).toBe((7000000n + BigInt(position.earningUnits!)).toString());
    });

    it('lands a deposit in the balance and confirms it from that token only', async () => {
      const h = makeHarness({ shares: '0', cash: '0' });
      const alice = await h.setupUser('uid-alice');
      await h.unlockUser(alice.ctx, alice.key);
      const q = await h.provider.quoteEarnDeposit(alice.ctx, { originKey: 'USDT_BSC', amountUnits: '20000000000000000000', refundAddress: WALLET, dry: false, requestKey: key(1), into: 'BALANCE' });
      expect(h.lastBody()).toMatchObject({ destinationAsset: PRIVATE_USDC_ASSET_ID, recipientType: 'CONFIDENTIAL_INTENTS', recipient: alice.key.signerId });
      h.setStatus({ status: 'SUCCESS' });
      h.setShares(SHARES);
      expect(await h.provider.reconcile(alice.ctx, q.operationId!)).toMatchObject({ reconciled: false });
      h.setCash(SHARES);
      expect(await h.provider.reconcile(alice.ctx, q.operationId!)).toMatchObject({ reconciled: true, state: 'CONFIRMED' });
    });

    it.each([[true, '20000000'], [false, SHARES]] as const)('moves money inside the same account when switched to %s', async (on, amountUnits) => {
      const h = makeHarness({ shares: SHARES, cash: '20000000' });
      const alice = await h.setupUser('uid-alice');
      await h.unlockUser(alice.ctx, alice.key);
      const prepared = await h.provider.prepareSwitch(alice.ctx, { on, amountUnits, requestKey: key(2) });
      expect(prepared).toMatchObject({ destinationKey: on ? 'BALANCE' : 'EARN', destinationAddress: alice.key.signerId, amountIn: amountUnits });
      expect(h.lastBody()).toMatchObject({ recipientType: 'CONFIDENTIAL_INTENTS', recipient: alice.key.signerId, refundTo: alice.key.signerId });
      const sent = await h.provider.submitEarnWithdrawal(alice.ctx, prepared.operationId, signed(alice.key, prepared.intentPayload));
      expect(sent.state).toBe('SUBMITTED');
      h.setStatus({ status: 'SUCCESS' });
      expect(await h.provider.reconcile(alice.ctx, prepared.operationId)).toMatchObject({ reconciled: true, state: 'CONFIRMED' });
    });

    it('returns money to the account when a move is refunded and replaces an unsigned one', async () => {
      const h = makeHarness({ shares: SHARES, cash: '20000000' });
      const alice = await h.setupUser('uid-alice');
      await h.unlockUser(alice.ctx, alice.key);
      const first = await h.provider.prepareSwitch(alice.ctx, { on: true, amountUnits: '20000000', requestKey: key(3) });
      const second = await h.provider.prepareSwitch(alice.ctx, { on: true, amountUnits: '20000000', requestKey: key(4) });
      await expect(h.provider.submitEarnWithdrawal(alice.ctx, first.operationId, signed(alice.key, first.intentPayload))).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
      await h.provider.submitEarnWithdrawal(alice.ctx, second.operationId, signed(alice.key, second.intentPayload));
      h.setStatus({ status: 'REFUNDED' });
      expect(await h.provider.reconcile(alice.ctx, second.operationId)).toMatchObject({ state: 'FAILED', reason: 'refunded' });
    });

    it('turns on only with the minimum, and is marked on only while money is going in or already there', async () => {
      const h = makeHarness({ shares: '0', cash: '20000000' });
      const alice = await h.setupUser('uid-alice');
      await h.unlockUser(alice.ctx, alice.key);
      await expect(h.provider.prepareSwitch(alice.ctx, { on: true, amountUnits: '11999999', requestKey: key(20) })).rejects.toMatchObject({ code: 'UNSUPPORTED_VERB' });
      await expect(h.provider.setEarnOn(alice.ctx, true)).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
      const prepared = await h.provider.prepareSwitch(alice.ctx, { on: true, amountUnits: '12000000', requestKey: key(21) });
      await expect(h.provider.setEarnOn(alice.ctx, true)).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
      await h.provider.submitEarnWithdrawal(alice.ctx, prepared.operationId, signed(alice.key, prepared.intentPayload));
      expect(await h.provider.setEarnOn(alice.ctx, true)).toBe(true);
      expect(await h.provider.setEarnOn(alice.ctx, false)).toBe(false);
    });

    it('charges Obiba only when money leaves, never for adding, Earn on or Earn off', async () => {
      const h = makeHarness({ shares: SHARES, cash: '20000000' });
      const alice = await h.setupUser('uid-alice');
      await h.unlockUser(alice.ctx, alice.key);
      await h.provider.prepareSwitch(alice.ctx, { on: true, amountUnits: '20000000', requestKey: key(30) });
      expect(h.lastBody()!.appFees).toBeUndefined();
      await h.provider.prepareSwitch(alice.ctx, { on: false, amountUnits: SHARES, requestKey: key(31) });
      expect(h.lastBody()!.appFees).toBeUndefined();
      for (const [from, k] of [['BALANCE', 32], ['EARN', 33]] as const) {
        const out = await h.provider.prepareEarnWithdrawal(alice.ctx, { destinationKey: 'USDT_BSC', shareAmountUnits: '20000000', destinationAddress: WALLET, requestKey: key(k), from });
        expect(h.lastBody()!.appFees).toEqual([{ recipient: 'fees.near', fee: 100 }]);
        expect(out).toMatchObject({ obibaFeeBps: 100 });
      }
      const added = makeHarness();
      const bob = await added.setupUser('uid-bob');
      await added.unlockUser(bob.ctx, bob.key);
      await added.provider.quoteEarnDeposit(bob.ctx, { originKey: 'USDT_BSC', amountUnits: '20000000000000000000', refundAddress: WALLET, dry: false, requestKey: key(34), into: 'BALANCE' });
      expect(added.lastBody()!.appFees).toBeUndefined();
    });

    it('takes money from the Public balance and only ever returns it there', async () => {
      const h = makeHarness({ cash: '0' });
      const alice = await h.setupUser('uid-alice');
      await h.unlockUser(alice.ctx, alice.key);
      h.store.publicAccounts.set('uid-alice', 'alice.obibajk.near');
      const ask = (refundAddress: string, n: number) => h.provider.quoteEarnDeposit(alice.ctx, { originKey: 'PUBLIC_BALANCE', amountUnits: '15000000', refundAddress, dry: false, requestKey: key(n), into: 'BALANCE' });
      await expect(ask('mallory.near', 5)).rejects.toMatchObject({ code: 'UNSUPPORTED_VERB' });
      const q = await ask('alice.obibajk.near', 6);
      expect(h.lastBody()).toMatchObject({ originAsset: PRIVATE_USDC_ASSET_ID, destinationAsset: PRIVATE_USDC_ASSET_ID, refundTo: 'alice.obibajk.near', recipientType: 'CONFIDENTIAL_INTENTS' });
      expect(h.lastBody()!.appFees).toBeUndefined();
      expect(q.operationId).toBeTruthy();
    });

    it('asks for a payment note on networks that need one and refuses an answer without it', async () => {
      const h = makeHarness({ cash: '0' });
      const alice = await h.setupUser('uid-alice');
      await h.unlockUser(alice.ctx, alice.key);
      const refundAddress = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
      await expect(h.provider.quoteEarnDeposit(alice.ctx, { originKey: 'USDC_STELLAR', amountUnits: '200000000', refundAddress, dry: false, requestKey: key(7), into: 'BALANCE' })).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
      expect(h.lastBody()).toMatchObject({ depositMode: 'MEMO', refundTo: refundAddress });
      await expect(h.provider.quoteEarnDeposit(alice.ctx, { originKey: 'SOL', amountUnits: '1', refundAddress, dry: true, into: 'BALANCE' })).rejects.toMatchObject({ code: 'UNSUPPORTED_VERB' });
    });

    it('moves money to the Public balance free of charge and finishes only when it has arrived', async () => {
      const h = makeHarness({ cash: '20000000' });
      const alice = await h.setupUser('uid-alice');
      await h.unlockUser(alice.ctx, alice.key);
      h.store.publicAccounts.set('uid-alice', 'alice.obibajk.near');
      const ask = (destinationAddress: string, n: number) => h.provider.prepareEarnWithdrawal(alice.ctx, { destinationKey: 'PUBLIC_BALANCE', shareAmountUnits: '5000000', destinationAddress, requestKey: key(n), from: 'BALANCE' });
      await expect(ask('mallory.near', 8)).rejects.toMatchObject({ code: 'UNSUPPORTED_VERB' });
      const out = await ask('alice.obibajk.near', 9);
      expect(h.lastBody()).toMatchObject({ recipient: 'alice.obibajk.near', recipientType: 'DESTINATION_CHAIN', destinationAsset: PRIVATE_USDC_ASSET_ID });
      expect(h.lastBody()!.appFees).toBeUndefined();
      await h.provider.submitEarnWithdrawal(alice.ctx, out.operationId, signed(alice.key, out.intentPayload));
      h.setStatus({ status: 'SUCCESS', swapDetails: { destinationChainTxHashes: [{ hash: 'near-tx' }] } });
      expect(await h.provider.reconcile(alice.ctx, out.operationId)).toMatchObject({ reconciled: false, reason: 'awaiting_public_balance' });
      h.store.publicArrivals.set('uid-alice', { txHash: 'near-tx', units: BigInt(out.minOutUnits) });
      expect(await h.provider.reconcile(alice.ctx, out.operationId)).toMatchObject({ reconciled: true, state: 'CONFIRMED', txRef: 'near-tx' });
    });

    it('never reuses one request for the other pocket', async () => {
      const h = makeHarness({ shares: SHARES, cash: '20000000' });
      const alice = await h.setupUser('uid-alice');
      await h.unlockUser(alice.ctx, alice.key);
      const input = { destinationKey: 'USDT_BSC', shareAmountUnits: '20000000', destinationAddress: WALLET, requestKey: key(5) };
      await h.provider.prepareEarnWithdrawal(alice.ctx, { ...input, from: 'BALANCE' });
      expect(h.lastBody()).toMatchObject({ originAsset: PRIVATE_USDC_ASSET_ID, recipientType: 'DESTINATION_CHAIN', recipient: WALLET });
      await expect(h.provider.prepareEarnWithdrawal(alice.ctx, { ...input, from: 'EARN' })).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    });

    it('can be turned off but not on while Earn is disabled, and never for a business', async () => {
      const h = makeHarness({ enabled: false, shares: SHARES });
      const alice = await h.setupUser('uid-alice').catch(() => null);
      const ctx = alice?.ctx ?? makeCtx('uid-none');
      await expect(h.provider.prepareSwitch(ctx, { on: true, amountUnits: '20000000', requestKey: key(6) })).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED' });
      await expect(h.provider.setEarnOn(ctx, true)).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED' });
      await expect(h.provider.prepareSwitch({ ...ctx, scope: 'BUSINESS', businessId: 'b1' }, { on: false, amountUnits: '1', requestKey: key(7) })).rejects.toBeTruthy();
    });

    it('remembers a verified empty account and forgets it when money appears', async () => {
      const h = makeHarness({ shares: '0', cash: '0' });
      const alice = await h.setupUser('uid-alice');
      await h.unlockUser(alice.ctx, alice.key);
      const read = async () => h.provider.readBalance(alice.ctx, await h.provider.describeAccount(alice.ctx));
      await read();
      expect((await h.store.getSigner('uid-alice'))!.emptyAt).not.toBeNull();
      h.setCash('5000000');
      await read();
      expect((await h.store.getSigner('uid-alice'))!.emptyAt).toBeNull();
    });

    it('will not delete the last passkey copy while money is resting', async () => {
      const h = makeHarness({ shares: '0', cash: '5000000' });
      const alice = await h.setupUser('uid-alice');
      await h.unlockUser(alice.ctx, alice.key);
      await expect(h.deleteCopy(alice, 'pk-copy-1')).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    });
  });
});
