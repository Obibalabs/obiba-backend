import { aggregateSavingsBalances, mergeSavingsHistory, type AggregatedSavingsBalance } from './aggregate';
import {
  SavingsError,
  type ConfidentialSavingsProvider,
  type SavingsAccountDescriptor,
  type SavingsBalance,
  type SavingsContext,
  type SavingsHistoryEntry,
  type SavingsOperationHandle,
  type SavingsOperationRequest,
  type SavingsRecipientResolution,
  type SavingsVerb,
} from './types';

const MATURITY_RANK: Record<string, number> = {
  production_ready: 0,
  testnet_ready: 1,
  experimental: 2,
  incomplete: 3,
};

export interface SavingsAccountSnapshot {
  accounts: SavingsAccountDescriptor[];
  ready: boolean;
}

export class ConfidentialSavingsRegistry {
  private readonly providers = new Map<string, ConfidentialSavingsProvider>();

  constructor(initial: ConfidentialSavingsProvider[] = []) {
    for (const provider of initial) this.register(provider);
  }

  register(provider: ConfidentialSavingsProvider): void {
    if (this.providers.has(provider.id)) {
      throw new SavingsError('DUPLICATE_PROVIDER', `savings provider ${provider.id} is already registered`);
    }
    this.providers.set(provider.id, provider);
  }

  get(providerId: string): ConfidentialSavingsProvider {
    const provider = this.providers.get(providerId);
    if (!provider) throw new SavingsError('PROVIDER_NOT_REGISTERED', `savings provider ${providerId} is not registered`);
    return provider;
  }

  list(): ConfidentialSavingsProvider[] {
    return [...this.providers.values()];
  }

  byChain(chain: string): ConfidentialSavingsProvider[] {
    return this.list().filter((p) => p.chain === chain);
  }

  async describeAccounts(ctx: SavingsContext): Promise<SavingsAccountSnapshot> {
    const accounts = await Promise.all(
      this.list().map(async (provider) => {
        try {
          return await provider.describeAccount(ctx);
        } catch (err) {
          return unavailableAccount(provider, ctx, err);
        }
      }),
    );
    return { accounts, ready: accounts.some((a) => a.status === 'ACTIVE') };
  }

  async readBalances(ctx: SavingsContext, accounts: readonly SavingsAccountDescriptor[]): Promise<SavingsBalance[]> {
    return Promise.all(
      accounts.map(async (account) => {
        const provider = this.get(account.providerId);
        if (account.status !== 'ACTIVE') {
          return emptyBalance(account, account.unavailableReason ?? account.status.toLowerCase());
        }
        try {
          return await provider.readBalance(ctx, account);
        } catch {
          return emptyBalance(account, 'unreachable');
        }
      }),
    );
  }

  async aggregate(ctx: SavingsContext): Promise<{ snapshot: SavingsAccountSnapshot; balance: AggregatedSavingsBalance }> {
    const snapshot = await this.describeAccounts(ctx);
    const active = snapshot.accounts.filter((a) => a.status === 'ACTIVE');
    const balances = await this.readBalances(ctx, active);
    return { snapshot, balance: aggregateSavingsBalances(balances) };
  }

  async readHistory(ctx: SavingsContext, limit: number): Promise<SavingsHistoryEntry[]> {
    const { accounts } = await this.describeAccounts(ctx);
    const batches = await Promise.all(
      accounts
        .filter((a) => a.status === 'ACTIVE' && this.get(a.providerId).capabilities.serverObservableHistory)
        .map(async (account) => {
          try {
            return await this.get(account.providerId).readHistory(ctx, account, limit);
          } catch {
            return [] as SavingsHistoryEntry[];
          }
        }),
    );
    return mergeSavingsHistory(batches, limit);
  }

  async resolveRecipient(ctx: SavingsContext, query: string): Promise<SavingsRecipientResolution[]> {
    const providers = this.list().filter((p) => typeof p.resolveRecipient === 'function');
    return Promise.all(
      providers.map(async (provider) => {
        try {
          return await (provider.resolveRecipient as NonNullable<ConfidentialSavingsProvider['resolveRecipient']>)(ctx, query);
        } catch {
          return {
            providerId: provider.id,
            accountRef: null,
            handle: null,
            displayName: null,
            ready: false,
            unavailableReason: 'unreachable',
          };
        }
      }),
    );
  }

  routeVerb(accounts: readonly SavingsAccountDescriptor[], verb: SavingsVerb, providerId?: string | null): SavingsAccountDescriptor {
    if (providerId) {
      const hit = accounts.find((a) => a.providerId === providerId);
      if (!hit) throw new SavingsError('PROVIDER_NOT_REGISTERED', `savings provider ${providerId} has no account`);
      if (hit.status !== 'ACTIVE') throw new SavingsError('ACCOUNT_NOT_READY', `savings provider ${providerId} is not ready`);
      if (!hit.supportedVerbs.includes(verb)) throw new SavingsError('UNSUPPORTED_VERB', `savings provider ${providerId} cannot ${verb}`);
      return hit;
    }
    const eligible = accounts
      .filter((a) => a.status === 'ACTIVE' && a.supportedVerbs.includes(verb))
      .sort((a, b) => (MATURITY_RANK[a.maturity] ?? 9) - (MATURITY_RANK[b.maturity] ?? 9) || a.providerId.localeCompare(b.providerId));
    if (eligible.length === 0) throw new SavingsError('NO_PROVIDER_FOR_VERB', `no savings provider can ${verb}`);
    return eligible[0]!;
  }

  async prepareOperation(
    ctx: SavingsContext,
    request: SavingsOperationRequest,
    providerId?: string | null,
  ): Promise<SavingsOperationHandle> {
    const { accounts } = await this.describeAccounts(ctx);
    const account = this.routeVerb(accounts, request.verb, providerId);
    return this.get(account.providerId).prepareOperation(ctx, account, request);
  }
}

function unavailableAccount(provider: ConfidentialSavingsProvider, ctx: SavingsContext, err: unknown): SavingsAccountDescriptor {
  return {
    providerId: provider.id,
    accountRef: null,
    accountAddress: null,
    status: 'FAILED',
    scope: ctx.scope,
    chain: provider.chain,
    network: 'unknown',
    privacyMode: 'confidential',
    asset: { symbol: 'USDC', decimals: 6, contract: null, issuer: null },
    balanceSource: 'LEDGER',
    custody: 'DEVICE_KEYS',
    maturity: provider.maturity,
    deviceFlow: 'unavailable',
    addableUnits: null,
    supportedVerbs: [],
    unavailableReason: err instanceof SavingsError ? err.code.toLowerCase() : 'unreachable',
  };
}

function emptyBalance(account: SavingsAccountDescriptor, reason: string): SavingsBalance {
  return {
    providerId: account.providerId,
    accountRef: account.accountRef,
    decimals: account.asset.decimals,
    availableUnits: null,
    pendingUnits: null,
    confirmedUnits: null,
    source: account.balanceSource,
    verifiedAt: null,
    stale: true,
    unavailableReason: reason,
  };
}
