import {
  ConfidentialSavingsRegistry,
  SavingsError,
  aggregateSavingsBalances,
  canTransitionSavingsOperation,
  mergeSavingsHistory,
  rescaleUnits,
  type ConfidentialSavingsProvider,
  type SavingsAccountDescriptor,
  type SavingsBalance,
  type SavingsContext,
  type SavingsHistoryEntry,
  type SavingsOperationHandle,
  type SavingsProviderCapabilities,
  type SavingsVerb,
} from '../src/savings';

const ctx: SavingsContext = { uid: 'uid-1', scope: 'PERSONAL', businessId: null, email: null, emailVerified: true, authTime: 1766361600 };

const caps = (over: Partial<SavingsProviderCapabilities> = {}): SavingsProviderCapabilities => ({
  supportsDeposits: true,
  supportsPrivateTransfers: true,
  supportsWithdrawals: true,
  supportsViewingKeyCustody: true,
  supportsViewingKeyRecovery: true,
  requiresDeviceAuthorization: true,
  serverObservableBalance: true,
  serverObservableHistory: true,
  supportsReconciliation: true,
  ...over,
});

function account(over: Partial<SavingsAccountDescriptor> & { providerId: string }): SavingsAccountDescriptor {
  return {
    accountRef: over.providerId + '-account',
    accountAddress: '0x1',
    status: 'ACTIVE',
    scope: 'PERSONAL',
    chain: over.providerId,
    network: 'testnet',
    privacyMode: 'confidential',
    asset: { symbol: 'USDC', decimals: 6, contract: null, issuer: null },
    balanceSource: 'LEDGER',
    custody: 'DEVICE_KEYS',
    maturity: 'testnet_ready',
    deviceFlow: 'fake-v1',
    addableUnits: null,
    supportedVerbs: ['ADD', 'SEND', 'WITHDRAW'] as SavingsVerb[],
    unavailableReason: null,
    ...over,
  };
}

function balance(over: Partial<SavingsBalance> & { providerId: string }): SavingsBalance {
  return {
    accountRef: over.providerId + '-account',
    decimals: 6,
    availableUnits: '0',
    pendingUnits: '0',
    confirmedUnits: null,
    source: 'LEDGER',
    verifiedAt: '2026-12-22T00:00:00.000Z',
    stale: false,
    unavailableReason: null,
    ...over,
  };
}

class FakeProvider implements ConfidentialSavingsProvider {
  prepared: Array<{ verb: SavingsVerb; amountUnits: string }> = [];

  constructor(
    readonly id: string,
    readonly chain: string,
    readonly maturity: SavingsAccountDescriptor['maturity'],
    readonly capabilities: SavingsProviderCapabilities,
    private readonly descriptor: SavingsAccountDescriptor,
    private readonly reported: SavingsBalance | Error,
    private readonly history: SavingsHistoryEntry[] = [],
  ) {}

  async describeAccount(): Promise<SavingsAccountDescriptor> {
    return this.descriptor;
  }

  async readBalance(): Promise<SavingsBalance> {
    if (this.reported instanceof Error) throw this.reported;
    return this.reported;
  }

  async readHistory(_c: SavingsContext, _a: SavingsAccountDescriptor, limit: number): Promise<SavingsHistoryEntry[]> {
    return this.history.slice(0, limit);
  }

  async prepareOperation(
    _c: SavingsContext,
    a: SavingsAccountDescriptor,
    request: { verb: SavingsVerb; amountUnits: string; decimals: number },
  ): Promise<SavingsOperationHandle> {
    this.prepared.push({ verb: request.verb, amountUnits: request.amountUnits });
    return {
      providerId: this.id,
      operationId: this.id + '-op',
      state: 'PREPARED',
      verb: request.verb,
      amountUnits: request.amountUnits,
      decimals: a.asset.decimals,
      requiresDeviceAuthorization: this.capabilities.requiresDeviceAuthorization,
      deviceFlow: a.deviceFlow,
      txRef: null,
      explorerUrl: null,
    };
  }
}

describe('rescaleUnits', () => {
  it('upscales exactly', () => {
    expect(rescaleUnits('1500000', 6, 7)).toBe('15000000');
    expect(rescaleUnits('0', 6, 7)).toBe('0');
  });

  it('floors on downscale instead of inventing precision', () => {
    expect(rescaleUnits('15000009', 7, 6)).toBe('1500000');
    expect(rescaleUnits('-15000009', 7, 6)).toBe('-1500001');
  });

  it('rejects non-integer units', () => {
    expect(() => rescaleUnits('1.5', 6, 7)).toThrow(SavingsError);
  });
});

describe('aggregateSavingsBalances', () => {
  it('sums across providers at the highest precision', () => {
    const result = aggregateSavingsBalances([
      balance({ providerId: 'strk20', decimals: 6, availableUnits: '2000000', pendingUnits: '500000' }),
      balance({ providerId: 'stellar', decimals: 7, availableUnits: '13000000', pendingUnits: '0', source: 'DEVICE' }),
    ]);
    expect(result.decimals).toBe(7);
    expect(result.availableUnits).toBe('33000000');
    expect(result.pendingUnits).toBe('5000000');
    expect(result.totalUnits).toBe('38000000');
    expect(result.complete).toBe(true);
    expect(result.confirmedUnits).toBeNull();
  });

  it('reports confirmed only when every counted provider reports it', () => {
    const both = aggregateSavingsBalances([
      balance({ providerId: 'a', availableUnits: '100', pendingUnits: '0', confirmedUnits: '150' }),
      balance({ providerId: 'b', availableUnits: '200', pendingUnits: '0', confirmedUnits: '200' }),
    ]);
    expect(both.confirmedUnits).toBe('350');
    const partial = aggregateSavingsBalances([
      balance({ providerId: 'a', availableUnits: '100', pendingUnits: '0', confirmedUnits: '150' }),
      balance({ providerId: 'b', availableUnits: '200', pendingUnits: '0', confirmedUnits: null }),
    ]);
    expect(partial.confirmedUnits).toBeNull();
  });

  it('excludes stale or unknown sources and marks the total incomplete', () => {
    const result = aggregateSavingsBalances([
      balance({ providerId: 'strk20', availableUnits: '2000000', pendingUnits: '0' }),
      balance({ providerId: 'stellar', availableUnits: null, pendingUnits: null, stale: true }),
    ]);
    expect(result.availableUnits).toBe('2000000');
    expect(result.complete).toBe(false);
    expect(result.sources.find((s) => s.providerId === 'stellar')?.counted).toBe(false);
    expect(result.sources.find((s) => s.providerId === 'stellar')?.unavailableReason).toBe('stale');
  });

  it('refuses to count one provider twice', () => {
    expect(() =>
      aggregateSavingsBalances([balance({ providerId: 'strk20' }), balance({ providerId: 'strk20' })]),
    ).toThrow(SavingsError);
  });

  it('is empty and incomplete with no providers', () => {
    const result = aggregateSavingsBalances([]);
    expect(result.availableUnits).toBe('0');
    expect(result.complete).toBe(false);
  });
});

describe('mergeSavingsHistory', () => {
  const entry = (id: string, providerId: string, at: string): SavingsHistoryEntry => ({
    id,
    providerId,
    verb: 'ADD',
    amountUnits: '1',
    decimals: 6,
    state: 'CONFIRMED',
    txRef: null,
    explorerUrl: null,
    occurredAt: at,
  });

  it('merges newest first across providers and drops duplicates', () => {
    const merged = mergeSavingsHistory(
      [
        [entry('1', 'strk20', '2026-12-20T10:00:00.000Z'), entry('1', 'strk20', '2026-12-20T10:00:00.000Z')],
        [entry('1', 'stellar', '2026-12-21T10:00:00.000Z')],
      ],
      10,
    );
    expect(merged.map((e) => e.providerId)).toEqual(['stellar', 'strk20']);
  });

  it('honours the limit', () => {
    const merged = mergeSavingsHistory([[entry('1', 'a', '2026-12-21T10:00:00.000Z'), entry('2', 'a', '2026-12-20T10:00:00.000Z')]], 1);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.id).toBe('1');
  });
});

describe('ConfidentialSavingsRegistry', () => {
  const strk20 = () =>
    new FakeProvider(
      'strk20',
      'starknet',
      'testnet_ready',
      caps(),
      account({ providerId: 'strk20' }),
      balance({ providerId: 'strk20', availableUnits: '2000000', pendingUnits: '100000' }),
      [
        {
          id: 'op-1',
          providerId: 'strk20',
          verb: 'ADD',
          amountUnits: '2000000',
          decimals: 6,
          state: 'CONFIRMED',
          txRef: '0xabc',
          explorerUrl: null,
          occurredAt: '2026-12-21T10:00:00.000Z',
        },
      ],
    );

  const stellar = () =>
    new FakeProvider(
      'stellar',
      'stellar',
      'production_ready',
      caps({ serverObservableBalance: false, serverObservableHistory: false }),
      account({
        providerId: 'stellar',
        asset: { symbol: 'USDC', decimals: 7, contract: null, issuer: null },
        balanceSource: 'DEVICE',
        maturity: 'production_ready',
      }),
      balance({ providerId: 'stellar', decimals: 7, availableUnits: null, pendingUnits: null, source: 'DEVICE', stale: true, unavailableReason: 'device' }),
    );

  it('refuses a duplicate registration', () => {
    const registry = new ConfidentialSavingsRegistry([strk20()]);
    expect(() => registry.register(strk20())).toThrow(SavingsError);
  });

  it('aggregates one balance over both providers', async () => {
    const registry = new ConfidentialSavingsRegistry([strk20(), stellar()]);
    const { snapshot, balance: total } = await registry.aggregate(ctx);
    expect(snapshot.ready).toBe(true);
    expect(snapshot.accounts).toHaveLength(2);
    expect(total.availableUnits).toBe('20000000');
    expect(total.decimals).toBe(7);
    expect(total.complete).toBe(false);
  });

  it('keeps a failing provider from breaking the read', async () => {
    const broken = new FakeProvider('broken', 'evm', 'experimental', caps(), account({ providerId: 'broken' }), new Error('rpc down'));
    const registry = new ConfidentialSavingsRegistry([strk20(), broken]);
    const { balance: total } = await registry.aggregate(ctx);
    expect(total.availableUnits).toBe('2000000');
    expect(total.sources.find((s) => s.providerId === 'broken')?.unavailableReason).toBe('unreachable');
  });

  it('reads history only from providers that can serve it', async () => {
    const registry = new ConfidentialSavingsRegistry([strk20(), stellar()]);
    const history = await registry.readHistory(ctx, 10);
    expect(history).toHaveLength(1);
    expect(history[0]!.providerId).toBe('strk20');
  });

  it('routes a verb to the most mature eligible provider without asking the user', () => {
    const registry = new ConfidentialSavingsRegistry([strk20(), stellar()]);
    const accounts = [account({ providerId: 'strk20' }), account({ providerId: 'stellar', maturity: 'production_ready' })];
    expect(registry.routeVerb(accounts, 'SEND').providerId).toBe('stellar');
  });

  it('refuses to route to a provider that cannot serve the verb', () => {
    const registry = new ConfidentialSavingsRegistry([strk20()]);
    const accounts = [account({ providerId: 'strk20', supportedVerbs: ['ADD'] })];
    expect(() => registry.routeVerb(accounts, 'WITHDRAW')).toThrow(SavingsError);
    expect(() => registry.routeVerb(accounts, 'ADD', 'nope')).toThrow(SavingsError);
  });

  it('refuses to route to an account that is not ready', () => {
    const registry = new ConfidentialSavingsRegistry([strk20()]);
    const accounts = [account({ providerId: 'strk20', status: 'PROVISIONING' })];
    expect(() => registry.routeVerb(accounts, 'ADD', 'strk20')).toThrow(SavingsError);
    expect(() => registry.routeVerb(accounts, 'ADD')).toThrow(SavingsError);
  });

  it('prepares through the routed provider', async () => {
    const provider = strk20();
    const registry = new ConfidentialSavingsRegistry([provider]);
    const handle = await registry.prepareOperation(ctx, {
      verb: 'ADD',
      amountUnits: '1000000',
      decimals: 6,
      requestKey: 'key-1',
      recipientAccountRef: null,
      destinationAddress: null,
    });
    expect(handle.providerId).toBe('strk20');
    expect(provider.prepared).toEqual([{ verb: 'ADD', amountUnits: '1000000' }]);
  });
});

describe('savings operation states', () => {
  it('allows the real lifecycle and blocks resurrection', () => {
    expect(canTransitionSavingsOperation('PREPARED', 'AWAITING_AUTHORIZATION')).toBe(true);
    expect(canTransitionSavingsOperation('AUTHORIZED', 'SUBMITTED')).toBe(true);
    expect(canTransitionSavingsOperation('SUBMITTED', 'CONFIRMED')).toBe(true);
    expect(canTransitionSavingsOperation('CONFIRMED', 'SUBMITTED')).toBe(false);
    expect(canTransitionSavingsOperation('FAILED', 'CONFIRMED')).toBe(false);
  });
});
