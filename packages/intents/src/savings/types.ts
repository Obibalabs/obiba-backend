import type { AdapterMaturity, PrivacyKind } from '../settlement/types';

export type SavingsVerb = 'ADD' | 'SEND' | 'WITHDRAW';

export type SavingsAccountStatus =
  | 'ABSENT'
  | 'PROVISIONING'
  | 'NEEDS_DEVICE_SETUP'
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'FAILED';

export type SavingsBalanceSource = 'LEDGER' | 'DEVICE' | 'CUSTODY';

export type SavingsCustodyModel = 'DEVICE_KEYS' | 'DEVICE_KEYS_SERVER_RELAY' | 'SERVER_CUSTODY';

export type SavingsBalanceRole = 'PRODUCT_BALANCE' | 'LEDGER_BACKING';

export type SavingsAccountScope = 'PERSONAL' | 'BUSINESS';

export type SavingsOperationState =
  | 'PREPARED'
  | 'AWAITING_AUTHORIZATION'
  | 'AUTHORIZED'
  | 'SUBMITTED'
  | 'SUBMISSION_UNKNOWN'
  | 'CONFIRMED'
  | 'FAILED'
  | 'EXPIRED'
  | 'SUPERSEDED';

export const SAVINGS_OPERATION_EDGES: Record<SavingsOperationState, readonly SavingsOperationState[]> = {
  PREPARED: ['AWAITING_AUTHORIZATION', 'AUTHORIZED', 'SUBMITTED', 'FAILED', 'EXPIRED', 'SUPERSEDED'],
  AWAITING_AUTHORIZATION: ['AUTHORIZED', 'FAILED', 'EXPIRED', 'SUPERSEDED'],
  AUTHORIZED: ['SUBMITTED', 'SUBMISSION_UNKNOWN', 'FAILED', 'EXPIRED', 'SUPERSEDED'],
  SUBMITTED: ['CONFIRMED', 'SUBMISSION_UNKNOWN', 'FAILED'],
  SUBMISSION_UNKNOWN: ['CONFIRMED', 'SUBMITTED', 'FAILED', 'SUPERSEDED'],
  CONFIRMED: [],
  FAILED: [],
  EXPIRED: [],
  SUPERSEDED: [],
};

export function canTransitionSavingsOperation(from: SavingsOperationState, to: SavingsOperationState): boolean {
  return SAVINGS_OPERATION_EDGES[from]?.includes(to) ?? false;
}

export interface SavingsProviderCapabilities {
  supportsDeposits: boolean;
  supportsPrivateTransfers: boolean;
  supportsWithdrawals: boolean;
  supportsViewingKeyCustody: boolean;
  supportsViewingKeyRecovery: boolean;
  requiresDeviceAuthorization: boolean;
  serverObservableBalance: boolean;
  serverObservableHistory: boolean;
  supportsReconciliation: boolean;
}

export interface SavingsAssetDescriptor {
  symbol: string;
  decimals: number;
  contract: string | null;
  issuer: string | null;
}

export interface SavingsAccountDescriptor {
  providerId: string;
  accountRef: string | null;
  accountAddress: string | null;
  status: SavingsAccountStatus;
  scope: SavingsAccountScope;
  chain: string;
  network: string;
  privacyMode: PrivacyKind;
  asset: SavingsAssetDescriptor;
  balanceSource: SavingsBalanceSource;
  balanceRole: SavingsBalanceRole;
  custody: SavingsCustodyModel;
  maturity: AdapterMaturity;
  deviceFlow: string;
  addableUnits: string | null;
  supportedVerbs: readonly SavingsVerb[];
  unavailableReason: string | null;
}

export interface SavingsBalance {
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
  stale: boolean;
  unavailableReason: string | null;
  needsUnlock?: boolean;
}

export interface SavingsHistoryEntry {
  id: string;
  providerId: string;
  verb: SavingsVerb | 'RECEIVE' | 'PAYOUT' | 'EARN_ON' | 'EARN_OFF';
  amountUnits: string;
  decimals: number;
  state: SavingsOperationState;
  txRef: string | null;
  explorerUrl: string | null;
  occurredAt: string;
  person: string | null;
  requested: boolean;
}

export interface SavingsStatementRow {
  id: string;
  verb: SavingsVerb | 'RECEIVE' | 'PAYOUT' | 'EARN_ON' | 'EARN_OFF' | 'SALARY';
  units: string;
  label: string | null;
  at: string;
}

export interface SavingsStatement {
  decimals: number;
  complete: boolean;
  openingUnits: string;
  closingUnits: string;
  rows: SavingsStatementRow[];
}

export interface SavingsStatements {
  statements: SavingsStatement[];
  needsDevice: boolean;
}

export interface SavingsRecipientResolution {
  providerId: string;
  accountRef: string | null;
  handle: string | null;
  displayName: string | null;
  ready: boolean;
  unavailableReason: string | null;
}

export interface SavingsContext {
  uid: string;
  scope: SavingsAccountScope;
  businessId: string | null;
  businessActions: readonly string[];
  email: string | null;
  emailVerified: boolean;
  authTime: number;
}

export interface SavingsPayoutRecipient {
  reference: string;
  uid: string | null;
  handle: string | null;
}

export interface SavingsPayoutRoute {
  providerId: string;
  reference: string;
  recipientRef: string | null;
  rail: string;
  ready: boolean;
  requiresRecipientSetup: boolean;
  unavailableReason: string | null;
}

export interface SavingsPayoutDecision {
  reference: string;
  chosen: SavingsPayoutRoute | null;
  routes: SavingsPayoutRoute[];
}

export type SavingsLedgerBackingVerdict = 'IN_SYNC' | 'SHORT' | 'OVER' | 'UNKNOWN';

export interface SavingsLedgerSnapshot {
  decimals: number;
  availableUnits: string;
  reservedUnits: string;
}

export interface SavingsLedgerBacking {
  decimals: number;
  ledgerUnits: string;
  backingUnits: string | null;
  driftUnits: string | null;
  verdict: SavingsLedgerBackingVerdict;
  complete: boolean;
}

export interface SavingsOperationRequest {
  verb: SavingsVerb;
  amountUnits: string;
  decimals: number;
  requestKey: string;
  recipientAccountRef: string | null;
  destinationAddress: string | null;
  moneyRequestId?: string | null;
}

export interface SavingsOperationHandle {
  providerId: string;
  operationId: string;
  state: SavingsOperationState;
  verb: SavingsVerb;
  amountUnits: string;
  decimals: number;
  requiresDeviceAuthorization: boolean;
  deviceFlow: string;
  txRef: string | null;
  explorerUrl: string | null;
}

export interface SavingsViewingKeyCustody {
  providerId: string;
  custodianPublicKey: string | null;
  compatible: boolean;
  unavailableReason: string | null;
}

export interface SavingsViewingKeyEnvelope {
  accountRef: string;
  payload: Record<string, string>;
}

export interface SavingsAuthorizationChallenge {
  providerId: string;
  requestId: string;
  digest: string;
  stage: string;
  expiresAt: string;
  payload: Record<string, unknown>;
}

export interface SavingsAuthorizationInput {
  digest: string;
  signature: readonly string[];
  payloadJson?: string;
}

export interface SavingsBackgroundSync {
  providerId: string;
  supported: boolean;
  enabled: boolean;
  decidedAt: string | null;
  keyStored: boolean;
  unavailableReason: string | null;
}

export type SavingsReconciliation =
  | { reconciled: true; operationId: string; state: SavingsOperationState; txRef: string | null; reason?: string | null }
  | { reconciled: false; operationId: string; retryable: boolean; reason: string };

export interface ConfidentialSavingsProvider {
  readonly id: string;
  readonly chain: string;
  readonly maturity: AdapterMaturity;
  readonly capabilities: SavingsProviderCapabilities;
  describeAccount(ctx: SavingsContext): Promise<SavingsAccountDescriptor>;
  provisionAccount?(ctx: SavingsContext): Promise<SavingsAccountDescriptor>;
  readBalance(ctx: SavingsContext, account: SavingsAccountDescriptor): Promise<SavingsBalance>;
  readHistory(ctx: SavingsContext, account: SavingsAccountDescriptor, limit: number): Promise<SavingsHistoryEntry[]>;
  readStatement?(ctx: SavingsContext, account: SavingsAccountDescriptor, from: Date, to: Date, limit: number): Promise<SavingsStatement>;
  resolveRecipient?(ctx: SavingsContext, query: string): Promise<SavingsRecipientResolution>;
  resolvePayoutRoute?(ctx: SavingsContext, recipient: SavingsPayoutRecipient): Promise<SavingsPayoutRoute>;
  prepareOperation(
    ctx: SavingsContext,
    account: SavingsAccountDescriptor,
    request: SavingsOperationRequest,
  ): Promise<SavingsOperationHandle>;
  pendingAuthorization?(ctx: SavingsContext): Promise<SavingsAuthorizationChallenge | null>;
  authorizeOperation?(ctx: SavingsContext, input: SavingsAuthorizationInput): Promise<boolean>;
  declineAuthorization?(ctx: SavingsContext): Promise<boolean>;
  executeOperation?(ctx: SavingsContext, operationId: string): Promise<boolean>;
  describeViewingKeyCustody?(ctx: SavingsContext): Promise<SavingsViewingKeyCustody>;
  submitViewingKey?(ctx: SavingsContext, envelope: SavingsViewingKeyEnvelope): Promise<boolean>;
  endSession?(ctx: SavingsContext): Promise<boolean>;
  addReady?(ctx: SavingsContext): Promise<boolean>;
  cancelAdd?(ctx: SavingsContext): Promise<boolean>;
  readBackgroundSync?(ctx: SavingsContext): Promise<SavingsBackgroundSync>;
  setBackgroundSync?(ctx: SavingsContext, enabled: boolean): Promise<boolean>;
  reconcile?(ctx: SavingsContext, operationId: string): Promise<SavingsReconciliation>;
}

export class SavingsError extends Error {
  constructor(
    readonly code:
      | 'PROVIDER_NOT_REGISTERED'
      | 'PROVIDER_NOT_CONFIGURED'
      | 'NO_PROVIDER_FOR_VERB'
      | 'NO_PROVIDER_FOR_PAYOUT'
      | 'SCOPE_UNSUPPORTED'
      | 'AMBIGUOUS_PROVIDER'
      | 'ACCOUNT_NOT_READY'
      | 'UNSUPPORTED_VERB'
      | 'SCOPE_MISMATCH'
      | 'DUPLICATE_PROVIDER'
      | 'ILLEGAL_TRANSITION'
      | 'BALANCE_UNAVAILABLE'
      | 'NEEDS_UNLOCK'
      | 'OPERATION_IN_PROGRESS',
    message: string,
  ) {
    super(message);
    this.name = 'SavingsError';
  }
}
