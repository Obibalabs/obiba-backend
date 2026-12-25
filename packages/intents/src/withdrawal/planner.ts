import type { DestinationAsset } from '../index';
import type {
  PayoutRail, RouteDecision, WithdrawalAsset, WithdrawalChainFamily, WithdrawalNetwork, WithdrawalRoute, WithdrawalSource,
} from './types';

const FAMILIES = new Set<string>(['starknet', 'stellar', 'evm', 'solana', 'near', 'sui', 'btc', 'xrp']);
const NETWORK_ALIASES: Record<string, string> = { stellar: 'stellar-mainnet' };

export function payoutNetwork(network: string): string {
  return NETWORK_ALIASES[network] ?? network;
}

export function routedAssets(destinations: readonly DestinationAsset[], verifiable: ReadonlySet<string>): WithdrawalAsset[] {
  return destinations.flatMap((d) => {
    const network = payoutNetwork(d.network);
    if (!FAMILIES.has(d.chain) || !verifiable.has(network)) return [];
    return [{
      key: d.key,
      symbol: d.symbol ?? d.key.split('_')[0]!,
      decimals: d.decimals,
      chain: d.chain as WithdrawalChainFamily,
      network,
      networkName: d.networkName ?? d.network,
      assetId: d.assetId,
      token: d.tokenAddress || null,
      issuer: d.issuer ?? null,
      native: Boolean(d.native),
      confirmations: d.confirmations,
    }];
  });
}

export function withdrawalNetworks(direct: readonly WithdrawalAsset[], routed: readonly WithdrawalAsset[]): WithdrawalNetwork[] {
  const networks = new Map<string, WithdrawalNetwork>();
  for (const asset of [...direct, ...routed]) {
    const known = networks.get(asset.network) ?? { key: asset.network, name: asset.networkName, chain: asset.chain, assets: [] };
    if (known.assets.some((a) => a.key === asset.key || a.symbol === asset.symbol)) continue;
    known.assets.push(asset);
    networks.set(asset.network, known);
  }
  return [...networks.values()];
}

const least = (a: bigint, b: bigint) => (a < b ? a : b);

function reachable(source: WithdrawalSource, rail: PayoutRail, pooled: boolean): bigint {
  const own = least(rail.maxUnits, rail.roomUnits);
  const topUp = rail.topUp;
  if (!topUp || topUp.maxUnits < topUp.minUnits || !(pooled || source.kind === 'PUBLIC' || source.network === topUp.network)) return own;
  return least(least(rail.maxUnits, topUp.dailyUnits), rail.roomUnits + topUp.maxUnits);
}

export function movedUnits(rail: PayoutRail, units: bigint, share: bigint, exact = false): bigint | null {
  const short = units - rail.roomUnits;
  if (short <= 0n) return 0n;
  const topUp = rail.topUp;
  if (!topUp || (exact && share < short)) return null;
  const move = least(short > topUp.minUnits ? short : topUp.minUnits, share);
  return move < topUp.minUnits || move > topUp.maxUnits ? null : move;
}

function candidates(source: WithdrawalSource, asset: WithdrawalAsset, rails: readonly PayoutRail[], pooled = false): WithdrawalRoute[] {
  const out: WithdrawalRoute[] = [];
  if (source.directAssetKey === asset.key && source.directUnits > 0n) {
    out.push({
      execution: source.kind === 'SAVINGS' ? 'SAVINGS_DIRECT' : 'ACCOUNT_TRANSFER',
      rail: null, sameAsset: true, minUnits: 1n, maxUnits: source.directUnits,
    });
  }
  if (source.kind === 'SAVINGS' && !source.custodyAddress) return out;
  const ranked = [...rails].sort((a, b) => Number(a.id === 'intents') - Number(b.id === 'intents'));
  for (const rail of ranked) {
    if (!rail.enabled || !rail.settles(asset)) continue;
    const routed = rail.id === 'intents';
    const floor = routed && asset.routeMinUnits !== undefined && asset.routeMinUnits > rail.minUnits ? asset.routeMinUnits : rail.minUnits;
    const limit = reachable(source, rail, pooled);
    const ceiling = routed && asset.routeMaxUnits !== undefined && asset.routeMaxUnits < limit ? asset.routeMaxUnits : limit;
    if (ceiling < floor) continue;
    out.push({
      execution: source.kind === 'SAVINGS' ? 'SAVINGS_ROUTED' : 'LEDGER_PAYOUT',
      rail: rail.id, sameAsset: !routed, minUnits: floor, maxUnits: ceiling,
    });
  }
  return out;
}

export function routeLimits(source: WithdrawalSource, asset: WithdrawalAsset, rails: readonly PayoutRail[]): { minUnits: bigint; maxUnits: bigint; sameAsset: boolean } | null {
  const routes = candidates(source, asset, rails);
  if (routes.length === 0) return null;
  return {
    minUnits: routes.reduce((low, r) => (r.minUnits < low ? r.minUnits : low), routes[0]!.minUnits),
    maxUnits: routes.reduce((high, r) => (r.maxUnits > high ? r.maxUnits : high), 0n),
    sameAsset: routes.some((r) => r.sameAsset),
  };
}

function settledBy(route: WithdrawalRoute, rails: readonly PayoutRail[], units: bigint, share: bigint, exact: boolean, limits: { minUnits: bigint; maxUnits: bigint }): RouteDecision {
  const rail = rails.find((r) => r.id === route.rail);
  if (!rail) return { ok: true, route };
  const moved = movedUnits(rail, units, share, exact);
  return moved === null ? { ok: false, problem: 'UNAVAILABLE', ...limits } : { ok: true, route: { ...route, movedUnits: moved } };
}

export function chooseRoute(source: WithdrawalSource, asset: WithdrawalAsset, rails: readonly PayoutRail[], units: bigint): RouteDecision {
  const reach = routeLimits(source, asset, rails);
  if (!reach) return { ok: false, problem: 'UNAVAILABLE', minUnits: null, maxUnits: null };
  const limits = { minUnits: reach.minUnits, maxUnits: reach.maxUnits };
  if (source.availableUnits !== null && units > source.availableUnits) {
    return { ok: false, problem: 'INSUFFICIENT_FUNDS', ...limits };
  }
  const route = candidates(source, asset, rails).find((r) => units >= r.minUnits && units <= r.maxUnits);
  if (route) return settledBy(route, rails, units, units, source.kind === 'PUBLIC', limits);
  return { ok: false, problem: units < limits.minUnits ? 'BELOW_MINIMUM' : 'ABOVE_MAXIMUM', ...limits };
}

export interface CombinedPart {
  source: WithdrawalSource;
  units: bigint;
}

export function combinedLimits(source: WithdrawalSource, asset: WithdrawalAsset, rails: readonly PayoutRail[]): { minUnits: bigint; maxUnits: bigint } | null {
  if (source.kind !== 'SAVINGS' || !source.custodyAddress) return null;
  const routes = candidates(source, asset, rails, true).filter((r) => r.execution === 'SAVINGS_ROUTED');
  if (routes.length === 0) return null;
  return {
    minUnits: routes.reduce((low, r) => (r.minUnits < low ? r.minUnits : low), routes[0]!.minUnits),
    maxUnits: routes.reduce((high, r) => (r.maxUnits > high ? r.maxUnits : high), 0n),
  };
}

export function chooseCombinedRoute(parts: readonly CombinedPart[], asset: WithdrawalAsset, rails: readonly PayoutRail[], units: bigint): RouteDecision {
  const refuse = (problem: 'UNAVAILABLE' | 'INSUFFICIENT_FUNDS', limits?: { minUnits: bigint; maxUnits: bigint }): RouteDecision =>
    ({ ok: false, problem, minUnits: limits?.minUnits ?? null, maxUnits: limits?.maxUnits ?? null });
  const providers = new Set(parts.map((p) => p.source.providerId));
  if (parts.length < 2 || providers.size !== parts.length || parts.some((p) => p.units <= 0n) || parts.reduce((sum, p) => sum + p.units, 0n) !== units) return refuse('UNAVAILABLE');
  const reach = parts.map((p) => combinedLimits(p.source, asset, rails));
  const limits = reach[0];
  if (!limits || reach.some((r) => r === null)) return refuse('UNAVAILABLE');
  if (parts.some((p) => p.source.availableUnits !== null && p.units > p.source.availableUnits)) return refuse('INSUFFICIENT_FUNDS', limits);
  const route = candidates(parts[0]!.source, asset, rails, true).find((r) => r.execution === 'SAVINGS_ROUTED' && units >= r.minUnits && units <= r.maxUnits);
  if (route) {
    const from = rails.find((r) => r.id === route.rail)?.topUp?.network;
    const share = parts.reduce((sum, p) => (p.source.network === from ? sum + p.units : sum), 0n);
    return settledBy({ ...route, execution: 'COMBINED' }, rails, units, share, false, limits);
  }
  return { ok: false, problem: units < limits.minUnits ? 'BELOW_MINIMUM' : 'ABOVE_MAXIMUM', ...limits };
}

export function slippageForMinimum(expected: bigint, minimum: bigint, ceilingBps = 300): number | null {
  if (expected <= 0n || minimum <= 0n || expected < minimum) return null;
  const bps = Number(((expected - minimum) * 10_000n) / expected);
  return Math.min(bps, ceilingBps);
}
