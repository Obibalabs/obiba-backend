import { OneClickError, type OneClickClient } from '../index';
import type { WithdrawalAsset } from './types';

const STEPS = [1n, 2n, 5n];
const PROBE_RECIPIENTS: Partial<Record<WithdrawalAsset['chain'], string>> = {
  evm: '0xfc4d75e0b09aa2fed66fd5d5a310eb9a354df752',
  solana: '7v91N7iZ9mNicL8WfG6cgSCKyRXydQjLh6UYBWwm6y1Q',
  near: '5c'.repeat(32),
  sui: '0x' + 'a7'.repeat(32),
  xrp: 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe',
  btc: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
};

export type LiveLimits = { state: 'open'; minUnits: bigint; maxUnits: bigint } | { state: 'closed' } | { state: 'unknown' };

export function probeLadder(min: bigint, max: bigint): bigint[] {
  if (min <= 0n || max < min) return [];
  const steps = new Set([min, max]);
  for (let base = min; base < max; base *= 10n) for (const step of STEPS) if (base * step < max) steps.add(base * step);
  return [...steps].sort((a, b) => (a < b ? -1 : 1));
}

export async function liveRouteLimits(
  client: Pick<OneClickClient, 'quote'>,
  asset: Pick<WithdrawalAsset, 'assetId' | 'chain'>,
  options: { originAsset: string; refundTo: string; recipient?: string; minUnits: bigint; maxUnits: bigint; inputScale: bigint },
): Promise<LiveLimits> {
  const ladder = probeLadder(options.minUnits, options.maxUnits);
  if (ladder.length === 0 || !asset.assetId) return { state: 'closed' };
  const recipient = options.recipient ?? PROBE_RECIPIENTS[asset.chain] ?? options.refundTo;
  const deadline = new Date(Date.now() + 1_800_000).toISOString();
  const answers = await Promise.all(ladder.map(async (units) => {
    try {
      await client.quote({
        dry: true, swapType: 'EXACT_INPUT', slippageTolerance: 100, originAsset: options.originAsset, depositType: 'ORIGIN_CHAIN',
        destinationAsset: asset.assetId!, amount: (units * options.inputScale).toString(), refundTo: options.refundTo, refundType: 'ORIGIN_CHAIN',
        recipient, recipientType: 'DESTINATION_CHAIN', deadline, depositMode: 'MEMO',
      });
      return 'open';
    } catch (err) {
      const code = err instanceof OneClickError ? err.code : null;
      return code === 'ROUTE_UNSUPPORTED' || code === 'AMOUNT_BELOW_MINIMUM' ? 'closed' : 'unknown';
    }
  }));
  const open = ladder.filter((_, i) => answers[i] === 'open');
  if (open.length === 0) return { state: answers.includes('unknown') ? 'unknown' : 'closed' };
  return { state: 'open', minUnits: open[0]!, maxUnits: open[open.length - 1]! };
}
