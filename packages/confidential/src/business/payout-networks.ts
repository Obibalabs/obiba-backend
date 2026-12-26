import { StrKey } from '@stellar/stellar-sdk';

export type PayoutEnvironment = 'testnet' | 'mainnet';
export type ExternalPayrollRoute = 'stellar_withdrawal' | 'starknet_withdrawal' | 'intents_withdrawal';
export type PayoutChain = 'stellar' | 'starknet' | 'evm' | 'solana' | 'near';

export interface ExternalNetworkSpec {
  network: string;
  networkName: string;
  chain: PayoutChain;
  environment: PayoutEnvironment;
  route: ExternalPayrollRoute;
  minUnits7: bigint;
  maxFeeBps: number;
  minFeeBufferUnits6: bigint;
}

const STARKNET_PRIME = 0x800000000000011000000000000000000000000000000000000000000000001n;

const NETWORKS: ExternalNetworkSpec[] = [
  { network: 'stellar-testnet', networkName: 'Stellar Testnet', chain: 'stellar', environment: 'testnet', route: 'stellar_withdrawal', minUnits7: 100_000n, maxFeeBps: 0, minFeeBufferUnits6: 0n },
  { network: 'starknet-sepolia', networkName: 'Starknet Sepolia', chain: 'starknet', environment: 'testnet', route: 'starknet_withdrawal', minUnits7: 100_000n, maxFeeBps: 0, minFeeBufferUnits6: 0n },
  { network: 'base-sepolia', networkName: 'Base Sepolia', chain: 'evm', environment: 'testnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
  { network: 'ethereum-sepolia', networkName: 'Ethereum Sepolia', chain: 'evm', environment: 'testnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
  { network: 'arbitrum-sepolia', networkName: 'Arbitrum Sepolia', chain: 'evm', environment: 'testnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
  { network: 'bsc-testnet', networkName: 'BNB Chain Testnet', chain: 'evm', environment: 'testnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
  { network: 'aurora-testnet', networkName: 'Aurora Testnet', chain: 'evm', environment: 'testnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
  { network: 'solana-devnet', networkName: 'Solana Devnet', chain: 'solana', environment: 'testnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
  { network: 'near-testnet', networkName: 'NEAR Testnet', chain: 'near', environment: 'testnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
  { network: 'stellar-mainnet', networkName: 'Stellar', chain: 'stellar', environment: 'mainnet', route: 'stellar_withdrawal', minUnits7: 100_000n, maxFeeBps: 0, minFeeBufferUnits6: 0n },
  { network: 'starknet', networkName: 'Starknet', chain: 'starknet', environment: 'mainnet', route: 'starknet_withdrawal', minUnits7: 100_000n, maxFeeBps: 0, minFeeBufferUnits6: 0n },
  { network: 'base', networkName: 'Base', chain: 'evm', environment: 'mainnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
  { network: 'ethereum', networkName: 'Ethereum', chain: 'evm', environment: 'mainnet', route: 'intents_withdrawal', minUnits7: 20_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 500_000n },
  { network: 'arbitrum', networkName: 'Arbitrum', chain: 'evm', environment: 'mainnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
  { network: 'bsc', networkName: 'BNB Chain', chain: 'evm', environment: 'mainnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
  { network: 'solana', networkName: 'Solana', chain: 'solana', environment: 'mainnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
  { network: 'near', networkName: 'NEAR', chain: 'near', environment: 'mainnet', route: 'intents_withdrawal', minUnits7: 10_000_000n, maxFeeBps: 300, minFeeBufferUnits6: 250_000n },
];

const BY_NET = new Map(NETWORKS.map((n) => [n.network, n]));

export function activePayoutEnvironment(): PayoutEnvironment {
  return process.env.NEAR_NETWORK === 'mainnet' || process.env.PRIVATE_BALANCE_NETWORK === 'mainnet' ? 'mainnet' : 'testnet';
}

export function normalizeStarknetFelt(raw: string): string | null {
  const v = raw.trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(v)) return null;
  const n = BigInt(v);
  if (n <= 0n || n >= STARKNET_PRIME) return null;
  return `0x${n.toString(16).padStart(64, '0')}`;
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map([...BASE58].map((ch, idx) => [ch, idx]));

function base58Decode(value: string): Uint8Array | null {
  if (!value) return null;
  let zeros = 0;
  while (zeros < value.length && value[zeros] === '1') zeros++;
  const out: number[] = [];
  for (let i = zeros; i < value.length; i++) {
    const digit = BASE58_MAP.get(value[i]!);
    if (digit === undefined) return null;
    let carry = digit;
    for (let j = 0; j < out.length; j++) {
      carry += out[j]! * 58;
      out[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      out.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const bytes = new Uint8Array(zeros + out.length);
  for (let i = 0; i < out.length; i++) bytes[zeros + i] = out[out.length - 1 - i]!;
  return bytes;
}

export function listExternalNetworks(env: PayoutEnvironment = activePayoutEnvironment()): ExternalNetworkSpec[] {
  return NETWORKS.filter((n) => n.environment === env);
}

export function externalNetworkSpec(network: string | null | undefined, env: PayoutEnvironment = activePayoutEnvironment()): ExternalNetworkSpec | null {
  if (!network) return null;
  const spec = BY_NET.get(network.trim().toLowerCase()) ?? null;
  if (!spec || spec.environment !== env) return null;
  return spec;
}

export function validateExternalPayout(
  network: string | null | undefined,
  rawAddress: string | null | undefined,
  env: PayoutEnvironment = activePayoutEnvironment(),
): { ok: true; spec: ExternalNetworkSpec; address: string } | { ok: false; error: string } {
  const key = network?.trim().toLowerCase() ?? '';
  const anySpec = BY_NET.get(key) ?? null;
  if (!anySpec) return { ok: false, error: 'Unsupported network' };
  if (anySpec.environment !== env) return { ok: false, error: `${anySpec.networkName} is not available in this environment` };
  const addr = rawAddress?.trim() ?? '';
  if (!addr) return { ok: false, error: `Enter a valid ${anySpec.networkName} wallet address` };

  if (anySpec.chain === 'stellar') {
    if (!StrKey.isValidEd25519PublicKey(addr)) return { ok: false, error: 'Enter a valid Stellar wallet address' };
    return { ok: true, spec: anySpec, address: addr };
  }
  if (anySpec.chain === 'starknet') {
    if (/^0x[0-9a-fA-F]{40}$/.test(addr)) return { ok: false, error: 'This looks like an EVM address. Enter a full Starknet address or select an EVM network' };
    const norm = normalizeStarknetFelt(addr);
    if (!norm) return { ok: false, error: 'Enter a valid Starknet wallet address' };
    return { ok: true, spec: anySpec, address: norm };
  }
  if (anySpec.chain === 'evm') {
    if (/^0x[0-9a-fA-F]{41,64}$/.test(addr)) return { ok: false, error: 'This looks like a Starknet address. Select Starknet or enter a 42-character EVM address' };
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr) || /^0x0{40}$/i.test(addr)) return { ok: false, error: `Enter a valid ${anySpec.networkName} wallet address` };
    return { ok: true, spec: anySpec, address: addr };
  }
  if (anySpec.chain === 'solana') {
    const decoded = base58Decode(addr);
    if (!decoded || decoded.length !== 32 || decoded.every((b) => b === 0)) {
      return { ok: false, error: `Enter a valid ${anySpec.networkName} wallet address` };
    }
    return { ok: true, spec: anySpec, address: addr };
  }
  const near = addr.toLowerCase();
  const isImplicit = /^[0-9a-f]{64}$/.test(near) && !/^0{64}$/.test(near);
  const suffix = anySpec.environment === 'mainnet' ? '.near' : '.testnet';
  const isNamed = near.endsWith(suffix) && /^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(near);
  if (!isImplicit && !isNamed) {
    return { ok: false, error: `Enter a valid ${anySpec.networkName} account` };
  }
  return { ok: true, spec: anySpec, address: near };
}

export function maxFeeUnits6For(salaryUnits6: bigint, network: string | null | undefined, env: PayoutEnvironment = activePayoutEnvironment()): bigint {
  const spec = externalNetworkSpec(network, env);
  if (!spec || spec.route !== 'intents_withdrawal' || salaryUnits6 <= 0n) return 0n;
  const pct = (salaryUnits6 * BigInt(spec.maxFeeBps) + 9_999n) / 10_000n;
  return pct > spec.minFeeBufferUnits6 ? pct : spec.minFeeBufferUnits6;
}

const MOVE_FEE_CEILING_BPS = 30n;

export function moveFeeCeilingUnits6(units6: bigint, network: string | null | undefined, env: PayoutEnvironment = activePayoutEnvironment()): bigint {
  const spec = externalNetworkSpec(network, env);
  return spec?.route === 'stellar_withdrawal' && units6 > 0n ? (units6 * MOVE_FEE_CEILING_BPS + 9_999n) / 10_000n : 0n;
}

export function privateFeeCeilingUnits6(units6: bigint): bigint {
  return units6 > 0n ? (units6 * MOVE_FEE_CEILING_BPS + 9_999n) / 10_000n : 0n;
}

export function feeCeilingTotal(items: Array<{ units: string | null; recipient_kind: string | null; network: string | null }>): string {
  return items.reduce((sum, i) => {
    if (i.recipient_kind !== 'external_wallet' || !i.units) return sum;
    const units6 = BigInt(i.units) / 10n;
    return sum + (maxFeeUnits6For(units6, i.network) + moveFeeCeilingUnits6(units6, i.network)) * 10n;
  }, 0n).toString();
}

export function payoutFeeRules(env: PayoutEnvironment = activePayoutEnvironment()): Array<{ network: string; feeBps: number; minFeeUnits: string; required: boolean }> {
  return listExternalNetworks(env).map((n) => n.route === 'intents_withdrawal'
    ? { network: n.network, feeBps: n.maxFeeBps, minFeeUnits: (n.minFeeBufferUnits6 * 10n).toString(), required: true }
    : { network: n.network, feeBps: n.route === 'stellar_withdrawal' ? Number(MOVE_FEE_CEILING_BPS) : 0, minFeeUnits: '0', required: false });
}
