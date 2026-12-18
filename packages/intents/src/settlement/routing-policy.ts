import {
  SettlementError,
  type AccountDestinationContext,
  type ChainSettlementAdapter,
  type DestinationPoolDescriptor,
  type PrivacyKind,
} from './types';
import type { SettlementAdapterRegistry } from './registry';

export const DEFAULT_SETTLEMENT_CHAIN = 'stellar' as const;
export const SETTLEMENT_CHAIN_PRIORITY = ['stellar', 'starknet', 'near'] as const;

export interface SettlementRouteRequest {
  asset?: string;
  sourceNetwork?: string | null;
  settlementNetwork?: string | null;
  destinationId?: string | null;
  privacyMode?: PrivacyKind | null;
  account: AccountDestinationContext;
}

export interface ResolvedSettlementRoute {
  asset: string;
  sourceNetwork: string | null;
  settlementNetwork: string;
  settlementChain: string;
  privacyMode: PrivacyKind;
  adapter: ChainSettlementAdapter;
  destination: DestinationPoolDescriptor;
  isDefault: boolean;
  status: 'supported';
}

function chainRank(chain: string): number {
  const idx = SETTLEMENT_CHAIN_PRIORITY.indexOf(chain.toLowerCase() as (typeof SETTLEMENT_CHAIN_PRIORITY)[number]);
  return idx === -1 ? SETTLEMENT_CHAIN_PRIORITY.length + 1 : idx;
}

function matchesNetworkToken(dest: DestinationPoolDescriptor, requested: string): boolean {
  const q = requested.trim().toLowerCase();
  if (!q) return false;
  return dest.chain.toLowerCase() === q || dest.network.toLowerCase() === q || dest.id.toLowerCase() === q;
}

function chooseDefaultId(destinations: DestinationPoolDescriptor[], privacyMode: PrivacyKind): string | null {
  const eligibleForPrivacy = destinations
    .filter((d) => d.eligible && d.privacyMode === privacyMode)
    .sort((a, b) => chainRank(a.chain) - chainRank(b.chain));
  if (eligibleForPrivacy.length > 0) return eligibleForPrivacy[0]!.id;
  if (privacyMode === 'confidential') return null;
  const eligibleAny = destinations
    .filter((d) => d.eligible && d.privacyMode === 'public')
    .sort((a, b) => chainRank(a.chain) - chainRank(b.chain));
  return eligibleAny[0]?.id ?? null;
}

export function orderDestinations(
  destinations: DestinationPoolDescriptor[],
  accountPrivacyMode: PrivacyKind,
): DestinationPoolDescriptor[] {
  const defaultId = chooseDefaultId(destinations, accountPrivacyMode);
  return [...destinations]
    .sort((a, b) => {
      if (a.id === defaultId && b.id !== defaultId) return -1;
      if (b.id === defaultId && a.id !== defaultId) return 1;
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      const aPriv = a.privacyMode === accountPrivacyMode ? 0 : 1;
      const bPriv = b.privacyMode === accountPrivacyMode ? 0 : 1;
      if (aPriv !== bPriv) return aPriv - bPriv;
      const rankDiff = chainRank(a.chain) - chainRank(b.chain);
      if (rankDiff !== 0) return rankDiff;
      return a.id.localeCompare(b.id);
    })
    .map((d) => ({ ...d, isDefault: defaultId !== null && d.id === defaultId }));
}

export function resolveDefaultDestination(
  registry: SettlementAdapterRegistry,
  account: AccountDestinationContext,
  requestedPrivacyMode?: PrivacyKind | null,
): { adapter: ChainSettlementAdapter; destination: DestinationPoolDescriptor } {
  const targetPrivacy = requestedPrivacyMode ?? account.privacyMode;
  const discovered = registry.discoverDestinations(account);
  const defaultId = chooseDefaultId(discovered, targetPrivacy);
  if (!defaultId) {
    if (targetPrivacy === 'confidential') {
      throw new SettlementError(
        'UNSUPPORTED_DESTINATION',
        'No eligible confidential settlement destination is configured. Confidential deposits cannot be downgraded to public.',
      );
    }
    throw new SettlementError('UNSUPPORTED_DESTINATION', 'No eligible USDC settlement destination is currently available.');
  }
  const resolved = registry.resolveDestination(account, defaultId);
  return { adapter: resolved.adapter, destination: { ...resolved.destination, isDefault: true } };
}

export function resolveSettlementRoute(
  registry: SettlementAdapterRegistry,
  request: SettlementRouteRequest,
): ResolvedSettlementRoute {
  const asset = (request.asset ?? 'USDC').toUpperCase();
  if (asset !== 'USDC') {
    throw new SettlementError('ASSET_MISMATCH', `Settlement asset ${asset} is not supported; Obiba settles in USDC.`);
  }
  const targetPrivacy = request.privacyMode ?? request.account.privacyMode;
  const discovered = registry.discoverDestinations(request.account);
  const defaultId = chooseDefaultId(discovered, targetPrivacy);

  if (request.destinationId) {
    const { adapter, destination } = registry.resolveDestination(request.account, request.destinationId);
    if (request.privacyMode && destination.privacyMode !== request.privacyMode) {
      throw new SettlementError(
        'UNSUPPORTED_DESTINATION',
        `Destination ${destination.id} is ${destination.privacyMode} and cannot satisfy a ${request.privacyMode} settlement request.`,
      );
    }
    if (request.account.privacyMode === 'confidential' && destination.privacyMode !== 'confidential') {
      throw new SettlementError(
        'UNSUPPORTED_DESTINATION',
        'Confidential accounts cannot silently settle to a public destination.',
      );
    }
    if (!destination.eligible) {
      throw new SettlementError('UNSUPPORTED_DESTINATION', destination.unavailableReason ?? `Destination ${destination.id} is unavailable.`);
    }
    return {
      asset,
      sourceNetwork: request.sourceNetwork ?? null,
      settlementNetwork: destination.network,
      settlementChain: destination.chain,
      privacyMode: destination.privacyMode,
      adapter,
      destination: { ...destination, isDefault: destination.id === defaultId },
      isDefault: destination.id === defaultId,
      status: 'supported',
    };
  }

  if (request.settlementNetwork) {
    const requested = request.settlementNetwork.trim();
    const candidates = discovered.filter((d) => matchesNetworkToken(d, requested));
    if (candidates.length === 0) {
      throw new SettlementError('UNSUPPORTED_DESTINATION', `Settlement network "${requested}" is not supported.`);
    }
    const privacyMatches = candidates.filter((d) => d.privacyMode === targetPrivacy);
    if (privacyMatches.length === 0) {
      if (targetPrivacy === 'confidential') {
        throw new SettlementError(
          'UNSUPPORTED_DESTINATION',
          `Confidential USDC settlement is not supported on ${requested}. Refusing silent downgrade to public.`,
        );
      }
      throw new SettlementError('UNSUPPORTED_DESTINATION', `Public USDC settlement is not supported on ${requested}.`);
    }
    const eligible = privacyMatches.find((d) => d.eligible);
    if (!eligible) {
      throw new SettlementError(
        'UNSUPPORTED_DESTINATION',
        privacyMatches[0]!.unavailableReason ?? `Settlement network "${requested}" is currently unavailable.`,
      );
    }
    const resolved = registry.resolveDestination(request.account, eligible.id);
    return {
      asset,
      sourceNetwork: request.sourceNetwork ?? null,
      settlementNetwork: resolved.destination.network,
      settlementChain: resolved.destination.chain,
      privacyMode: resolved.destination.privacyMode,
      adapter: resolved.adapter,
      destination: { ...resolved.destination, isDefault: resolved.destination.id === defaultId },
      isDefault: resolved.destination.id === defaultId,
      status: 'supported',
    };
  }

  const def = resolveDefaultDestination(registry, request.account, request.privacyMode);
  return {
    asset,
    sourceNetwork: request.sourceNetwork ?? null,
    settlementNetwork: def.destination.network,
    settlementChain: def.destination.chain,
    privacyMode: def.destination.privacyMode,
    adapter: def.adapter,
    destination: def.destination,
    isDefault: true,
    status: 'supported',
  };
}
