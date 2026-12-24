import type { DestinationAsset } from '../index';
import type {
  PayoutRail, RouteDecision, WithdrawalAsset, WithdrawalChainFamily, WithdrawalNetwork, WithdrawalRoute, WithdrawalSource,
} from './types';

const FAMILIES = new Set<string>(['starknet', 'stellar', 'evm', 'solana', 'near']);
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

function candidates(source: WithdrawalSource, asset: WithdrawalAsset, rails: readonly PayoutRail[]): WithdrawalRoute[] {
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
    const ceiling = rail.maxUnits < rail.roomUnits ? rail.maxUnits : rail.roomUnits;
    if (ceiling < rail.minUnits) continue;
    out.push({
      execution: source.kind === 'SAVINGS' ? 'SAVINGS_ROUTED' : 'LEDGER_PAYOUT',
      rail: rail.id, sameAsset: rail.id !== 'intents', minUnits: rail.minUnits, maxUnits: ceiling,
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

export function chooseRoute(source: WithdrawalSource, asset: WithdrawalAsset, rails: readonly PayoutRail[], units: bigint): RouteDecision {
  const reach = routeLimits(source, asset, rails);
  if (!reach) return { ok: false, problem: 'UNAVAILABLE', minUnits: null, maxUnits: null };
  const limits = { minUnits: reach.minUnits, maxUnits: reach.maxUnits };
  if (source.availableUnits !== null && units > source.availableUnits) {
    return { ok: false, problem: 'INSUFFICIENT_FUNDS', ...limits };
  }
  const route = candidates(source, asset, rails).find((r) => units >= r.minUnits && units <= r.maxUnits);
  if (route) return { ok: true, route };
  return { ok: false, problem: units < limits.minUnits ? 'BELOW_MINIMUM' : 'ABOVE_MAXIMUM', ...limits };
}

export function slippageForMinimum(expected: bigint, minimum: bigint, ceilingBps = 300): number | null {
  if (expected <= 0n || minimum <= 0n || expected < minimum) return null;
  const bps = Number(((expected - minimum) * 10_000n) / expected);
  return Math.min(bps, ceilingBps);
}
