import {
  SavingsError,
  type SavingsBalance,
  type SavingsBalanceRole,
  type SavingsBalanceSource,
  type SavingsHistoryEntry,
  type SavingsLedgerBacking,
  type SavingsLedgerSnapshot,
} from './types';

export interface AggregatedSavingsSource {
  providerId: string;
  accountRef: string | null;
  decimals: number;
  availableUnits: string | null;
  pendingUnits: string | null;
  confirmedUnits: string | null;
  unshieldedUnits: string | null;
  source: SavingsBalanceSource;
  role: SavingsBalanceRole;
  verifiedAt: string | null;
  counted: boolean;
  unavailableReason: string | null;
  needsUnlock: boolean;
}

export interface AggregatedSavingsBalance {
  decimals: number;
  availableUnits: string;
  pendingUnits: string;
  confirmedUnits: string | null;
  unshieldedUnits: string;
  totalUnits: string;
  backingUnits: string | null;
  complete: boolean;
  backingComplete: boolean;
  sources: AggregatedSavingsSource[];
}

export function rescaleUnits(units: string, from: number, to: number): string {
  if (!/^-?\d+$/.test(units)) throw new SavingsError('BALANCE_UNAVAILABLE', 'balance units must be an integer string');
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from > 36 || to > 36) {
    throw new SavingsError('BALANCE_UNAVAILABLE', 'balance decimals are out of range');
  }
  if (from === to) return BigInt(units).toString();
  if (to > from) return (BigInt(units) * 10n ** BigInt(to - from)).toString();
  const divisor = 10n ** BigInt(from - to);
  const value = BigInt(units);
  const quotient = value / divisor;
  return (value < 0n && quotient * divisor !== value ? quotient - 1n : quotient).toString();
}

export function aggregateSavingsBalances(balances: readonly SavingsBalance[]): AggregatedSavingsBalance {
  const seen = new Set<string>();
  for (const balance of balances) {
    if (seen.has(balance.providerId)) {
      throw new SavingsError('DUPLICATE_PROVIDER', `provider ${balance.providerId} reported a balance twice`);
    }
    seen.add(balance.providerId);
  }

  const readable = (b: SavingsBalance) =>
    !b.stale && b.unavailableReason === null && b.availableUnits !== null && b.pendingUnits !== null;
  const product = balances.filter((b) => b.role === 'PRODUCT_BALANCE');
  const backing = balances.filter((b) => b.role === 'LEDGER_BACKING');
  const usable = product.filter(readable);
  const usableBacking = backing.filter(readable);
  const decimals = balances.reduce((max, b) => Math.max(max, b.decimals), 0) || 6;

  let available = 0n;
  let pending = 0n;
  let confirmed = 0n;
  let unshielded = 0n;
  let confirmedKnown = usable.length > 0;

  for (const balance of usable) {
    available += BigInt(rescaleUnits(balance.availableUnits as string, balance.decimals, decimals));
    pending += BigInt(rescaleUnits(balance.pendingUnits as string, balance.decimals, decimals));
    if (balance.unshieldedUnits !== null) {
      unshielded += BigInt(rescaleUnits(balance.unshieldedUnits, balance.decimals, decimals));
    }
    if (balance.confirmedUnits === null) confirmedKnown = false;
    else confirmed += BigInt(rescaleUnits(balance.confirmedUnits, balance.decimals, decimals));
  }

  let backed = 0n;
  for (const balance of usableBacking) {
    backed += BigInt(rescaleUnits(balance.availableUnits as string, balance.decimals, decimals));
    backed += BigInt(rescaleUnits(balance.pendingUnits as string, balance.decimals, decimals));
    if (balance.unshieldedUnits !== null) {
      backed += BigInt(rescaleUnits(balance.unshieldedUnits, balance.decimals, decimals));
    }
  }

  return {
    decimals,
    availableUnits: available.toString(),
    pendingUnits: pending.toString(),
    confirmedUnits: confirmedKnown ? confirmed.toString() : null,
    unshieldedUnits: unshielded.toString(),
    totalUnits: (available + pending + unshielded).toString(),
    backingUnits: backing.length > 0 && usableBacking.length === backing.length ? backed.toString() : null,
    complete: product.length > 0 && usable.length === product.length,
    backingComplete: backing.length > 0 && usableBacking.length === backing.length,
    sources: balances.map((b) => ({
      providerId: b.providerId,
      accountRef: b.accountRef,
      decimals: b.decimals,
      availableUnits: b.availableUnits,
      pendingUnits: b.pendingUnits,
      confirmedUnits: b.confirmedUnits,
      unshieldedUnits: b.unshieldedUnits,
      source: b.source,
      role: b.role,
      verifiedAt: b.verifiedAt,
      counted: b.role === 'PRODUCT_BALANCE' && usable.includes(b),
      unavailableReason:
        b.unavailableReason ?? (b.stale ? 'stale' : b.availableUnits === null ? 'unknown' : null),
      needsUnlock: b.needsUnlock === true,
    })),
  };
}

export function reconcileLedgerBacking(
  ledger: SavingsLedgerSnapshot,
  balance: AggregatedSavingsBalance,
): SavingsLedgerBacking {
  const decimals = Math.max(ledger.decimals, balance.decimals);
  const ledgerUnits =
    BigInt(rescaleUnits(ledger.availableUnits, ledger.decimals, decimals)) +
    BigInt(rescaleUnits(ledger.reservedUnits, ledger.decimals, decimals));
  if (balance.backingUnits === null) {
    return {
      decimals,
      ledgerUnits: ledgerUnits.toString(),
      backingUnits: null,
      driftUnits: null,
      verdict: 'UNKNOWN',
      complete: false,
    };
  }
  const backingUnits = BigInt(rescaleUnits(balance.backingUnits, balance.decimals, decimals));
  const drift = backingUnits - ledgerUnits;
  return {
    decimals,
    ledgerUnits: ledgerUnits.toString(),
    backingUnits: backingUnits.toString(),
    driftUnits: drift.toString(),
    verdict: drift === 0n ? 'IN_SYNC' : drift < 0n ? 'SHORT' : 'OVER',
    complete: true,
  };
}

export function mergeSavingsHistory(entries: readonly SavingsHistoryEntry[][], limit: number): SavingsHistoryEntry[] {
  const seen = new Set<string>();
  const flat: SavingsHistoryEntry[] = [];
  for (const batch of entries) {
    for (const entry of batch) {
      const key = entry.providerId + ':' + entry.id;
      if (seen.has(key)) continue;
      seen.add(key);
      flat.push(entry);
    }
  }
  flat.sort((a, b) => {
    const delta = Date.parse(b.occurredAt) - Date.parse(a.occurredAt);
    return delta !== 0 ? delta : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
  return limit > 0 ? flat.slice(0, limit) : flat;
}
