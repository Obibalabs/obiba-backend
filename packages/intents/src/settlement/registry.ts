import { SettlementError, type AccountDestinationContext, type ChainSettlementAdapter, type DestinationPoolDescriptor, type PrivacyKind } from './types';
import { resolveDefaultDestination, resolveSettlementRoute, type ResolvedSettlementRoute, type SettlementRouteRequest } from './routing-policy';

export class SettlementAdapterRegistry {
  private readonly adapters = new Map<string, ChainSettlementAdapter>();

  constructor(initial: ChainSettlementAdapter[] = []) {
    for (const a of initial) this.register(a);
  }

  register(adapter: ChainSettlementAdapter): void {
    if (this.adapters.has(adapter.id)) {
      throw new Error(`settlement adapter ${adapter.id} is already registered`);
    }
    this.adapters.set(adapter.id, adapter);
  }

  get(adapterId: string): ChainSettlementAdapter | undefined {
    return this.adapters.get(adapterId);
  }

  byChain(chain: string): ChainSettlementAdapter[] {
    return [...this.adapters.values()].filter((a) => a.chain === chain);
  }

  list(): ChainSettlementAdapter[] {
    return [...this.adapters.values()];
  }

  discoverDestinations(ctx: AccountDestinationContext): DestinationPoolDescriptor[] {
    const out: DestinationPoolDescriptor[] = [];
    for (const adapter of this.adapters.values()) {
      out.push(...adapter.describeDestinations(ctx));
    }
    return out;
  }

  resolveDestination(ctx: AccountDestinationContext, destinationId: string): { adapter: ChainSettlementAdapter; destination: DestinationPoolDescriptor } {
    for (const adapter of this.adapters.values()) {
      const hit = adapter.describeDestinations(ctx).find((d) => d.id === destinationId);
      if (hit) return { adapter, destination: hit };
    }
    throw new SettlementError('UNSUPPORTED_DESTINATION', `Destination ${destinationId} is not registered.`);
  }

  resolveDefaultDestination(
    ctx: AccountDestinationContext,
    requestedPrivacyMode?: PrivacyKind | null,
  ): { adapter: ChainSettlementAdapter; destination: DestinationPoolDescriptor } {
    return resolveDefaultDestination(this, ctx, requestedPrivacyMode);
  }

  resolveRoute(request: SettlementRouteRequest): ResolvedSettlementRoute {
    return resolveSettlementRoute(this, request);
  }
}
