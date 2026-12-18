import type { StarknetChainClient, StarknetDeploymentConfig, SupportedAsset } from './types';

export const STARKNET_SEPOLIA_CHAIN_ID = '0x534e5f5345504f4c4941';

export const CIRCLE_SEPOLIA_USDC: SupportedAsset = {
  symbol: 'USDC',
  address: '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343',
  decimals: 6,
  tongoRate: 1000n,
  minDepositUnits: 1000n,
  maxSingleDepositUnits: 1_000_000_000_000n,
  active: true,
};

export const SEPOLIA_STRK: SupportedAsset = {
  symbol: 'STRK',
  address: '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d',
  decimals: 18,
  tongoRate: 10_000_000_000_000_000n,
  minDepositUnits: 10_000_000_000_000_000n,
  maxSingleDepositUnits: 1_000_000_000_000_000_000_000_000n,
  active: true,
};

export const MAX_TONGO_UNITS = 0xffffffffn;

export function normalizeHex(value: string): string {
  const cleaned = value.trim().toLowerCase();
  if (!/^0x[0-9a-f]{1,64}$/.test(cleaned)) {
    throw new Error('Invalid hex address');
  }
  const bn = BigInt(cleaned);
  return '0x' + bn.toString(16);
}

export function hexEquals(a: string, b: string): boolean {
  return normalizeHex(a) === normalizeHex(b);
}

export function unpackU256(felts: string[], offset = 0): bigint {
  const low = BigInt(felts[offset] ?? '0');
  const high = BigInt(felts[offset + 1] ?? '0');
  return low + (high << 128n);
}

export function splitU256(value: bigint): [string, string] {
  if (value < 0n) throw new Error('Negative u256');
  const mask = (1n << 128n) - 1n;
  return ['0x' + (value & mask).toString(16), '0x' + (value >> 128n).toString(16)];
}

export function validateAssetAmount(asset: SupportedAsset, amountUnits: bigint, requireTongoAligned: boolean): {
  tongoUnits: bigint | null;
} {
  if (!asset.active) throw new Error('Unsupported asset');
  if (amountUnits <= 0n) throw new Error('Amount must be positive');
  if (amountUnits < asset.minDepositUnits || amountUnits > asset.maxSingleDepositUnits) {
    throw new Error('Amount outside allowed asset bounds');
  }
  if (!requireTongoAligned) {
    return { tongoUnits: null };
  }
  if (amountUnits % asset.tongoRate !== 0n) {
    throw new Error('Amount not aligned with confidential rate');
  }
  const tongoUnits = amountUnits / asset.tongoRate;
  if (tongoUnits <= 0n || tongoUnits > MAX_TONGO_UNITS) {
    throw new Error('Confidential unit count out of range');
  }
  return { tongoUnits };
}

export async function verifyOnChainAssetAndLedger(
  chain: StarknetChainClient,
  config: StarknetDeploymentConfig,
): Promise<{
  ok: boolean;
  decimals: number;
  rate: bigint;
  ledgerOwner: string;
  ledgerLocked: boolean;
  errors: string[];
}> {
  const errors: string[] = [];
  const chainId = normalizeHex(await chain.getChainId());
  if (!hexEquals(chainId, config.chainId)) {
    errors.push('Chain ID mismatch');
  }

  const [decRes, gwCfg, ledgerOwnerRes, ledgerAssetRes, ledgerVaultRes, ledgerRateRes] =
    await Promise.all([
      chain.callContract(config.asset.address, 'decimals', []),
      chain.callContract(config.gatewayAddress, 'config', []),
      chain.callContract(config.ledgerAddress, 'get_owner', []),
      chain.callContract(config.ledgerAddress, 'ERC20', []),
      chain.callContract(config.ledgerAddress, 'get_vault', []),
      chain.callContract(config.ledgerAddress, 'get_rate', []),
    ]);

  const decimals = Number(BigInt(decRes[0] ?? '0'));
  if (decimals !== config.asset.decimals) {
    errors.push('Token decimals mismatch');
  }

  const gwAsset = normalizeHex(gwCfg[0] ?? '0x0');
  const gwLedger = normalizeHex(gwCfg[1] ?? '0x0');
  const gwVault = normalizeHex(gwCfg[2] ?? '0x0');
  const gwRate = unpackU256(gwCfg, 3);

  const ledgerOwner = normalizeHex(ledgerOwnerRes[0] ?? '0x0');
  const ledgerAsset = normalizeHex(ledgerAssetRes[0] ?? '0x0');
  const ledgerVault = normalizeHex(ledgerVaultRes[0] ?? '0x0');
  const ledgerRate = unpackU256(ledgerRateRes, 0);

  if (!hexEquals(gwAsset, config.asset.address) || !hexEquals(ledgerAsset, config.asset.address)) {
    errors.push('Asset contract mismatch');
  }
  if (!hexEquals(gwLedger, config.ledgerAddress)) {
    errors.push('Gateway ledger mismatch');
  }
  if (!hexEquals(gwVault, config.vaultAddress) || !hexEquals(ledgerVault, config.vaultAddress)) {
    errors.push('Vault contract mismatch');
  }
  if (gwRate !== config.asset.tongoRate || ledgerRate !== config.asset.tongoRate) {
    errors.push('Confidential rate mismatch');
  }
  if (!hexEquals(ledgerOwner, config.gatewayAddress)) {
    errors.push('Ledger owner does not match gateway');
  }

  let ledgerLocked = false;
  try {
    const lockedRes = await chain.callContract(config.ledgerAddress, 'is_gateway_locked', []);
    ledgerLocked = BigInt(lockedRes[0] ?? '0') === 1n;
  } catch {
    ledgerLocked = false;
  }
  if (config.requireLockedLedger && !ledgerLocked) {
    errors.push('Ledger gateway lock not active');
  }

  return {
    ok: errors.length === 0,
    decimals,
    rate: ledgerRate,
    ledgerOwner,
    ledgerLocked,
    errors,
  };
}
