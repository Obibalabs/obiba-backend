import {
  ConfidentialSavingsRegistry,
  SavingsError,
  aggregateSavingsBalances,
  canTransitionSavingsOperation,
  mergeSavingsHistory,
  reconcileLedgerBacking,
  rescaleUnits,
  type ConfidentialSavingsProvider,
  type SavingsAccountDescriptor,
  type SavingsBalance,
  type SavingsContext,
  type SavingsHistoryEntry,
  type SavingsOperationHandle,
  type SavingsPayoutRecipient,
  type SavingsPayoutRoute,
  type SavingsProviderCapabilities,
  type SavingsVerb,
} from '../src/savings';

const ctx: SavingsContext = { uid: 'uid-1', scope: 'PERSONAL', businessId: null, businessActions: [], email: null, emailVerified: true, authTime: 1766361600 };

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
    balanceRole: 'PRODUCT_BALANCE',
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
    unshieldedUnits: null,
    source: 'LEDGER',
    role: 'PRODUCT_BALANCE',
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

  it('keeps money parked in public out of pending but still inside the total', () => {
    const result = aggregateSavingsBalances([
      balance({ providerId: 'strk20', decimals: 6, availableUnits: '5100000', pendingUnits: '0',
        unshieldedUnits: '11100000' }),
    ]);
    expect(result.availableUnits).toBe('5100000');
    expect(result.pendingUnits).toBe('0');
    expect(result.unshieldedUnits).toBe('11100000');
    expect(result.totalUnits).toBe('16200000');
  });

  it('treats a provider with no public leg as nothing parked', () => {
    const result = aggregateSavingsBalances([
      balance({ providerId: 'stellar', decimals: 7, availableUnits: '11200000', pendingUnits: '0',
        unshieldedUnits: null, source: 'DEVICE' }),
    ]);
    expect(result.unshieldedUnits).toBe('0');
    expect(result.totalUnits).toBe('11200000');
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
    person: null,
    requested: false,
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
          person: null,
          requested: false,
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

class PayoutProvider implements ConfidentialSavingsProvider {
  asked: SavingsPayoutRecipient[] = [];

  constructor(
    readonly id: string,
    readonly chain: string,
    readonly maturity: SavingsAccountDescriptor['maturity'],
    private readonly outcome: (recipient: SavingsPayoutRecipient) => SavingsPayoutRoute | Error,
  ) {}

  readonly capabilities = caps();

  async describeAccount(c: SavingsContext): Promise<SavingsAccountDescriptor> {
    return account({ providerId: this.id, scope: c.scope, balanceRole: 'LEDGER_BACKING', supportedVerbs: [] });
  }

  async readBalance(): Promise<SavingsBalance> {
    return balance({ providerId: this.id, role: 'LEDGER_BACKING' });
  }

  async readHistory(): Promise<SavingsHistoryEntry[]> {
    return [];
  }

  async prepareOperation(): Promise<SavingsOperationHandle> {
    throw new SavingsError('UNSUPPORTED_VERB', 'business accounts do not prepare savings operations');
  }

  async resolvePayoutRoute(_c: SavingsContext, recipient: SavingsPayoutRecipient): Promise<SavingsPayoutRoute> {
    this.asked.push(recipient);
    const out = this.outcome(recipient);
    if (out instanceof Error) throw out;
    return out;
  }
}

const businessCtx: SavingsContext = {
  uid: 'uid-admin',
  scope: 'BUSINESS',
  businessId: 'a1b2c3d4e5f6a1b2c3d4e5f6',
  businessActions: ['business.view', 'payroll.prepare'],
  email: null,
  emailVerified: true,
  authTime: 1766361600,
};

const payoutRoute = (over: Partial<SavingsPayoutRoute> & { providerId: string; reference: string }): SavingsPayoutRoute => ({
  recipientRef: null,
  rail: 'rail',
  ready: false,
  requiresRecipientSetup: false,
  unavailableReason: null,
  ...over,
});

describe('business backing never becomes a second balance', () => {
  it('keeps ledger backing out of the product total', () => {
    const aggregate = aggregateSavingsBalances([
      balance({ providerId: 'device', role: 'PRODUCT_BALANCE', availableUnits: '1000000', pendingUnits: '0' }),
      balance({ providerId: 'treasury', role: 'LEDGER_BACKING', availableUnits: '9000000', pendingUnits: '500000' }),
    ]);
    expect(aggregate.availableUnits).toBe('1000000');
    expect(aggregate.totalUnits).toBe('1000000');
    expect(aggregate.backingUnits).toBe('9500000');
    expect(aggregate.sources.find((s) => s.providerId === 'treasury')!.counted).toBe(false);
    expect(aggregate.complete).toBe(true);
  });

  it('reports no product balance at all when every source is backing', () => {
    const aggregate = aggregateSavingsBalances([
      balance({ providerId: 'treasury', role: 'LEDGER_BACKING', availableUnits: '9000000', pendingUnits: '0' }),
    ]);
    expect(aggregate.availableUnits).toBe('0');
    expect(aggregate.totalUnits).toBe('0');
    expect(aggregate.confirmedUnits).toBeNull();
    expect(aggregate.complete).toBe(false);
    expect(aggregate.backingComplete).toBe(true);
  });

  it('withholds the backing figure when one backing source cannot be read', () => {
    const aggregate = aggregateSavingsBalances([
      balance({ providerId: 'a', role: 'LEDGER_BACKING', availableUnits: '1000000', pendingUnits: '0' }),
      balance({ providerId: 'b', role: 'LEDGER_BACKING', availableUnits: null, pendingUnits: null, stale: true, unavailableReason: 'omnibus_custody' }),
    ]);
    expect(aggregate.backingUnits).toBeNull();
    expect(aggregate.backingComplete).toBe(false);
  });
});

describe('reconcileLedgerBacking', () => {
  const ledger = { decimals: 6, availableUnits: '4000000', reservedUnits: '1000000' };

  it('compares the ledger with the backing at the finer scale', () => {
    const aggregate = aggregateSavingsBalances([
      balance({ providerId: 'treasury', role: 'LEDGER_BACKING', decimals: 7, availableUnits: '50000000', pendingUnits: '0' }),
    ]);
    const out = reconcileLedgerBacking(ledger, aggregate);
    expect(out).toMatchObject({ decimals: 7, ledgerUnits: '50000000', backingUnits: '50000000', driftUnits: '0', verdict: 'IN_SYNC', complete: true });
  });

  it('calls a shortfall short and a surplus over', () => {
    const short = reconcileLedgerBacking(
      ledger,
      aggregateSavingsBalances([balance({ providerId: 't', role: 'LEDGER_BACKING', availableUnits: '4000000', pendingUnits: '0' })]),
    );
    expect(short).toMatchObject({ verdict: 'SHORT', driftUnits: '-1000000' });
    const over = reconcileLedgerBacking(
      ledger,
      aggregateSavingsBalances([balance({ providerId: 't', role: 'LEDGER_BACKING', availableUnits: '6000000', pendingUnits: '0' })]),
    );
    expect(over).toMatchObject({ verdict: 'OVER', driftUnits: '1000000' });
  });

  it('says unknown rather than guessing when the backing is not observable', () => {
    const aggregate = aggregateSavingsBalances([
      balance({ providerId: 't', role: 'LEDGER_BACKING', availableUnits: null, pendingUnits: null, stale: true, unavailableReason: 'omnibus_custody' }),
    ]);
    expect(reconcileLedgerBacking(ledger, aggregate)).toMatchObject({ verdict: 'UNKNOWN', backingUnits: null, driftUnits: null, complete: false });
  });
});

describe('confidential payout routing', () => {
  const ready = (id: string) => new PayoutProvider(id, id, 'testnet_ready', (r) => payoutRoute({ providerId: id, reference: r.reference, ready: true, recipientRef: 'personal:confidential' }));

  it('refuses to route for a personal scope', async () => {
    const registry = new ConfidentialSavingsRegistry([ready('one')]);
    await expect(registry.resolvePayoutRoutes(ctx, [{ reference: 'e1', uid: 'uid-2', handle: null }])).rejects.toThrow(SavingsError);
  });

  it('prefers the more mature provider and stays deterministic', async () => {
    const mature = new PayoutProvider('zeta', 'zeta', 'production_ready', (r) => payoutRoute({ providerId: 'zeta', reference: r.reference, ready: true }));
    const registry = new ConfidentialSavingsRegistry([ready('alpha'), mature]);
    const [decision] = await registry.resolvePayoutRoutes(businessCtx, [{ reference: 'e1', uid: 'uid-2', handle: null }]);
    expect(decision!.chosen!.providerId).toBe('zeta');
    expect(decision!.routes).toHaveLength(2);
  });

  it('chooses nobody when no provider is ready and says the recipient needs setup', async () => {
    const notReady = new PayoutProvider('alpha', 'alpha', 'testnet_ready', (r) =>
      payoutRoute({ providerId: 'alpha', reference: r.reference, ready: false, requiresRecipientSetup: true, unavailableReason: 'recipient_setup' }),
    );
    const registry = new ConfidentialSavingsRegistry([notReady]);
    const [decision] = await registry.resolvePayoutRoutes(businessCtx, [{ reference: 'e1', uid: 'uid-2', handle: null }]);
    expect(decision!.chosen).toBeNull();
    expect(decision!.routes[0]).toMatchObject({ requiresRecipientSetup: true, unavailableReason: 'recipient_setup' });
    expect(() => registry.choosePayoutRoute(decision!.routes)).toThrow(SavingsError);
  });

  it('survives a provider that throws and never reports it ready', async () => {
    const broken = new PayoutProvider('alpha', 'alpha', 'testnet_ready', () => new Error('boom'));
    const registry = new ConfidentialSavingsRegistry([broken, ready('beta')]);
    const [decision] = await registry.resolvePayoutRoutes(businessCtx, [{ reference: 'e1', uid: 'uid-2', handle: null }]);
    expect(decision!.routes.find((r) => r.providerId === 'alpha')).toMatchObject({ ready: false, unavailableReason: 'unreachable' });
    expect(decision!.chosen!.providerId).toBe('beta');
  });

  it('answers every recipient it was asked about, in order', async () => {
    const provider = new PayoutProvider('alpha', 'alpha', 'testnet_ready', (r) =>
      payoutRoute({ providerId: 'alpha', reference: r.reference, ready: r.uid !== null, unavailableReason: r.uid ? null : 'recipient_unknown' }),
    );
    const registry = new ConfidentialSavingsRegistry([provider]);
    const decisions = await registry.resolvePayoutRoutes(businessCtx, [
      { reference: 'e1', uid: 'uid-2', handle: null },
      { reference: 'e2', uid: null, handle: null },
    ]);
    expect(decisions.map((d) => [d.reference, d.chosen !== null])).toEqual([
      ['e1', true],
      ['e2', false],
    ]);
  });
});
