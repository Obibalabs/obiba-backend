import { MoneyError } from './money';

export const FREE_KINDS = ['DEPOSIT', 'INTERNAL_TRANSFER', 'CONFIDENTIAL_TRANSFER', 'INTERNAL_PAYROLL', 'TREASURY_FUNDING', 'EARN_ON', 'EARN_OFF'] as const;
export const CHARGED_KINDS = ['WITHDRAWAL', 'BUSINESS_COLLECTION'] as const;
export type ChargedKind = (typeof CHARGED_KINDS)[number];
export type TransactionKind = ChargedKind | (typeof FREE_KINDS)[number];

export const MAX_FEE_BPS: Record<ChargedKind, number> = { WITHDRAWAL: 300, BUSINESS_COLLECTION: 100 };

export const isChargedKind = (kind: string): kind is ChargedKind => (CHARGED_KINDS as readonly string[]).includes(kind);

export const PROVIDER_FEE_RECIPIENT = '5880ad2b362620fadf759cbceb1cd5737ce8c6ed7fb8e9942881e6731f9247dd';

export interface FeeDecision {
  kind: TransactionKind;
  bps: number;
  recipient: string | null;
}

export interface AppFee {
  recipient: string;
  fee: number;
}

export function decideFee(kind: TransactionKind, bps: number, recipient: string | null | undefined): FeeDecision {
  if (!isChargedKind(kind) || bps === 0) return { kind, bps: 0, recipient: null };
  if (!Number.isInteger(bps) || bps < 0 || bps > MAX_FEE_BPS[kind]) throw new MoneyError('invalid fee policy');
  if (kind === 'WITHDRAWAL' && !recipient) throw new MoneyError('no fee recipient');
  return { kind, bps, recipient: recipient ?? null };
}

export function appFeesOf(decision: FeeDecision): { appFees?: AppFee[] } {
  return decision.bps > 0 && decision.recipient ? { appFees: [{ recipient: decision.recipient, fee: decision.bps }] } : {};
}

export function chargedBps(request: unknown): number {
  const fees = (request as { appFees?: unknown } | null | undefined)?.appFees;
  if (!Array.isArray(fees)) return 0;
  return fees.reduce<number>((sum, f) => {
    const { fee, recipient } = (f ?? {}) as { fee?: unknown; recipient?: unknown };
    if (recipient === PROVIDER_FEE_RECIPIENT) return sum;
    return sum + (typeof fee === 'number' && Number.isInteger(fee) && fee > 0 ? fee : 0);
  }, 0);
}

export function obibaFeeUnits(amountIn: bigint, bps: number): bigint {
  if (amountIn < 0n || !Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new MoneyError('invalid fee');
  return (amountIn * BigInt(bps) + 9_999n) / 10_000n;
}

export const NEAR_DESTINATION = 'USDC_NEAR';
