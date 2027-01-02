export type DepositFailure = 'EXPIRED' | 'REFUNDING' | 'REFUNDED' | 'FAILED';

export interface DepositFacts {
  depositId: string;
  origin: string;
  amount: string | null;
  at: string;
}

export interface CreditFacts {
  units: string;
  decimals: number;
  currency: string;
  reference: string;
  method: string;
  from: string | null;
  at: string;
}

export interface WithdrawalFacts {
  withdrawalId: string;
  units: string;
  decimals: number;
  currency: string;
  destination: string;
  recipient: string;
  received: string | null;
  at: string;
}

export interface MoneyRequestFacts {
  requestId: string;
  name: string;
  handle: string | null;
  units: string;
  decimals: number;
  currency: string;
  note: string | null;
  firstTime: boolean;
  at: string;
}

export interface DeviceFacts {
  device: string | null;
  browser: string | null;
  ip: string | null;
  at: string;
}

export interface EmailPayloads {
  WELCOME: Record<string, never>;
  VERIFY_EMAIL: Record<string, never>;
  PASSWORD_RESET: { device: string | null; browser: string | null; at: string };
  PASSWORD_CHANGED: { at: string };
  NEW_DEVICE: DeviceFacts;
  DEPOSIT_INITIATED: DepositFacts;
  DEPOSIT_PENDING: DepositFacts;
  DEPOSIT_CONFIRMED: CreditFacts;
  DEPOSIT_REVIEW: DepositFacts;
  DEPOSIT_FAILED: DepositFacts & { reason: DepositFailure };
  WITHDRAWAL_REQUESTED: WithdrawalFacts;
  WITHDRAWAL_PROCESSING: WithdrawalFacts;
  WITHDRAWAL_COMPLETED: WithdrawalFacts;
  WITHDRAWAL_REVIEW: WithdrawalFacts;
  WITHDRAWAL_FAILED: WithdrawalFacts & { refunded: boolean };
  MONEY_REQUESTED: MoneyRequestFacts;
  MONEY_REQUEST_PAID: MoneyRequestFacts;
  MONEY_REQUEST_DECLINED: MoneyRequestFacts;
  EMPLOYEE_INVITED: { businessName: string; employeeName: string; token: string; expiresAt: string };
  EMPLOYEE_INVITATION_WITHDRAWN: { businessName: string; reason: 'CANCELLED' | 'REVOKED' };
  EMPLOYEE_LINKED: { businessName: string; handle: string };
  EMPLOYEE_ONBOARDED: { businessName: string; employeeName: string; handle: string };
  EMPLOYEE_ACTION_REQUIRED: { businessName: string; employeeName: string; reason: 'ACCOUNT_MISSING' | 'ACCOUNT_INACTIVE' | 'TAG_MISSING'; audience: 'EMPLOYEE' | 'ADMIN' };
  EMPLOYEE_UNLINKED: { businessName: string };
  BUSINESS_ROLE_CHANGED: { businessName: string; memberName: string | null; role: BusinessRole | null; change: 'ADDED' | 'CHANGED' | 'REMOVED' };
  PAYROLL_APPROVAL_REQUIRED: PayrollFacts & { payees: number };
  PAYROLL_DECIDED: PayrollFacts & { decision: 'APPROVED' | 'REJECTED' };
  PAYROLL_PAID: PayrollFacts;
  PAYROLL_SETTLED: PayrollFacts & { payees: number };
  PAYROLL_FAILED: PayrollFacts & { audience: 'EMPLOYEE' | 'ADMIN' };
  ACCOUNT_SECURITY_CHANGED: { change: 'PAYOUT_SET_UP' | 'KEYS_UPDATED'; at: string };
  COUNTRY_UPDATED: { fromCountry: string; toCountry: string; currency: string; at: string };
  PERSONAL_ACCOUNT_CREATED: { label: string; accountType: 'PUBLIC' | 'CONFIDENTIAL'; networkName: string; at: string };
  PERSONAL_ACCOUNT_STATUS_CHANGED: { label: string; action: 'DEACTIVATED' | 'REACTIVATED' | 'DELETION_REQUESTED' | 'ARCHIVED' | 'DELETION_CANCELLED'; at: string };
  PERSONAL_TRANSFER_COMPLETED: { transferId: string; sourceLabel: string; destinationLabel: string; direction: 'PUBLIC_TO_PUBLIC' | 'PUBLIC_TO_CONFIDENTIAL' | 'CONFIDENTIAL_TO_PUBLIC'; units: string | null; decimals: number; asset: string; at: string };
  PERSONAL_TRANSFER_FAILED: { transferId: string; sourceLabel: string; destinationLabel: string; recoveryRequired: boolean; at: string };
  BUSINESS_CREATED: { businessName: string; privacyMode: 'PUBLIC' | 'CONFIDENTIAL'; at: string };
  BUSINESS_PRIVACY_CHANGED: { businessName: string; fromMode: 'PUBLIC' | 'CONFIDENTIAL'; toMode: 'PUBLIC' | 'CONFIDENTIAL'; status: 'COMPLETED' | 'FAILED' | 'RECOVERY_REQUIRED'; at: string };
  TREASURY_FUNDED: { businessName: string; units: string; decimals: number; currency: string; transferId: string; at: string };
  TREASURY_APPROVAL_REQUIRED: { businessName: string; units: string; decimals: number; currency: string; destination: string; transferId: string; at: string };
  TREASURY_TRANSFER_DECIDED: { businessName: string; units: string; decimals: number; currency: string; destination: string; transferId: string; decision: 'COMPLETED' | 'APPROVED' | 'REJECTED'; at: string };
  OFFRAMP_SIMULATED: { simulationId: string; usdcUnits: string; localCurrency: string; localAmount: string | null; payoutMethod: string; countryName: string; at: string };
  PRIVATE_PAYMENT_WAITING: { token: string; expiresAt: string; reminder: boolean };
  PRIVATE_PAYMENT_READY: { expiresAt: string };
  PRIVATE_PAYMENT_RECEIVED: { at: string };
  SECURITY_ALERT: { severity: 'CRITICAL' | 'HIGH' | 'MEDIUM'; title: string; summary: string; at: string };
  PRIVATE_PAYMENT_CLOSED: { outcome: 'COMPLETED' | 'FAILED' | 'EXPIRED'; at: string };
}

export type BusinessRole = 'admin' | 'payroll_maker' | 'payroll_checker' | 'treasury_operator' | 'viewer';

export interface PayrollFacts {
  businessName: string;
  runId: string;
  period: string;
}

export const CONFIDENTIAL_EMAIL_KINDS = [
  'EMPLOYEE_INVITED', 'EMPLOYEE_INVITATION_WITHDRAWN', 'EMPLOYEE_LINKED', 'EMPLOYEE_ONBOARDED', 'EMPLOYEE_ACTION_REQUIRED',
  'EMPLOYEE_UNLINKED', 'BUSINESS_ROLE_CHANGED', 'PAYROLL_APPROVAL_REQUIRED', 'PAYROLL_DECIDED', 'PAYROLL_PAID',
  'PAYROLL_SETTLED', 'PAYROLL_FAILED', 'ACCOUNT_SECURITY_CHANGED',
  'TREASURY_FUNDED', 'TREASURY_APPROVAL_REQUIRED', 'TREASURY_TRANSFER_DECIDED',
] as const satisfies readonly (keyof EmailPayloads)[];

export type EmailKind = keyof EmailPayloads;

export interface TypedEmailJob<K extends EmailKind = EmailKind> {
  uid?: string;
  email?: string;
  kind: K;
  ref: null;
  dedupe: string;
  data: EmailPayloads[K];
}

export function emailJob<K extends EmailKind>(kind: K, target: { uid?: string; email?: string }, dedupe: string, data: EmailPayloads[K]): TypedEmailJob<K> {
  return { ...target, kind, ref: null, dedupe, data };
}

export async function enqueueEmail(c: { query(sql: string, params: unknown[]): Promise<unknown> }, job: TypedEmailJob): Promise<void> {
  await c.query("insert into infra.outbox(topic, payload) values ('notify.email', $1)", [JSON.stringify(job)]);
}

export function creditDedupeKey(receiptId: string, logIndex: number): string {
  return `credit:${receiptId}:${logIndex}`;
}

const CHAIN_NAMES: Record<string, string> = { TRON: 'Tron', BSC: 'BNB Chain', ETH: 'Ethereum', BASE: 'Base', ARB: 'Arbitrum', SOL: 'Solana', STELLAR: 'Stellar', STARKNET: 'Starknet' };

export function originLabel(key: string): string {
  if (key === 'SOL') return 'SOL on Solana';
  const [token, chain, testnet, ...rest] = key.split('_');
  const name = chain && rest.length === 0 ? CHAIN_NAMES[chain] : undefined;
  if (name && testnet === undefined) return `${token} on ${name}`;
  if (name && testnet === 'SEPOLIA') return `Test ${token} on ${name} Sepolia`;
  return key.replace(/_/g, ' ').slice(0, 64);
}
