import {
  DEFAULT_SETTLEMENT_CHAIN,
  DepositOrchestrator,
  NearPublicSettlementAdapter,
  SettlementAdapterRegistry,
  SettlementError,
  StarknetPrivacySettlementAdapter,
  StellarConfidentialSettlementAdapter,
  StellarPublicSettlementAdapter,
  resolveDefaultDestination,
  resolveSettlementRoute,
  type AccountDestinationContext,
  type LedgerCreditor,
  type RouteAsset,
  type RoutingProvider,
} from '../src/index';

const STELLAR_ISSUER = 'GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN';
const STELLAR_CUSTODY = 'GCT6DES6YATYWLLCICJHXACMWQE37Z6TXV3A3KCTJ6J7YYI5SSBOCCSN';
const STELLAR_CONF_ACCOUNT = 'GCHEWGNXDI3DIMXIB3JLSERMHNDCPN5YRQPSLQ5JF3MUTYIPXNKYOQI5';
const STELLAR_POOL = 'CC3Y62YZNQ5O3H3C3B5W4U2Q5Q3G2X7G5T2Z6B3Q4K6E5V7W5A3C6E2P';
const STELLAR_USDC_ASSET = 'nep141:stellar-0da9087074a12ebeb5dcdc8bcf33cf163ab498fc.tp-omft.testnet';
const NEAR_USDC_CONTRACT = 'usdc.tidepool-sandbox.testnet';
const NEAR_USDC_ASSET = `nep141:${NEAR_USDC_CONTRACT}`;
const EVM_REFUND = '0x1111111111111111111111111111111111111111';
const STELLAR_TX = 'f1e2d3c4b5a6f1e2d3c4b5a6f1e2d3c4b5a6f1e2d3c4b5a6f1e2d3c4b5a6f1e2';

const ASSETS: RouteAsset[] = [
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
    key: 'XLM_STELLAR',
    assetId: 'nep141:stellar.tp-omft.testnet',
    symbol: 'XLM',
    decimals: 7,
    chain: 'stellar',
    network: 'stellar-testnet',
    networkName: 'Stellar Testnet',
    tokenAddress: null,
    issuer: null,
    depositMode: 'MEMO',
    priceUsd: 0.12,
    native: true,
  },
  {
    key: 'USDC_BASE_SEPOLIA',
    assetId: 'nep141:base-0xusdc.tp-omft.testnet',
    symbol: 'USDC',
    decimals: 6,
    chain: 'evm',
    network: 'base-sepolia',
    networkName: 'Base Sepolia',
    tokenAddress: '0x0000000000000000000000000000000000000002',
    issuer: null,
    depositMode: null,
    priceUsd: 1,
    native: false,
  },
];

function createRouter(overrides: { destinationTxHash?: string; settledAmountOut?: string; onQuote?: jest.Mock } = {}): RoutingProvider {
  let seq = 0;
  return {
    id: 'mock-tidepool',
    async listSupportedAssets() {
      return ASSETS;
    },
    async supportsDestinationAsset(assetId) {
      return assetId === STELLAR_USDC_ASSET || assetId === NEAR_USDC_ASSET;
    },
    async quoteRoute(input) {
      overrides.onQuote?.(input);
      seq += 1;
      const isStellar = input.destinationAssetId === STELLAR_USDC_ASSET;
      return {
        providerId: 'mock-tidepool',
        routeId: `route-${seq}`,
        originAssetId: input.originAssetId,
        destinationAssetId: input.destinationAssetId,
        amountIn: input.amount,
        minAmountIn: input.amount,
        amountOut: isStellar ? '99800000' : '9980000',
        minAmountOut: isStellar ? '98800000' : '9880000',
        deadline: input.deadlineIso,
        timeEstimateSeconds: 45,
        depositAddress: input.dry ? null : '0x2222222222222222222222222222222222222222',
        depositMemo: null,
        amountInUsd: '10.00',
        amountOutUsd: '9.98',
        providerSpreadUsd: '0.02',
        rawQuote: {},
      };
    },
    async getRouteStatus(_addr, _memo) {
      const tx = overrides.destinationTxHash ?? STELLAR_TX;
      return {
        providerStatus: 'SUCCESS',
        stage: 'COMPLETED',
        originTxHashes: ['0xsrc999'],
        destinationTxHashes: [tx],
        destinationExplorerUrls: [`https://stellar.expert/explorer/testnet/tx/${tx}`],
        settledAmountOut: overrides.settledAmountOut ?? '99800000',
        refundedAmount: null,
        refundReason: null,
      };
    },
  };
}

function mockHorizon(opts: { to?: string; issuer?: string; amount?: string; successful?: boolean } = {}): typeof fetch {
  return (async (url: string | URL | Request) => {
    if (String(url).includes('/operations')) {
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
                asset_code: 'USDC',
                asset_issuer: opts.issuer ?? STELLAR_ISSUER,
                amount: opts.amount ?? '9.9800000',
              },
            ],
          },
        }),
      } as Response;
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ successful: opts.successful ?? true, ledger: 987654 }),
    } as Response;
  }) as typeof fetch;
}

function createIdempotentCreditor() {
  const seen = new Map<string, { ledgerCreditRef: string; creditedAmount: string; destinationChain: string; privacyMode: string }>();
  const calls: Array<{ idempotencyKey: string; destinationChain: string; privacyMode: string; amount: string }> = [];
  const creditor: LedgerCreditor = {
    async creditDeposit(input) {
      calls.push({ idempotencyKey: input.idempotencyKey, destinationChain: input.destinationChain, privacyMode: input.privacyMode, amount: input.amount });
      const prev = seen.get(input.idempotencyKey);
      if (prev) return { ledgerCreditRef: prev.ledgerCreditRef, creditedAmount: prev.creditedAmount };
      const ref = `ledger-credit-${seen.size + 1}`;
      seen.set(input.idempotencyKey, {
        ledgerCreditRef: ref,
        creditedAmount: input.amount,
        destinationChain: input.destinationChain,
        privacyMode: input.privacyMode,
      });
      return { ledgerCreditRef: ref, creditedAmount: input.amount };
    },
  };
  return { creditor, seen, calls };
}

describe('Stellar default USDC settlement & centralized routing', () => {
  const publicUser: AccountDestinationContext = {
    uid: 'user-public',
    privacyMode: 'public',
    nearAccountId: 'alice.testnet',
    stellarConfidentialAccount: null,
    stellarSettlementAddress: STELLAR_CUSTODY,
    starknetAccount: null,
  };

  const confidentialUser: AccountDestinationContext = {
    uid: 'user-conf',
    privacyMode: 'confidential',
    nearAccountId: 'alice-conf.testnet',
    stellarConfidentialAccount: STELLAR_CONF_ACCOUNT,
    stellarSettlementAddress: STELLAR_CUSTODY,
    starknetAccount: null,
  };

  function makeFullRegistry(opts: {
    horizonFetch?: typeof fetch;
    shieldExecutor?: ConstructorParameters<typeof StellarConfidentialSettlementAdapter>[0]['shieldExecutor'];
    confidentialVerifier?: ConstructorParameters<typeof StellarConfidentialSettlementAdapter>[0]['confidentialVerifier'];
  } = {}) {
    const reg = new SettlementAdapterRegistry();
    // Deliberately register NEAR first to prove routing policy (not registration order) sets Stellar as default.
    reg.register(
      new NearPublicSettlementAdapter({
        network: 'testnet',
        usdcContract: NEAR_USDC_CONTRACT,
        verifyNearTransfer: async ({ txHash, recipient }) => ({
          verified: true,
          settledAmount: '9980000',
          txHash,
          destinationAsset: 'USDC',
          destinationContract: NEAR_USDC_CONTRACT,
          recipient,
          blockOrLedger: 'near-block-42',
        }),
      }),
    );
    reg.register(
      new StellarPublicSettlementAdapter({
        network: 'testnet',
        horizonUrl: 'https://horizon-testnet.stellar.org',
        usdcIssuer: STELLAR_ISSUER,
        routingUsdcAssetId: STELLAR_USDC_ASSET,
        fetchImpl: opts.horizonFetch ?? mockHorizon(),
      }),
    );
    reg.register(
      new StellarConfidentialSettlementAdapter({
        network: 'testnet',
        horizonUrl: 'https://horizon-testnet.stellar.org',
        usdcIssuer: STELLAR_ISSUER,
        usdcSacContract: null,
        confidentialPoolContract: STELLAR_POOL,
        routingUsdcAssetId: STELLAR_USDC_ASSET,
        fetchImpl: opts.horizonFetch ?? mockHorizon(),
        shieldExecutor: opts.shieldExecutor,
        confidentialVerifier: opts.confidentialVerifier,
      }),
    );
    reg.register(new StarknetPrivacySettlementAdapter({ network: 'sepolia' }));
    return reg;
  }

  test('authoritative default settlement chain is Stellar and public accounts default to Stellar Public over NEAR', async () => {
    expect(DEFAULT_SETTLEMENT_CHAIN).toBe('stellar');

    const registry = makeFullRegistry();
    const orchestrator = new DepositOrchestrator(registry, createRouter());
    const dests = await orchestrator.listDestinations(publicUser);

    expect(dests[0]?.id).toBe('stellar-testnet:usdc:public');
    expect(dests[0]?.isDefault).toBe(true);
    expect(dests[0]?.eligible).toBe(true);

    const near = dests.find((d) => d.id === 'near-testnet:usdc:public')!;
    expect(near.eligible).toBe(true);
    expect(near.isDefault).toBe(false);

    const defaultDest = resolveDefaultDestination(registry, publicUser);
    expect(defaultDest.destination.id).toBe('stellar-testnet:usdc:public');
    expect(defaultDest.destination.isDefault).toBe(true);
  });

  test('public deposit with no explicit destinationId defaults to Stellar Public, verifies on Horizon, and credits once', async () => {
    const onQuote = jest.fn();
    const registry = makeFullRegistry();
    const orchestrator = new DepositOrchestrator(registry, createRouter({ onQuote }));
    const { creditor, seen, calls } = createIdempotentCreditor();

    const started = await orchestrator.startDeposit({
      account: publicUser,
      sourceAssetKey: 'USDC_BASE_SEPOLIA',
      amountUnits: '10000000',
      refundAddress: EVM_REFUND,
    });

    expect(started.destinationId).toBe('stellar-testnet:usdc:public');
    expect(started.destinationChain).toBe('stellar');
    expect(started.destinationNetwork).toBe('stellar-testnet');
    expect(started.privacyMode).toBe('public');
    expect(started.requiresShielding).toBe(false);
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ destinationAssetId: STELLAR_USDC_ASSET, recipientAddress: STELLAR_CUSTODY }));

    const synced = await orchestrator.syncRoutingStatus(started);
    expect(synced.sourceTxHash).toBe('0xsrc999');
    expect(synced.destinationTxHash).toBe(STELLAR_TX);

    const credited = await orchestrator.verifyAndComplete(synced, publicUser, creditor);
    expect(credited.state).toBe('LEDGER_CREDITED');
    expect(credited.actualSettledAmount).toBe('99800000');
    expect(credited.actualCreditedAmount).toBe('99800000');
    expect(calls).toHaveLength(1);
    expect(seen.get(`credit:stellar:${STELLAR_TX}`)?.destinationChain).toBe('stellar');

    // Duplicate event replay cannot double-credit
    const replay = await orchestrator.verifyAndComplete(credited, publicUser, creditor);
    expect(replay.state).toBe('LEDGER_CREDITED');
    expect(calls).toHaveLength(1);
  });

  test('public user can explicitly choose NEAR settlement and existing NEAR flow remains intact', async () => {
    const onQuote = jest.fn();
    const registry = makeFullRegistry();
    const orchestrator = new DepositOrchestrator(
      registry,
      createRouter({ onQuote, destinationTxHash: 'near-tx-explicit-1', settledAmountOut: '9980000' }),
    );
    const { creditor, seen, calls } = createIdempotentCreditor();

    const started = await orchestrator.startDeposit({
      account: publicUser,
      sourceAssetKey: 'USDC_BASE_SEPOLIA',
      settlementNetwork: 'near-testnet',
      amountUnits: '10000000',
      refundAddress: EVM_REFUND,
    });

    expect(started.destinationId).toBe('near-testnet:usdc:public');
    expect(started.destinationChain).toBe('near');
    expect(started.destinationRecipient).toBe('alice.testnet');
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ destinationAssetId: NEAR_USDC_ASSET, recipientAddress: 'alice.testnet' }));

    const synced = await orchestrator.syncRoutingStatus(started);
    const credited = await orchestrator.verifyAndComplete(synced, publicUser, creditor);
    expect(credited.state).toBe('LEDGER_CREDITED');
    expect(credited.destinationChain).toBe('near');
    expect(calls).toHaveLength(1);
    expect(seen.get('credit:near:near-tx-explicit-1')?.destinationChain).toBe('near');
  });

  test('confidential user defaults to Stellar Confidential and refuses silent downgrade to Public or NEAR', async () => {
    const registry = makeFullRegistry({
      shieldExecutor: async ({ settledAmount }) => ({
        ok: true,
        shieldingTxHash: 'soroban-shield-conf-1',
        confidentialRef: 'conf-note-1',
        shieldedAmount: settledAmount,
      }),
      confidentialVerifier: async ({ confidentialRef, expectedAmount }) => ({
        verified: true,
        confidentialRef,
        creditedAmount: expectedAmount,
        poolContract: STELLAR_POOL,
      }),
    });
    const orchestrator = new DepositOrchestrator(registry, createRouter());
    const dests = await orchestrator.listDestinations(confidentialUser);

    const stellarConf = dests.find((d) => d.id === 'stellar-testnet:usdc:confidential')!;
    const stellarPub = dests.find((d) => d.id === 'stellar-testnet:usdc:public')!;
    expect(stellarConf.eligible).toBe(true);
    expect(stellarConf.isDefault).toBe(true);
    expect(stellarPub.eligible).toBe(false);

    // Explicit attempt to downgrade Confidential user to NEAR Public MUST throw, never fall back.
    await expect(
      orchestrator.quoteDeposit({
        account: confidentialUser,
        sourceAssetKey: 'USDT_BASE_SEPOLIA',
        destinationId: 'near-testnet:usdc:public',
        amountUnits: '10000000',
        refundAddress: EVM_REFUND,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_DESTINATION' });

    // Explicit attempt to downgrade Confidential user to Stellar Public MUST throw.
    await expect(
      orchestrator.quoteDeposit({
        account: confidentialUser,
        sourceAssetKey: 'USDT_BASE_SEPOLIA',
        destinationId: 'stellar-testnet:usdc:public',
        amountUnits: '10000000',
        refundAddress: EVM_REFUND,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_DESTINATION' });

    // Default (omitted destinationId) routes to Stellar Confidential, shields, verifies, and credits once.
    const started = await orchestrator.startDeposit({
      account: confidentialUser,
      sourceAssetKey: 'USDT_BASE_SEPOLIA',
      amountUnits: '10000000',
      refundAddress: EVM_REFUND,
    });
    expect(started.destinationId).toBe('stellar-testnet:usdc:confidential');
    expect(started.privacyMode).toBe('confidential');
    expect(started.requiresShielding).toBe(true);

    const synced = await orchestrator.syncRoutingStatus(started);
    const { creditor, calls } = createIdempotentCreditor();
    const credited = await orchestrator.verifyAndComplete(synced, confidentialUser, creditor);
    expect(credited.state).toBe('LEDGER_CREDITED');
    expect(credited.shieldingTxHash).toBe('soroban-shield-conf-1');
    expect(credited.confidentialSettlementRef).toBe('conf-note-1');
    expect(calls).toHaveLength(1);
  });

  test('rejects unsupported settlement networks and refuses crediting on wrong Stellar issuer', async () => {
    const registry = makeFullRegistry({ horizonFetch: mockHorizon({ issuer: STELLAR_CUSTODY }) });
    const orchestrator = new DepositOrchestrator(registry, createRouter());
    const dests = await orchestrator.listDestinations(publicUser);

    expect(() =>
      resolveSettlementRoute(registry, {
        account: publicUser,
        settlementNetwork: 'polygon-mainnet',
      }),
    ).toThrow(SettlementError);

    const started = await orchestrator.startDeposit({
      account: publicUser,
      sourceAssetKey: 'USDT_BASE_SEPOLIA',
      amountUnits: '10000000',
      refundAddress: EVM_REFUND,
    });
    const synced = await orchestrator.syncRoutingStatus(started);
    const { creditor, calls } = createIdempotentCreditor();
    const result = await orchestrator.verifyAndComplete(synced, publicUser, creditor);

    expect(result.state).toBe('MANUAL_RECONCILIATION_REQUIRED');
    expect(calls).toHaveLength(0);
  });
});
