import {
  DepositOrchestrator,
  NearPublicSettlementAdapter,
  SettlementAdapterRegistry,
  SettlementError,
  StarknetPrivacySettlementAdapter,
  StellarConfidentialSettlementAdapter,
  type AccountDestinationContext,
  type ChainSettlementAdapter,
  type DestinationPoolDescriptor,
  type LedgerCreditor,
  type RouteAsset,
  type RouteQuoteResult,
  type RouteStatusResult,
  type RoutingProvider,
} from '../src/index';

const STELLAR_ISSUER = 'GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN';
const STELLAR_CUSTODY = 'GCHEWGNXDI3DIMXIB3JLSERMHNDCPN5YRQPSLQ5JF3MUTYIPXNKYOQI5';
const STELLAR_POOL = 'CC3Y62YZNQ5O3H3C3B5W4U2Q5Q3G2X7G5T2Z6B3Q4K6E5V7W5A3C6E2P';
const STELLAR_USDC_ASSET = 'nep141:stellar-0da9087074a12ebeb5dcdc8bcf33cf163ab498fc.tp-omft.testnet';
const NEAR_USDC_CONTRACT = 'usdc.tidepool-sandbox.testnet';
const NEAR_USDC_ASSET = `nep141:${NEAR_USDC_CONTRACT}`;
const EVM_REFUND = '0x1111111111111111111111111111111111111111';
const MOCK_STELLAR_TX = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

const SAMPLE_ASSETS: RouteAsset[] = [
  {
    key: 'USDT_BASE_SEPOLIA',
    assetId: 'nep141:base-0xusdt.tp-omft.testnet',
    symbol: 'USDT',
    decimals: 6,
    chain: 'evm',
    network: 'base-sepolia',
    networkName: 'Base Sepolia',
    tokenAddress: '0x0000000000000000000000000000000000000001',
    issuer: null,
    depositMode: null,
    priceUsd: 1,
    native: false,
  },
  {
    key: 'ETH_BASE_SEPOLIA',
    assetId: 'nep141:base.tp-omft.testnet',
    symbol: 'ETH',
    decimals: 18,
    chain: 'evm',
    network: 'base-sepolia',
    networkName: 'Base Sepolia',
    tokenAddress: null,
    issuer: null,
    depositMode: null,
    priceUsd: 2500,
    native: true,
  },
  {
    key: 'XLM_STELLAR',
    assetId: 'nep141:stellar.tp-omft.testnet',
    symbol: 'XLM',
    decimals: 7,
    chain: 'stellar',
    network: 'stellar-testnet',
    networkName: 'Stellar Testnet',
    tokenAddress: null,
    issuer: null,
    priceUsd: 0.12,
    depositMode: 'MEMO',
    native: true,
  },
  {
    key: 'USDC_NEAR',
    assetId: NEAR_USDC_ASSET,
    symbol: 'USDC',
    decimals: 6,
    chain: 'near',
    network: 'near-testnet',
    networkName: 'NEAR Testnet',
    tokenAddress: NEAR_USDC_CONTRACT,
    issuer: null,
    depositMode: null,
    priceUsd: 1,
    native: false,
  },
  {
    key: 'USDC_STELLAR',
    assetId: STELLAR_USDC_ASSET,
    symbol: 'USDC',
    decimals: 7,
    chain: 'stellar',
    network: 'stellar-testnet',
    networkName: 'Stellar Testnet',
    tokenAddress: null,
    issuer: STELLAR_ISSUER,
    priceUsd: 1,
    depositMode: 'MEMO',
    native: false,
  },
];

function makeRegistry(...adapters: ChainSettlementAdapter[]): SettlementAdapterRegistry {
  const reg = new SettlementAdapterRegistry();
  for (const a of adapters) reg.register(a);
  return reg;
}

function createMockRouter(overrides: {
  supportedDestinations?: string[];
  quote?: Partial<RouteQuoteResult>;
  status?: Partial<RouteStatusResult>;
  onQuote?: jest.Mock;
} = {}): RoutingProvider {
  const supported = new Set(overrides.supportedDestinations ?? [STELLAR_USDC_ASSET, NEAR_USDC_ASSET]);
  let routeSeq = 0;
  return {
    id: 'mock-router',
    async listSupportedAssets() {
      return SAMPLE_ASSETS;
    },
    async supportsDestinationAsset(assetId: string) {
      return supported.has(assetId);
    },
    async quoteRoute(input) {
      overrides.onQuote?.(input);
      routeSeq += 1;
      const isStellarDest = input.destinationAssetId === STELLAR_USDC_ASSET;
      return {
        providerId: 'mock-router',
        routeId: `route-${routeSeq}`,
        originAssetId: input.originAssetId,
        destinationAssetId: input.destinationAssetId,
        amountIn: input.amount,
        minAmountIn: input.amount,
        amountOut: isStellarDest ? '99740000' : '9974000',
        minAmountOut: isStellarDest ? '98740000' : '9874000',
        deadline: input.deadlineIso,
        timeEstimateSeconds: 60,
        depositAddress: input.dry ? null : input.depositMode === 'MEMO' ? STELLAR_CUSTODY : '0x2222222222222222222222222222222222222222',
        depositMemo: input.dry ? null : input.depositMode === 'MEMO' ? 'memo-999' : null,
        amountInUsd: '10.00',
        amountOutUsd: '9.974',
        providerSpreadUsd: '0.026',
        rawQuote: {},
        ...overrides.quote,
      };
    },
    async getRouteStatus() {
      return {
        providerStatus: 'SUCCESS',
        stage: 'COMPLETED',
        originTxHashes: ['0xsrc111'],
        destinationTxHashes: [MOCK_STELLAR_TX],
        destinationExplorerUrls: [`https://stellar.expert/explorer/testnet/tx/${MOCK_STELLAR_TX}`],
        settledAmountOut: '99740000',
        refundedAmount: null,
        refundReason: null,
        ...overrides.status,
      };
    },
  };
}

function createIdempotentCreditor() {
  const creditedByKey = new Map<string, { ledgerCreditRef: string; creditedAmount: string; destinationChain: string; privacyMode: string; privacyPoolId: string | null }>();
  const calls: Array<{ idempotencyKey: string; destinationChain: string; privacyMode: string; amount: string }> = [];
  const creditor: LedgerCreditor = {
    async creditDeposit(input) {
      calls.push({ idempotencyKey: input.idempotencyKey, destinationChain: input.destinationChain, privacyMode: input.privacyMode, amount: input.amount });
      const existing = creditedByKey.get(input.idempotencyKey);
      if (existing) {
        return { ledgerCreditRef: existing.ledgerCreditRef, creditedAmount: existing.creditedAmount };
      }
      const ref = `ledger-${creditedByKey.size + 1}`;
      creditedByKey.set(input.idempotencyKey, {
        ledgerCreditRef: ref,
        creditedAmount: input.amount,
        destinationChain: input.destinationChain,
        privacyMode: input.privacyMode,
        privacyPoolId: input.privacyPoolId,
      });
      return { ledgerCreditRef: ref, creditedAmount: input.amount };
    },
  };
  return { creditor, creditedByKey, calls };
}

function mockStellarHorizonFetch(opts: {
  successful?: boolean;
  to?: string;
  assetCode?: string;
  assetIssuer?: string;
  amount?: string;
} = {}): typeof fetch {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes('/operations')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          _embedded: {
            records: [
              {
                type: 'payment',
                to: opts.to ?? STELLAR_CUSTODY,
                asset_type: 'credit_alphanum4',
                asset_code: opts.assetCode ?? 'USDC',
                asset_issuer: opts.assetIssuer ?? STELLAR_ISSUER,
                amount: opts.amount ?? '9.9740000',
              },
            ],
          },
        }),
      } as Response;
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ successful: opts.successful ?? true, ledger: 123456 }),
    } as Response;
  }) as typeof fetch;
}

describe('Chain-agnostic settlement architecture', () => {
  const dualAccount: AccountDestinationContext = {
    uid: 'user-1',
    privacyMode: 'public',
    nearAccountId: 'alice.testnet',
    stellarConfidentialAccount: STELLAR_CUSTODY,
    stellarSettlementAddress: STELLAR_CUSTODY,
    starknetAccount: '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7',
  };

  test('registry discovers independent Stellar, NEAR, and Starknet destinations without a hardcoded default', async () => {
    const registry = makeRegistry(
      new StellarConfidentialSettlementAdapter({
        network: 'testnet',
        horizonUrl: 'https://horizon-testnet.stellar.org',
        usdcIssuer: STELLAR_ISSUER,
        usdcSacContract: null,
        confidentialPoolContract: STELLAR_POOL,
        routingUsdcAssetId: STELLAR_USDC_ASSET,
      }),
      new NearPublicSettlementAdapter({ network: 'testnet', usdcContract: NEAR_USDC_CONTRACT }),
      new StarknetPrivacySettlementAdapter({ network: 'sepolia' }),
    );

    const orchestrator = new DepositOrchestrator(registry, createMockRouter());
    const dests = await orchestrator.listDestinations(dualAccount);

    const stellar = dests.find((d) => d.chain === 'stellar')!;
    const near = dests.find((d) => d.chain === 'near')!;
    const starknet = dests.find((d) => d.chain === 'starknet')!;

    expect(stellar.eligible).toBe(true);
    expect(stellar.privacyMode).toBe('confidential');
    expect(stellar.requiresShielding).toBe(true);
    expect(stellar.usdcDecimals).toBe(7);

    expect(near.eligible).toBe(true);
    expect(near.privacyMode).toBe('public');
    expect(near.requiresShielding).toBe(false);
    expect(near.usdcDecimals).toBe(6);

    expect(starknet.eligible).toBe(false);
    expect(starknet.maturity).toBe('incomplete');
    expect(starknet.unavailableReason).toMatch(/not deployed/i);
  });

  test('EVM USDT to Stellar confidential pool settles on Stellar, shields separately, verifies, and credits once', async () => {
    const shieldCalls: string[] = [];
    const stellarAdapter = new StellarConfidentialSettlementAdapter({
      network: 'testnet',
      horizonUrl: 'https://horizon-testnet.stellar.org',
      usdcIssuer: STELLAR_ISSUER,
      usdcSacContract: null,
      confidentialPoolContract: STELLAR_POOL,
      routingUsdcAssetId: STELLAR_USDC_ASSET,
      fetchImpl: mockStellarHorizonFetch({ amount: '9.9740000' }),
      shieldExecutor: async ({ idempotencyKey, settledAmount }) => {
        shieldCalls.push(idempotencyKey);
        return { ok: true, shieldingTxHash: 'soroban-shield-tx-1', confidentialRef: 'note-commit-1', shieldedAmount: settledAmount };
      },
      confidentialVerifier: async ({ confidentialRef, expectedAmount }) => ({
        verified: true,
        confidentialRef,
        creditedAmount: expectedAmount,
        poolContract: STELLAR_POOL,
      }),
    });

    const onQuote = jest.fn();
    const registry = makeRegistry(
      stellarAdapter,
      new NearPublicSettlementAdapter({ network: 'testnet', usdcContract: NEAR_USDC_CONTRACT }),
    );
    const orchestrator = new DepositOrchestrator(
      registry,
      createMockRouter({
        onQuote,
        status: {
          destinationTxHashes: ['Fpny1B7dmnaTHXrdU8kSh4Lp9GdyKs5SkRxd3J2PrQep', MOCK_STELLAR_TX],
          destinationExplorerUrls: [
            'https://testnet.nearblocks.io/txns/Fpny1B7dmnaTHXrdU8kSh4Lp9GdyKs5SkRxd3J2PrQep',
            `https://stellar.expert/explorer/testnet/tx/${MOCK_STELLAR_TX}`,
          ],
        },
      }),
    );
    const { creditor, creditedByKey, calls } = createIdempotentCreditor();

    const started = await orchestrator.startDeposit({
      account: dualAccount,
      sourceAssetKey: 'USDT_BASE_SEPOLIA',
      destinationId: 'stellar-testnet:usdc:confidential',
      amountUnits: '10000000',
      refundAddress: EVM_REFUND,
    });

    expect(started.destinationChain).toBe('stellar');
    expect(started.destinationRecipient).toBe(STELLAR_CUSTODY);
    expect(started.requiresShielding).toBe(true);
    expect(started.state).toBe('AWAITING_AUTHORIZATION');
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ destinationAssetId: STELLAR_USDC_ASSET, recipientAddress: STELLAR_CUSTODY }));

    const synced = await orchestrator.syncRoutingStatus(started);
    expect(synced.state).toBe('DESTINATION_SETTLEMENT_PENDING');
    expect(synced.destinationTxHash).toBe(MOCK_STELLAR_TX);

    const completed = await orchestrator.verifyAndComplete(synced, dualAccount, creditor);
    expect(completed.state).toBe('LEDGER_CREDITED');
    expect(completed.actualSettledAmount).toBe('99740000');
    expect(completed.actualCreditedAmount).toBe('99740000');
    expect(completed.shieldingTxHash).toBe('soroban-shield-tx-1');
    expect(completed.confidentialSettlementRef).toBe('note-commit-1');
    expect(shieldCalls).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(creditedByKey.get('credit:stellar:note-commit-1')?.privacyMode).toBe('confidential');
    expect(creditedByKey.get('credit:stellar:note-commit-1')?.privacyPoolId).toBe(STELLAR_POOL);

    const replay = await orchestrator.verifyAndComplete(completed, dualAccount, creditor);
    expect(replay.state).toBe('LEDGER_CREDITED');
    expect(calls).toHaveLength(1);
  });

  test('successful Stellar USDC settlement followed by shielding failure preserves funds, does not credit ledger, and recovers safely on retry', async () => {
    let attemptCount = 0;
    const stellarAdapter = new StellarConfidentialSettlementAdapter({
      network: 'testnet',
      horizonUrl: 'https://horizon-testnet.stellar.org',
      usdcIssuer: STELLAR_ISSUER,
      usdcSacContract: null,
      confidentialPoolContract: STELLAR_POOL,
      routingUsdcAssetId: STELLAR_USDC_ASSET,
      fetchImpl: mockStellarHorizonFetch({ amount: '9.9740000' }),
      shieldExecutor: async ({ settlementTxHash, settledAmount }) => {
        attemptCount += 1;
        if (attemptCount === 1) {
          return {
            ok: false,
            retryable: true,
            reason: 'soroban_rpc_timeout',
            preservedSettlementTx: settlementTxHash,
            preservedDestination: STELLAR_CUSTODY,
          };
        }
        return { ok: true, shieldingTxHash: 'soroban-shield-retry-2', confidentialRef: 'note-commit-retry-2', shieldedAmount: settledAmount };
      },
      confidentialVerifier: async ({ confidentialRef, expectedAmount }) => ({
        verified: true,
        confidentialRef,
        creditedAmount: expectedAmount,
        poolContract: STELLAR_POOL,
      }),
    });

    const registry = makeRegistry(stellarAdapter);
    const orchestrator = new DepositOrchestrator(registry, createMockRouter());
    const { creditor, calls } = createIdempotentCreditor();

    const started = await orchestrator.startDeposit({
      account: dualAccount,
      sourceAssetKey: 'ETH_BASE_SEPOLIA',
      destinationId: 'stellar-testnet:usdc:confidential',
      amountUnits: '4000000000000000',
      refundAddress: EVM_REFUND,
    });
    const synced = await orchestrator.syncRoutingStatus(started);
    const failed = await orchestrator.verifyAndComplete(synced, dualAccount, creditor);

    expect(failed.state).toBe('SHIELDING_FAILED');
    expect(failed.destinationChain).toBe('stellar');
    expect(failed.destinationRecipient).toBe(STELLAR_CUSTODY);
    expect(failed.actualSettledAmount).toBe('99740000');
    expect(failed.actualCreditedAmount).toBeNull();
    expect(failed.ledgerCreditRef).toBeNull();
    expect(failed.shieldingError).toBe('soroban_rpc_timeout');
    expect(calls).toHaveLength(0);

    const recovered = await orchestrator.retryShielding(failed, dualAccount, creditor);
    expect(recovered.state).toBe('LEDGER_CREDITED');
    expect(recovered.shieldingAttempts).toBe(2);
    expect(recovered.shieldingTxHash).toBe('soroban-shield-retry-2');
    expect(recovered.confidentialSettlementRef).toBe('note-commit-retry-2');
    expect(calls).toHaveLength(1);

    const duplicateRetry = await orchestrator.retryShielding(recovered, dualAccount, creditor);
    expect(duplicateRetry.state).toBe('LEDGER_CREDITED');
    expect(calls).toHaveLength(1);
  });

  test('EVM to NEAR public settlement stays intact and credits NEAR public ledger without shielding', async () => {
    const nearAdapter = new NearPublicSettlementAdapter({
      network: 'testnet',
      usdcContract: NEAR_USDC_CONTRACT,
      verifyNearTransfer: async ({ txHash, recipient }) => ({
        verified: true,
        settledAmount: '9974000',
        txHash,
        destinationAsset: 'USDC',
        destinationContract: NEAR_USDC_CONTRACT,
        recipient,
        blockOrLedger: 'block-1',
      }),
    });
    const registry = makeRegistry(nearAdapter);
    const orchestrator = new DepositOrchestrator(
      registry,
      createMockRouter({
        status: {
          destinationTxHashes: ['near-tx-123'],
          settledAmountOut: '9974000',
        },
      }),
    );
    const { creditor, creditedByKey } = createIdempotentCreditor();

    const started = await orchestrator.startDeposit({
      account: dualAccount,
      sourceAssetKey: 'USDT_BASE_SEPOLIA',
      destinationId: 'near-testnet:usdc:public',
      amountUnits: '10000000',
      refundAddress: EVM_REFUND,
    });
    const synced = await orchestrator.syncRoutingStatus(started);
    const credited = await orchestrator.verifyAndComplete(synced, dualAccount, creditor);

    expect(credited.state).toBe('LEDGER_CREDITED');
    expect(credited.destinationChain).toBe('near');
    expect(credited.requiresShielding).toBe(false);
    expect(credited.actualCreditedAmount).toBe('9974000');
    expect(creditedByKey.get('credit:near:near-tx-123')?.privacyMode).toBe('public');
  });

  test('Starknet destination rejects explicitly and never falls back to NEAR or Stellar', async () => {
    const onQuote = jest.fn();
    const registry = makeRegistry(
      new NearPublicSettlementAdapter({ network: 'testnet', usdcContract: NEAR_USDC_CONTRACT }),
      new StarknetPrivacySettlementAdapter({ network: 'sepolia' }),
    );
    const orchestrator = new DepositOrchestrator(
      registry,
      createMockRouter({
        onQuote,
        status: {
          destinationTxHashes: ['Fpny1B7dmnaTHXrdU8kSh4Lp9GdyKs5SkRxd3J2PrQep', MOCK_STELLAR_TX],
          destinationExplorerUrls: [
            'https://testnet.nearblocks.io/txns/Fpny1B7dmnaTHXrdU8kSh4Lp9GdyKs5SkRxd3J2PrQep',
            `https://stellar.expert/explorer/testnet/tx/${MOCK_STELLAR_TX}`,
          ],
        },
      }),
    );

    await expect(
      orchestrator.quoteDeposit({
        account: dualAccount,
        sourceAssetKey: 'USDT_BASE_SEPOLIA',
        destinationId: 'starknet-sepolia:usdc:confidential',
        amountUnits: '10000000',
        refundAddress: EVM_REFUND,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_DESTINATION' });
    expect(onQuote).not.toHaveBeenCalled();
  });

  test('rejects expired quotes, unsupported sources, invalid refund addresses, and wrong-issuer Stellar transfers', async () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const registry = makeRegistry(
      new StellarConfidentialSettlementAdapter({
        network: 'testnet',
        horizonUrl: 'https://horizon-testnet.stellar.org',
        usdcIssuer: STELLAR_ISSUER,
        usdcSacContract: null,
        confidentialPoolContract: STELLAR_POOL,
        routingUsdcAssetId: STELLAR_USDC_ASSET,
        fetchImpl: mockStellarHorizonFetch({ assetIssuer: STELLAR_CUSTODY }),
      }),
    );

    const expiredOrchestrator = new DepositOrchestrator(
      registry,
      createMockRouter({ quote: { deadline: '2026-12-10T11:59:00Z' } }),
      { now: () => now },
    );
    await expect(
      expiredOrchestrator.quoteDeposit({
        account: dualAccount,
        sourceAssetKey: 'USDT_BASE_SEPOLIA',
        destinationId: 'stellar-testnet:usdc:confidential',
        amountUnits: '10000000',
        refundAddress: EVM_REFUND,
      }),
    ).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });

    const orchestrator = new DepositOrchestrator(registry, createMockRouter(), { now: () => now });
    await expect(
      orchestrator.quoteDeposit({
        account: dualAccount,
        sourceAssetKey: 'DOGE_FAKE',
        destinationId: 'stellar-testnet:usdc:confidential',
        amountUnits: '10000000',
        refundAddress: EVM_REFUND,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_SOURCE' });

    await expect(
      orchestrator.quoteDeposit({
        account: dualAccount,
        sourceAssetKey: 'XLM_STELLAR',
        destinationId: 'stellar-testnet:usdc:confidential',
        amountUnits: '100000000',
        refundAddress: 'not-a-stellar-address',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ADDRESS' });

    const started = await orchestrator.startDeposit({
      account: dualAccount,
      sourceAssetKey: 'XLM_STELLAR',
      destinationId: 'stellar-testnet:usdc:confidential',
      amountUnits: '100000000',
      refundAddress: STELLAR_CUSTODY,
    });
    const synced = await orchestrator.syncRoutingStatus(started);
    const { creditor, calls } = createIdempotentCreditor();
    const mismatch = await orchestrator.verifyAndComplete(synced, dualAccount, creditor);
    expect(mismatch.state).toBe('MANUAL_RECONCILIATION_REQUIRED');
    expect(calls).toHaveLength(0);
  });

  test('explicit failure states: authorization rejected, refunded, delayed settlement, and illegal transitions', async () => {
    const registry = makeRegistry(
      new NearPublicSettlementAdapter({
        network: 'testnet',
        usdcContract: NEAR_USDC_CONTRACT,
        verifyNearTransfer: async () => ({ verified: false, retryable: true, reason: 'finality_pending' }),
      }),
    );
    const orchestrator = new DepositOrchestrator(registry, createMockRouter({ status: { stage: 'REFUNDED', providerStatus: 'REFUNDED', refundReason: 'slippage_exceeded' } }));
    const started = await orchestrator.startDeposit({
      account: dualAccount,
      sourceAssetKey: 'USDT_BASE_SEPOLIA',
      destinationId: 'near-testnet:usdc:public',
      amountUnits: '10000000',
      refundAddress: EVM_REFUND,
    });

    const rejected = orchestrator.transition(started, 'AUTHORIZATION_REJECTED', { lastError: 'user_rejected' });
    expect(rejected.state).toBe('AUTHORIZATION_REJECTED');
    expect(() => orchestrator.transition(rejected, 'LEDGER_CREDITED')).toThrow(SettlementError);

    const refunded = await orchestrator.syncRoutingStatus(started);
    expect(refunded.state).toBe('REFUNDED');

    const pendingRouter = new DepositOrchestrator(registry, createMockRouter());
    const delayedStart = await pendingRouter.startDeposit({
      account: dualAccount,
      sourceAssetKey: 'USDT_BASE_SEPOLIA',
      destinationId: 'near-testnet:usdc:public',
      amountUnits: '10000000',
      refundAddress: EVM_REFUND,
    });
    const delayedSync = await pendingRouter.syncRoutingStatus(delayedStart);
    const { creditor, calls } = createIdempotentCreditor();
    const stillPending = await pendingRouter.verifyAndComplete(delayedSync, dualAccount, creditor);
    expect(stillPending.state).toBe('DESTINATION_SETTLEMENT_PENDING');
    expect(stillPending.lastError).toBe('finality_pending');
    expect(calls).toHaveLength(0);
  });

  test('adding a new future chain adapter requires only registering the adapter, with zero orchestrator changes', async () => {
    const FUTURE_ASSET = 'nep141:aztec-usdc.testnet';
    const futureAdapter: ChainSettlementAdapter = {
      id: 'aztec-privacy',
      chain: 'aztec',
      maturity: 'experimental',
      capabilities: {
        supportsDirectDeposit: true,
        supportsCrossChainRouting: true,
        supportsConfidentialPool: true,
        supportsConfidentialTransfers: true,
        supportsConfidentialWithdrawals: true,
        requiresShielding: false,
        supportsShieldingRetry: false,
        supportsIndependentFinalityVerification: true,
      },
      supportedNetworks: () => ['aztec-testnet'],
      validateAddress: (a) => /^aztec1[a-z0-9]{10,}$/.test(a),
      describeDestinations: (): DestinationPoolDescriptor[] => [
        {
          id: 'aztec-testnet:usdc:confidential',
          adapterId: 'aztec-privacy',
          chain: 'aztec',
          network: 'aztec-testnet',
          networkName: 'Aztec Testnet',
          label: 'USDC Privacy Pool on Aztec Testnet',
          privacyMode: 'confidential',
          maturity: 'experimental',
          usdcContract: '0xaztecusdc',
          usdcIssuer: null,
          usdcSymbol: 'USDC',
          usdcDecimals: 6,
          poolContract: '0xaztecpool',
          settlementRecipient: 'aztec1receiver00000001',
          routingAssetId: FUTURE_ASSET,
          directPoolDeposit: true,
          requiresShielding: false,
          capabilities: {
            supportsDirectDeposit: true,
            supportsCrossChainRouting: true,
            supportsConfidentialPool: true,
            supportsConfidentialTransfers: true,
            supportsConfidentialWithdrawals: true,
            requiresShielding: false,
            supportsShieldingRetry: false,
            supportsIndependentFinalityVerification: true,
          },
          eligible: true,
          unavailableReason: null,
        },
      ],
      canAcceptRoutedAsset: (dest, assetId) => ({
        accepted: dest.routingAssetId === assetId,
        requiresShielding: false,
        directPoolDeposit: true,
      }),
      verifyDestinationSettlement: async ({ txHash, recipient }) => ({
        verified: true,
        settledAmount: '9974000',
        txHash,
        destinationAsset: 'USDC',
        destinationContract: '0xaztecusdc',
        recipient,
        blockOrLedger: 'aztec-block-1',
      }),
    };

    const registry = makeRegistry(futureAdapter);
    const orchestrator = new DepositOrchestrator(registry, createMockRouter({ supportedDestinations: [FUTURE_ASSET] }));
    const { creditor, creditedByKey } = createIdempotentCreditor();

    const dests = await orchestrator.listDestinations(dualAccount);
    expect(dests.map((d) => d.id)).toEqual(['aztec-testnet:usdc:confidential']);

    const started = await orchestrator.startDeposit({
      account: dualAccount,
      sourceAssetKey: 'USDT_BASE_SEPOLIA',
      destinationId: 'aztec-testnet:usdc:confidential',
      amountUnits: '10000000',
      refundAddress: EVM_REFUND,
    });
    const synced = await orchestrator.syncRoutingStatus(started);
    const credited = await orchestrator.verifyAndComplete(synced, dualAccount, creditor);
    expect(credited.state).toBe('LEDGER_CREDITED');
    expect(credited.destinationChain).toBe('aztec');
    expect(creditedByKey.get(`credit:aztec:${MOCK_STELLAR_TX}`)?.destinationChain).toBe('aztec');
  });
});
