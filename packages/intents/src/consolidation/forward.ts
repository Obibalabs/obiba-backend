import { SettlementError } from '../settlement';
import { FAST_FINALITY, type Fetch } from './index';
import { RETURN_NETWORKS, type BurnLeg } from './return';

export interface ForwardDestination {
  network: string;
  domain: number;
  usdc: string;
}

export const FORWARD_DESTINATIONS: Record<'testnet' | 'mainnet', ForwardDestination[]> = {
  testnet: [
    { network: 'base-sepolia', domain: 6, usdc: '0x036cbd53842c5426634e7929541ec2318f3dcf7e' },
    { network: 'ethereum-sepolia', domain: 0, usdc: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238' },
    { network: 'arbitrum-sepolia', domain: 3, usdc: '0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d' },
  ],
  mainnet: [
    { network: 'base', domain: 6, usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
    { network: 'ethereum', domain: 0, usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' },
    { network: 'arbitrum', domain: 3, usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' },
  ],
};

const DELIVERY = Buffer.concat([Buffer.from('cctp-forward', 'utf8'), Buffer.alloc(20)]).toString('hex');

export function deliveryHook(id: string): string {
  const tag = id.replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(tag)) throw new SettlementError('QUOTE_UNAVAILABLE', 'Invalid transfer.');
  return '0x' + DELIVERY + tag;
}

export function forwardLeg(environment: 'testnet' | 'mainnet', usdc: string, destination: ForwardDestination, transfer: { id: string; burned: bigint; maxFee: bigint; sender: string; recipient: string }): BurnLeg {
  if (!/^0x[0-9a-f]{40}$/i.test(transfer.recipient) || BigInt(transfer.recipient) === 0n) throw new SettlementError('QUOTE_UNAVAILABLE', 'Invalid transfer recipient.');
  const { sourceDomain, tokenMessenger, attestationUrl } = RETURN_NETWORKS[environment];
  return {
    sourceDomain, tokenMessenger, attestationUrl, usdc, destinationDomain: destination.domain, mintRecipient: transfer.recipient, destinationCaller: '0x0',
    hook: deliveryHook(transfer.id), burned: transfer.burned, maxFee: transfer.maxFee, sender: transfer.sender,
  };
}

export interface ForwardFee {
  bps: number;
  units: bigint;
}

export async function forwardFee(environment: 'testnet' | 'mainnet', destination: ForwardDestination, fetchImpl: Fetch = fetch): Promise<ForwardFee | null> {
  const { sourceDomain, attestationUrl } = RETURN_NETWORKS[environment];
  const res = await fetchImpl(`${attestationUrl}/v2/burn/USDC/fees/${sourceDomain}/${destination.domain}?forward=true`, {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error',
  });
  if (!res.ok) return null;
  const body: unknown = await res.json();
  if (!Array.isArray(body)) return null;
  const tier = body.find((t: { finalityThreshold?: unknown }) => t?.finalityThreshold === FAST_FINALITY) as { minimumFee?: unknown; forwardFee?: { high?: unknown } } | undefined;
  const bps = tier?.minimumFee;
  const high = tier?.forwardFee?.high;
  if (typeof bps !== 'number' || bps < 0 || bps > 1000 || typeof high !== 'number' || !Number.isSafeInteger(high) || high <= 0) return null;
  return { bps: Math.ceil(bps), units: (BigInt(high) * 11n + 9n) / 10n };
}

export function forwardFeeUnits(fee: ForwardFee, units: bigint): bigint {
  const rate = 10_000n - BigInt(fee.bps);
  return ((units + fee.units) * 10_000n + rate - 1n) / rate - units;
}
