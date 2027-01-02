import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { base58 } from '@scure/base';
import {
  BNB_CONFIDENTIAL_ORIGINS,
  BNB_USDC_ASSET_ID,
  BNB_USDT_ASSET_ID,
  BNB_USDT_DEPRECATED_ASSET_ID,
  INTENTS_FAR_SALT_HEX,
  INTENTS_NEAR_SALT_HEX,
  MAINNET_EARN_INSTRUMENTS,
  MAINNET_ORIGINS,
  MAX_QUOTE_DEADLINE_EXTENSION_MS,
  MAX_WITHDRAWAL_AUTH_WINDOW_MS,
  OneClickClient,
  agreeOnUsdcUnits,
  buildConfidentialEarnDepositQuote,
  buildConfidentialEarnRedeemQuote,
  checkSignedQuote,
  computeWithdrawalAuthExpiry,
  confidentialImtAssetId,
  decodeUint256Hex,
  decodeVersionedNonce,
  defaultEarnInstrument,
  deriveEd25519SignerId,
  encodeConvertToAssetsCall,
  findEarnInstrument,
  isEarnAssetId,
  quoteHash,
  resolveEarnInstruments,
  validateOrigins,
  validateRawEd25519MultiPayload,
  validateWebAuthnMultiPayload,
  validateWithdrawalIntentPayload,
  valueEarnSharesAtPinnedBlock,
  verifyEd25519Signature,
  type MultiPayload,
  type QuoteRequest,
  type QuoteResponse,
  type VaultRpcClient,
} from '../src';
import { DepositOrchestrator, NearPublicSettlementAdapter, SettlementAdapterRegistry, type DepositLifecycleRecord, type RoutingProvider } from '../src/settlement';

function makeSignedQuote(req: QuoteRequest, quote: Record<string, string | number | undefined>) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const pubStr = `ed25519:${base58.encode(rawPub)}`;
  const timestamp = '2026-12-27T12:00:00.000Z';
  const unsigned: QuoteResponse = {
    quote,
    quoteRequest: req as unknown as Record<string, unknown>,
    signature: '',
    timestamp,
  };
  const hash = quoteHash(unsigned as never);
  const sigBytes = sign(null, Buffer.from(hash, 'utf8'), privateKey);
  return {
    publicKey: pubStr,
    response: { ...unsigned, signature: `ed25519:${base58.encode(sigBytes)}` },
  };
}

describe('BNB Chain origins, Earn catalog, and two-layer ERC-4626 valuation', () => {
  it('keeps old USDT_BSC signedAssetId accepted while defaulting to active USDT_BSC and without widening public origins', () => {
    expect(validateOrigins(MAINNET_ORIGINS).length).toBe(10);
    const usdt = MAINNET_ORIGINS.find((o) => o.key === 'USDT_BSC')!;
    expect(usdt.assetId).toBe(BNB_USDT_ASSET_ID);
    expect(usdt.signedAssetIds).toContain(BNB_USDT_ASSET_ID);
    expect(usdt.signedAssetIds).toContain(BNB_USDT_DEPRECATED_ASSET_ID);
    expect(MAINNET_ORIGINS.some((o) => o.key === 'USDC_BSC' || o.key === 'BNB_BSC')).toBe(false);
    expect(BNB_CONFIDENTIAL_ORIGINS.map((o) => [o.key, o.assetId])).toEqual([
      ['USDT_BSC', BNB_USDT_ASSET_ID],
      ['USDC_BSC', BNB_USDC_ASSET_ID],
    ]);
  });

  it('exposes only gtUSDCp with both Base ERC-4626 vault layers and excludes illiquid sUSDC', () => {
    expect(MAINNET_EARN_INSTRUMENTS.map((i) => i.key)).toEqual(['GTUSDCP_BASE']);
    const gt = defaultEarnInstrument();
    expect(gt.vaultLayers).toEqual([
      { contract: '0x0bb69b79bc829e1cfcc34a740110886d98d2bd14', decimals: 18 },
      { contract: '0xee8f4ec5672f09119b96ab6fb59c27e1b7e44b61', decimals: 18 },
    ]);
    expect(gt.assetContract).toBe('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');
    expect(gt.assetDecimals).toBe(6);
    expect(isEarnAssetId(gt.assetId)).toBe(true);
    expect(findEarnInstrument('SUSDC_BASE')).toBeNull();

    const resolved = resolveEarnInstruments([
      { assetId: gt.assetId, decimals: 18, blockchain: 'base', symbol: 'gtUSDCp', price: 0.0000011 },
    ]);
    expect(resolved[0]?.available).toBe(true);
    expect('priceUsd' in resolved[0]!).toBe(false);
  });

  it('values 17697876644690414990237489 raw gtUSDCp shares through both vault layers at a pinned block to 19.894827 USDC', async () => {
    const gt = defaultEarnInstrument();
    const rawShares = '17697876644690414990237489';
    const innerShares = 17669414650697861551n;
    const expectedUsdc = 19_894_827n;
    const seenTags: string[] = [];

    const makeRpc = (head: bigint, finalUsdc: bigint): VaultRpcClient => ({
      async blockNumber() {
        return head;
      },
      async ethCall(to, data, blockTag) {
        seenTags.push(blockTag);
        if (to === gt.vaultLayers[0]!.contract) {
          expect(data).toBe(encodeConvertToAssetsCall(BigInt(rawShares)));
          return `0x${innerShares.toString(16).padStart(64, '0')}`;
        }
        if (to === gt.vaultLayers[1]!.contract) {
          expect(data).toBe(encodeConvertToAssetsCall(innerShares));
          return `0x${finalUsdc.toString(16).padStart(64, '0')}`;
        }
        throw new Error(`unexpected contract ${to}`);
      },
    });

    const valued = await valueEarnSharesAtPinnedBlock(rawShares, gt, makeRpc(75_912_850n, expectedUsdc), makeRpc(75_912_846n, expectedUsdc));
    expect(valued).toEqual({ blockNumber: 75_912_846n, usdcUnits: 19_894_827n });
    expect(new Set(seenTags)).toEqual(new Set(['0x486568e']));

    const disagreed = await valueEarnSharesAtPinnedBlock(rawShares, gt, makeRpc(75_912_850n, expectedUsdc), makeRpc(75_912_846n, expectedUsdc + 1n));
    expect(disagreed).toBeNull();

    const zero = await valueEarnSharesAtPinnedBlock('0', gt, makeRpc(1n, 0n), makeRpc(1n, 0n));
    expect(zero).toEqual({ blockNumber: 0n, usdcUnits: 0n });

    expect(await valueEarnSharesAtPinnedBlock('not-a-number', gt, makeRpc(1n, 0n), makeRpc(1n, 0n))).toBeNull();
    expect(decodeUint256Hex('0x123')).toBe(0x123n);
    expect(decodeUint256Hex('bad')).toBeNull();
    expect(agreeOnUsdcUnits(100n, 100n)).toBe(100n);
    expect(agreeOnUsdcUnits(100n, 101n)).toBeNull();

    const hugeShares = (10n ** 36n + 123456789n).toString();
    const hugeInner = 998_391_785_638_000_000_000_000_000_000_000_000n;
    const hugeUsdc = 1_124_136_000_000_000_000_000_000n;
    const hugeRpc: VaultRpcClient = {
      async blockNumber() {
        return 75_912_900n;
      },
      async ethCall(to) {
        const val = to === gt.vaultLayers[0]!.contract ? hugeInner : hugeUsdc;
        return `0x${val.toString(16).padStart(64, '0')}`;
      },
    };
    const hugeValued = await valueEarnSharesAtPinnedBlock(hugeShares, gt, hugeRpc, hugeRpc);
    expect(hugeValued).toEqual({ blockNumber: 75_912_900n, usdcUnits: hugeUsdc });

    const sixDecInstrument = {
      ...gt,
      decimals: 6,
      vaultLayers: [{ contract: '0x1111111111111111111111111111111111111111', decimals: 6 }],
    };
    const sixDecRpc: VaultRpcClient = {
      async blockNumber() {
        return 100n;
      },
      async ethCall(_to, data) {
        const raw = BigInt(`0x${data.slice(10)}`);
        const out = (raw * 1_042_500n) / 1_000_000n;
        return `0x${out.toString(16).padStart(64, '0')}`;
      },
    };
    const sixDecValued = await valueEarnSharesAtPinnedBlock('1999999', sixDecInstrument, sixDecRpc, sixDecRpc);
    expect(sixDecValued).toEqual({ blockNumber: 100n, usdcUnits: 2_084_998n });
  });
});

describe('in-progress legacy USDT_BSC deposit settlement and confidential quote checks', () => {
  it('verifies and settles an in-progress deposit quoted under the deprecated USDT_BSC asset id', async () => {
    const usdtOrigin = MAINNET_ORIGINS.find((o) => o.key === 'USDT_BSC')!;
    const req: QuoteRequest = {
      dry: false,
      swapType: 'EXACT_INPUT',
      slippageTolerance: 100,
      originAsset: BNB_USDT_DEPRECATED_ASSET_ID,
      depositType: 'ORIGIN_CHAIN',
      destinationAsset: 'nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1',
      amount: '20000000000000000000',
      refundTo: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
      refundType: 'ORIGIN_CHAIN',
      recipient: 'alice.near',
      recipientType: 'DESTINATION_CHAIN',
      deadline: '2026-12-28T00:00:00.000Z',
    };
    const signed = makeSignedQuote(req, {
      depositAddress: '0x1111111111111111111111111111111111111111',
      amountIn: req.amount,
      minAmountIn: req.amount,
      amountOut: '19980000',
      minAmountOut: '19780000',
      deadline: req.deadline,
    });
    expect(checkSignedQuote(signed.response, req, usdtOrigin, signed.publicKey)).toEqual({ ok: true });

    const nearAdapter = new NearPublicSettlementAdapter({
      network: 'mainnet',
      usdcContract: '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1',
      verifyNearTransfer: async ({ txHash, tokenContract, recipient }) => ({
        verified: true,
        txHash,
        settledAmount: '19980000',
        destinationAsset: 'USDC',
        destinationContract: tokenContract,
        recipient,
        blockOrLedger: '150000000',
      }),
    });
    const adapters = new SettlementAdapterRegistry([nearAdapter]);
    const router: RoutingProvider = {
      id: 'oneclick',
      async listSupportedAssets() {
        return [
          {
            key: 'USDT_BSC',
            symbol: 'USDT',
            chain: 'evm',
            network: 'bsc',
            networkName: 'BNB Chain',
            assetId: BNB_USDT_DEPRECATED_ASSET_ID,
            decimals: 18,
            tokenAddress: null,
            issuer: null,
            priceUsd: 1,
            depositMode: 'SIMPLE',
            native: false,
          },
        ];
      },
      async supportsDestinationAsset() {
        return true;
      },
      async quoteRoute() {
        return {
          providerId: 'oneclick',
          routeId: null,
          originAssetId: BNB_USDT_DEPRECATED_ASSET_ID,
          destinationAssetId: req.destinationAsset,
          amountIn: req.amount,
          minAmountIn: req.amount,
          amountOut: '19980000',
          minAmountOut: '19780000',
          amountInUsd: '20',
          amountOutUsd: '19.98',
          providerSpreadUsd: '0.02',
          depositAddress: '0x1111111111111111111111111111111111111111',
          depositMemo: null,
          deadline: req.deadline,
          timeEstimateSeconds: 30,
          rawQuote: signed.response,
        };
      },
      async getRouteStatus() {
        return {
          providerStatus: 'SUCCESS',
          stage: 'COMPLETED',
          originTxHashes: ['0xoriginlegacyusdtbsc'],
          destinationTxHashes: ['near-tx-legacy-usdt-bsc'],
          settledAmountOut: '19980000',
          refundedAmount: null,
          refundReason: null,
        };
      },
    };
    const orchestrator = new DepositOrchestrator(adapters, router, { now: () => Date.parse('2026-12-27T12:00:00.000Z') });
    const inFlightRecord: DepositLifecycleRecord = {
      depositId: 'dep-legacy-usdt-bsc',
      clientRequestId: 'req-1',
      uid: 'uid-1',
      obibaAccountId: 'alice.near',
      state: 'AWAITING_AUTHORIZATION',
      sourceChain: 'evm',
      sourceNetwork: 'bsc',
      sourceAsset: BNB_USDT_DEPRECATED_ASSET_ID,
      sourceSymbol: 'USDT',
      sourceDecimals: 18,
      sourceTxHash: null,
      refundAddress: req.refundTo,
      routingProviderId: 'oneclick',
      routeId: null,
      depositAddress: '0x1111111111111111111111111111111111111111',
      depositMemo: null,
      destinationId: 'near:usdc:public',
      destinationChain: 'near',
      destinationNetwork: 'near',
      destinationAdapterId: 'near-public',
      destinationUsdcContract: '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1',
      destinationUsdcDecimals: 6,
      destinationRecipient: 'alice.near',
      destinationTxHash: null,
      privacyMode: 'public',
      privacyPoolId: null,
      requiresShielding: false,
      shieldingTxHash: null,
      confidentialSettlementRef: null,
      shieldingAttempts: 0,
      shieldingError: null,
      quotedAmountIn: req.amount,
      minAmountIn: req.amount,
      quotedAmountOut: '19980000',
      minAmountOut: '19780000',
      actualSettledAmount: null,
      actualCreditedAmount: null,
      fees: { providerSpreadUsd: '0.02', appFeeBps: 0 },
      deadline: req.deadline,
      ledgerCreditRef: null,
      lastError: null,
      createdAt: '2026-12-27T11:50:00.000Z',
      updatedAt: '2026-12-27T11:50:00.000Z',
    };
    const synced = await orchestrator.syncRoutingStatus(inFlightRecord);
    expect(synced.state).toBe('DESTINATION_SETTLEMENT_PENDING');
    const credited: Array<{ depositId: string; amount: string }> = [];
    const settled = await orchestrator.verifyAndComplete(
      synced,
      { uid: 'uid-1', privacyMode: 'public', nearAccountId: 'alice.near' },
      {
        async creditDeposit(input) {
          credited.push({ depositId: input.depositId, amount: input.amount });
          return { ledgerCreditRef: 'ledger-legacy-usdt-1', creditedAmount: input.amount };
        },
      },
    );
    expect(settled.state).toBe('LEDGER_CREDITED');
    expect(settled.actualCreditedAmount).toBe('19980000');
    expect(credited).toEqual([{ depositId: 'dep-legacy-usdt-bsc', amount: '19980000' }]);
  });

  it('rejects confidential quotes when confidentiality is missing, public, changed, or tampered', () => {
    const req = buildConfidentialEarnDepositQuote({
      dry: true,
      originAssetId: BNB_USDT_ASSET_ID,
      amount: '20000000000000000000',
      refundAddress: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
      confidentialRecipient: '0x300bb7ea3ea5d467f22177be1e43f7afa187f647',
      deadlineIso: '2026-12-28T00:00:00.000Z',
      confidentiality: 'basic',
    });
    const signed = makeSignedQuote(req, {
      amountIn: req.amount,
      minAmountIn: req.amount,
      amountOut: '17697876644690414990237489',
      minAmountOut: '17520897878243510840335114',
      deadline: req.deadline,
    });
    const origin = { signedAssetIds: [BNB_USDT_ASSET_ID] };
    expect(checkSignedQuote(signed.response, req, origin, signed.publicKey, { dry: true })).toEqual({ ok: true });

    const missingConf = structuredClone(signed.response);
    delete missingConf.quoteRequest.confidentiality;
    expect(checkSignedQuote(missingConf, req, origin, signed.publicKey, { dry: true })).toEqual({ ok: false, reason: 'field:confidentiality' });

    const downgraded = structuredClone(signed.response);
    downgraded.quoteRequest.confidentiality = 'public';
    expect(checkSignedQuote(downgraded, req, origin, signed.publicKey, { dry: true })).toEqual({ ok: false, reason: 'field:confidentiality' });
    expect(checkSignedQuote(downgraded, { ...req, confidentiality: undefined }, origin, signed.publicKey, { dry: true })).toEqual({
      ok: false,
      reason: 'field:confidentiality',
    });

    const swappedRecipientType = structuredClone(signed.response);
    swappedRecipientType.quoteRequest.recipientType = 'INTENTS';
    expect(checkSignedQuote(swappedRecipientType, req, origin, signed.publicKey, { dry: true })).toEqual({ ok: false, reason: 'signature' });

    const changedConf = structuredClone(signed.response);
    changedConf.quoteRequest.confidentiality = 'advanced';
    expect(checkSignedQuote(changedConf, req, origin, signed.publicKey, { dry: true })).toEqual({ ok: false, reason: 'field:confidentiality' });

    const changedRecipient = structuredClone(signed.response);
    changedRecipient.quoteRequest.recipient = '0x000000000000000000000000000000000000dead';
    expect(checkSignedQuote(changedRecipient, req, origin, signed.publicKey, { dry: true })).toEqual({ ok: false, reason: 'signature' });

    const changedAmount = structuredClone(signed.response);
    changedAmount.quoteRequest.amount = '25000000000000000000';
    expect(checkSignedQuote(changedAmount, req, origin, signed.publicKey, { dry: true })).toEqual({ ok: false, reason: 'signature' });

    const changedToken = structuredClone(signed.response);
    changedToken.quoteRequest.destinationAsset = 'nep141:wrong.omft.near';
    expect(checkSignedQuote(changedToken, req, origin, signed.publicKey, { dry: true })).toEqual({ ok: false, reason: 'signature' });

    const badSig = structuredClone(signed.response);
    badSig.signature = `ed25519:${base58.encode(Buffer.alloc(64, 7))}`;
    expect(checkSignedQuote(badSig, req, origin, signed.publicKey, { dry: true })).toEqual({ ok: false, reason: 'signature' });
  });
});

function buildVersionedNonce(saltHex: string, deadlineIso: string, randByte = 0x42): string {
  const buf = Buffer.alloc(32, randByte);
  Buffer.from('5628f6c6', 'hex').copy(buf, 0);
  buf[4] = 0;
  Buffer.from(saltHex, 'hex').copy(buf, 5);
  buf.writeBigUInt64LE(BigInt(Date.parse(deadlineIso)) * 1_000_000n, 9);
  return buf.toString('base64');
}

describe('raw_ed25519 known vector and strict withdrawal intent validation', () => {
  const seed = Buffer.from('0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20', 'hex');
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');

  it('builds and verifies a raw_ed25519 MultiPayload from a deterministic key vector', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { format: 'der', type: 'pkcs8' },
      publicKeyEncoding: { format: 'der', type: 'spki' },
    });
    const fixedPriv = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, seed]), format: 'der', type: 'pkcs8' });
    const fixedRawPub = Buffer.from(
      createPrivateKey({ key: Buffer.concat([pkcs8Prefix, seed]), format: 'der', type: 'pkcs8' })
        .export({ format: 'jwk' }).x!,
      'base64url',
    );
    expect(fixedRawPub.length).toBe(32);
    const pubKeyStr = `ed25519:${base58.encode(fixedRawPub)}`;
    const signerId = deriveEd25519SignerId(pubKeyStr);
    expect(signerId).toBe(fixedRawPub.toString('hex'));
    expect(signerId).toBe('79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664');

    const deadline = '2026-12-28T00:00:00.000Z';
    const payload = JSON.stringify({
      verifying_contract: 'intents.near',
      signer_id: signerId,
      deadline,
      nonce: buildVersionedNonce(INTENTS_NEAR_SALT_HEX, deadline),
      intents: [],
    });
    const sigStr = `ed25519:${base58.encode(sign(null, Buffer.from(payload, 'utf8'), fixedPriv))}`;
    const multi = {
      standard: 'raw_ed25519' as const,
      payload,
      public_key: pubKeyStr,
      signature: sigStr,
    };

    const checked = validateRawEd25519MultiPayload(multi, {
      signerId: signerId!,
      verifyingContract: 'intents.near',
      emptyIntents: true,
    });
    expect(checked.ok).toBe(true);
    expect(verifyEd25519Signature(pubKeyStr, payload, sigStr)).toBe(true);
    expect(verifyEd25519Signature(pubKeyStr, `${payload} `, sigStr)).toBe(false);

    const otherRawPub = (publicKey as Buffer).subarray(-32);
    const otherPubStr = `ed25519:${base58.encode(otherRawPub)}`;
    expect(verifyEd25519Signature(otherPubStr, payload, sigStr)).toBe(false);
    expect(validateRawEd25519MultiPayload({ ...multi, public_key: otherPubStr })).toEqual({ ok: false, reason: 'signer_key_mismatch' });
    expect(validateRawEd25519MultiPayload({ ...multi, standard: 'webauthn' })).toEqual({ ok: false, reason: 'standard' });
    expect(validateRawEd25519MultiPayload({ ...multi, signature: 'ed25519:short' })).toEqual({ ok: false, reason: 'signature_format' });
    expect(privateKey.length).toBeGreaterThan(0);
  });

  it('validates every field of an intents.far withdrawal payload and fails when any single field is mutated', () => {
    const gt = defaultEarnInstrument();
    const signerId = '79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664';
    const depositAddress = '662467c46f6a6c3078de14e0aa43898c6f2f60f529b0366c9e8d38e5334a0a11';
    const requestedDeadline = '2026-12-27T12:10:00.000Z';
    const quoteDeadline = new Date(Date.parse(requestedDeadline) + MAX_QUOTE_DEADLINE_EXTENSION_MS).toISOString();
    const amountUnits = '17697876644690414990237489';
    const expectedTokenId = confidentialImtAssetId(gt.assetId);
    const validNonce = buildVersionedNonce(INTENTS_FAR_SALT_HEX, quoteDeadline);

    expect(decodeVersionedNonce(validNonce)?.saltHex).toBe(INTENTS_FAR_SALT_HEX);

    const baseObj = {
      verifying_contract: 'intents.far',
      signer_id: signerId,
      deadline: quoteDeadline,
      nonce: validNonce,
      intents: [
        {
          intent: 'transfer',
          receiver_id: depositAddress,
          tokens: {
            [expectedTokenId]: amountUnits,
          },
        },
      ],
    };
    const expected = {
      signerId,
      depositAddress,
      earnAssetId: gt.assetId,
      amountUnits,
      quoteDeadline,
      requestedDeadline,
    };

    expect(validateWithdrawalIntentPayload(JSON.stringify(baseObj), expected).ok).toBe(true);

    expect(
      validateWithdrawalIntentPayload(JSON.stringify({ ...baseObj, verifying_contract: 'intents.near' }), expected),
    ).toEqual({ ok: false, reason: 'verifying_contract' });

    expect(
      validateWithdrawalIntentPayload(JSON.stringify({ ...baseObj, signer_id: 'a'.repeat(64) }), expected),
    ).toEqual({ ok: false, reason: 'signer_id' });

    expect(
      validateWithdrawalIntentPayload(JSON.stringify({ ...baseObj, deadline: '2026-12-30T12:11:00.000Z' }), expected),
    ).toEqual({ ok: false, reason: 'deadline' });

    const tooFarDeadline = new Date(Date.parse(requestedDeadline) + MAX_QUOTE_DEADLINE_EXTENSION_MS + 1_000).toISOString();
    expect(
      validateWithdrawalIntentPayload(
        JSON.stringify({
          ...baseObj,
          deadline: tooFarDeadline,
          nonce: buildVersionedNonce(INTENTS_FAR_SALT_HEX, tooFarDeadline),
        }),
        { ...expected, quoteDeadline: tooFarDeadline },
      ),
    ).toEqual({ ok: false, reason: 'deadline_too_far' });

    expect(
      validateWithdrawalIntentPayload(JSON.stringify({ ...baseObj, nonce: 'not-valid-base64' }), expected),
    ).toEqual({ ok: false, reason: 'nonce_format' });

    expect(
      validateWithdrawalIntentPayload(
        JSON.stringify({ ...baseObj, nonce: buildVersionedNonce(INTENTS_NEAR_SALT_HEX, quoteDeadline) }),
        expected,
      ),
    ).toEqual({ ok: false, reason: 'nonce_salt' });

    expect(
      validateWithdrawalIntentPayload(
        JSON.stringify({ ...baseObj, nonce: buildVersionedNonce(INTENTS_FAR_SALT_HEX, '2026-12-29T00:00:00.000Z') }),
        expected,
      ),
    ).toEqual({ ok: false, reason: 'nonce_deadline' });

    expect(
      validateWithdrawalIntentPayload(JSON.stringify({ ...baseObj, intents: [] }), expected),
    ).toEqual({ ok: false, reason: 'intents_count' });

    expect(
      validateWithdrawalIntentPayload(JSON.stringify({ ...baseObj, intents: [baseObj.intents[0], baseObj.intents[0]] }), expected),
    ).toEqual({ ok: false, reason: 'intents_count' });

    expect(
      validateWithdrawalIntentPayload(
        JSON.stringify({ ...baseObj, intents: [{ ...baseObj.intents[0], intent: 'ft_withdraw' }] }),
        expected,
      ),
    ).toEqual({ ok: false, reason: 'intent_kind' });

    expect(
      validateWithdrawalIntentPayload(
        JSON.stringify({ ...baseObj, intents: [{ ...baseObj.intents[0], receiver_id: 'b'.repeat(64) }] }),
        expected,
      ),
    ).toEqual({ ok: false, reason: 'receiver_id' });

    expect(
      validateWithdrawalIntentPayload(
        JSON.stringify({
          ...baseObj,
          intents: [{ ...baseObj.intents[0], tokens: { [expectedTokenId]: amountUnits, 'nep141:extra': '1' } }],
        }),
        expected,
      ),
    ).toEqual({ ok: false, reason: 'tokens_count' });

    expect(
      validateWithdrawalIntentPayload(
        JSON.stringify({ ...baseObj, intents: [{ ...baseObj.intents[0], tokens: { [gt.assetId]: amountUnits } }] }),
        expected,
      ),
    ).toEqual({ ok: false, reason: 'token_id' });

    expect(
      validateWithdrawalIntentPayload(
        JSON.stringify({
          ...baseObj,
          intents: [{ ...baseObj.intents[0], tokens: { [`imt:${'0'.repeat(64)}:${gt.assetId}`]: amountUnits } }],
        }),
        expected,
      ),
    ).toEqual({ ok: false, reason: 'token_id' });

    expect(
      validateWithdrawalIntentPayload(
        JSON.stringify({ ...baseObj, intents: [{ ...baseObj.intents[0], tokens: { [expectedTokenId]: '17697876644690414990237490' } }] }),
        expected,
      ),
    ).toEqual({ ok: false, reason: 'amount' });

    expect(
      validateWithdrawalIntentPayload(JSON.stringify({ ...baseObj, extra: true }), expected),
    ).toEqual({ ok: false, reason: 'unexpected_field:extra' });

    expect(
      validateWithdrawalIntentPayload(
        JSON.stringify({ ...baseObj, intents: [{ ...baseObj.intents[0], memo: 'injected' }] }),
        expected,
      ),
    ).toEqual({ ok: false, reason: 'unexpected_intent_field:memo' });

    const nowMs = Date.parse('2026-12-27T12:00:00.000Z');
    expect(computeWithdrawalAuthExpiry(nowMs, quoteDeadline)).toBe(new Date(nowMs + MAX_WITHDRAWAL_AUTH_WINDOW_MS).toISOString());
    const soonDeadline = new Date(nowMs + 90_000).toISOString();
    expect(computeWithdrawalAuthExpiry(nowMs, soonDeadline)).toBe(soonDeadline);
    expect(computeWithdrawalAuthExpiry(nowMs, new Date(nowMs - 1_000).toISOString())).toBeNull();
  });
});

describe('WebAuthn MultiPayload validation and confidential quote builders', () => {
  const validPayload: MultiPayload = {
    standard: 'webauthn',
    payload: JSON.stringify({
      deadline: '2026-12-28T00:00:00.000Z',
      nonce: 'abc123',
      signer_id: '0x300bb7ea3ea5d467f22177be1e43f7afa187f647',
      verifying_contract: 'intents.near',
      intents: [],
    }),
    public_key: 'p256:4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
    signature: 'p256:4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
    authenticator_data: 'dGVzdGF1dGg',
    client_data_json: '{"type":"webauthn.get"}',
  };

  it('accepts a valid WebAuthn MultiPayload and rejects malformed variants', () => {
    expect(validateWebAuthnMultiPayload(validPayload).ok).toBe(true);
    expect(validateWebAuthnMultiPayload({ ...validPayload, standard: 'nep413' })).toEqual({ ok: false, reason: 'standard' });
    expect(validateWebAuthnMultiPayload({ ...validPayload, public_key: 'ed25519:abc' })).toEqual({ ok: false, reason: 'public_key_format' });
    expect(validateWebAuthnMultiPayload({ ...validPayload, authenticator_data: '' })).toEqual({ ok: false, reason: 'missing_authenticator_data' });
    expect(validateWebAuthnMultiPayload({ ...validPayload, payload: '{bad-json' })).toEqual({ ok: false, reason: 'payload_json' });
    expect(validateWebAuthnMultiPayload({ ...validPayload, payload: JSON.stringify({ deadline: '2026-12-28T00:00:00.000Z' }) })).toEqual({
      ok: false,
      reason: 'payload_nonce',
    });
  });

  it('builds BNB-to-Confidential-Earn deposit and redeem quotes with basic confidentiality', () => {
    const deposit = buildConfidentialEarnDepositQuote({
      dry: true,
      originAssetId: BNB_USDT_ASSET_ID,
      amount: '20000000000000000000',
      refundAddress: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
      confidentialRecipient: '0x300bb7ea3ea5d467f22177be1e43f7afa187f647',
      deadlineIso: '2026-12-28T00:00:00.000Z',
      confidentiality: 'basic',
    });
    expect(deposit.depositType).toBe('ORIGIN_CHAIN');
    expect(deposit.recipientType).toBe('CONFIDENTIAL_INTENTS');
    expect(deposit.confidentiality).toBe('basic');
    expect(deposit.destinationAsset).toBe(MAINNET_EARN_INSTRUMENTS[0]!.assetId);

    const redeem = buildConfidentialEarnRedeemQuote({
      dry: false,
      earnAssetId: MAINNET_EARN_INSTRUMENTS[0]!.assetId,
      destinationAssetId: BNB_USDT_ASSET_ID,
      amount: '17697876644690414990237489',
      confidentialAccountId: '0x300bb7ea3ea5d467f22177be1e43f7afa187f647',
      recipient: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
      recipientType: 'DESTINATION_CHAIN',
      deadlineIso: '2026-12-28T00:00:00.000Z',
      confidentiality: 'basic',
    });
    expect(redeem.depositType).toBe('CONFIDENTIAL_INTENTS');
    expect(redeem.refundType).toBe('CONFIDENTIAL_INTENTS');
    expect(redeem.recipientType).toBe('DESTINATION_CHAIN');
    expect(redeem.confidentiality).toBe('basic');
  });
});

describe('OneClickClient confidential endpoints and header isolation', () => {
  let server: Server;
  let base: string;
  let force401 = false;
  const seen: Array<{ method: string; url: string; auth: string | undefined; apiKey: string | undefined }> = [];

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          auth: req.headers.authorization,
          apiKey: req.headers['x-api-key'] as string | undefined,
        });
        if (force401) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'Unauthorized' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url === '/v0/auth/authenticate') {
          res.end(JSON.stringify({ accessToken: 'jwt-1', refreshToken: 'ref-1', expiresIn: 900, refreshExpiresIn: 604800 }));
          return;
        }
        if (req.url === '/v0/auth/refresh') {
          res.end(JSON.stringify({ accessToken: 'jwt-2', expiresIn: 900 }));
          return;
        }
        if (req.url?.startsWith('/v0/account/balances')) {
          res.end(JSON.stringify({ balances: [{ tokenId: MAINNET_EARN_INSTRUMENTS[0]!.assetId, available: '17697876644690414990237489', source: 'private' }] }));
          return;
        }
        if (req.url === '/v0/generate-intent') {
          res.end(JSON.stringify({ intent: { standard: 'webauthn', payload: '{"deadline":"2026-12-28T00:00:00.000Z"}' }, correlationId: 'corr-1' }));
          return;
        }
        if (req.url === '/v0/submit-intent') {
          res.end(JSON.stringify({ intentHash: 'hash-1', correlationId: 'corr-2' }));
          return;
        }
        res.end(JSON.stringify({ quote: {}, quoteRequest: {}, signature: '', timestamp: '' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends user Bearer token only on accountBalances, keeps partner X-API-Key on quote/intent endpoints, and returns RefreshResponse without refreshToken', async () => {
    const client = new OneClickClient(base, 'partner-key-123');
    const auth = await client.authenticate({
      standard: 'webauthn',
      payload: '{}',
      public_key: 'p256:4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
      signature: 'p256:4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
      authenticator_data: 'ad',
      client_data_json: 'cd',
    });
    expect(auth.accessToken).toBe('jwt-1');
    expect(auth.refreshToken).toBe('ref-1');

    const refreshed = await client.refreshSession('ref-1');
    expect(refreshed).toEqual({ accessToken: 'jwt-2', expiresIn: 900 });

    const balances = await client.accountBalances('jwt-2', [MAINNET_EARN_INSTRUMENTS[0]!.assetId]);
    expect(balances.balances[0]?.available).toBe('17697876644690414990237489');

    await client.quote(
      buildConfidentialEarnDepositQuote({
        dry: true,
        originAssetId: BNB_USDT_ASSET_ID,
        amount: '20000000000000000000',
        refundAddress: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
        confidentialRecipient: '0x300bb7ea3ea5d467f22177be1e43f7afa187f647',
        deadlineIso: '2026-12-28T00:00:00.000Z',
        confidentiality: 'basic',
      }),
    );

    const generated = await client.generateIntent({
      type: 'swap_transfer',
      standard: 'webauthn',
      signerId: '0x300bb7ea3ea5d467f22177be1e43f7afa187f647',
      depositAddress: 'dep-1',
    });
    expect(generated.intent.standard).toBe('webauthn');

    const submitted = await client.submitIntent({
      type: 'swap_transfer',
      signedData: {
        standard: 'webauthn',
        payload: '{}',
        public_key: 'p256:4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
        signature: 'p256:4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
        authenticator_data: 'ad',
        client_data_json: 'cd',
      },
    });
    expect(submitted.intentHash).toBe('hash-1');

    expect(seen.find((s) => s.url.startsWith('/v0/account/balances'))?.auth).toBe('Bearer jwt-2');
    expect(seen.find((s) => s.url === '/v0/quote')?.auth).toBeUndefined();
    expect(seen.find((s) => s.url === '/v0/quote')?.apiKey).toBe('partner-key-123');
    expect(seen.find((s) => s.url === '/v0/generate-intent')?.auth).toBeUndefined();
    expect(seen.find((s) => s.url === '/v0/submit-intent')?.auth).toBeUndefined();

    force401 = true;
    await expect(client.accountBalances('expired-jwt')).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    await expect(client.tokens()).rejects.toMatchObject({ code: 'ONECLICK_UNAVAILABLE' });
    force401 = false;
  });
});
