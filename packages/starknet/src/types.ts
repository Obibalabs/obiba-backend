export type StarknetAccountClass = 'PERSONAL' | 'BUSINESS';

export type StarknetAccountStatus =
  | 'PROVISIONING'
  | 'ACTIVE'
  | 'FROZEN'
  | 'RECOVERY_PENDING'
  | 'ARCHIVED';

export type ShieldingMode = 'DIRECT_GATEWAY' | 'SHIELDED_POOL' | 'PUBLIC_ONLY';

export type DepositStatus =
  | 'DETECTED'
  | 'VERIFIED'
  | 'SHIELDING_QUEUED'
  | 'SHIELDING_SUBMITTED'
  | 'SHIELDED'
  | 'PUBLIC_CREDITED'
  | 'REJECTED_ASSET'
  | 'FAILED_RETRYABLE'
  | 'RECOVERY_REQUIRED';

export type StarknetOperationType =
  | 'DEPOSIT_SHIELD'
  | 'SHIELDED_POOL_FUND'
  | 'SHIELDED_POOL_CLAIM'
  | 'SHIELDED_POOL_REFUND'
  | 'SHIELDED_POOL_RECLAIM'
  | 'CONFIDENTIAL_TRANSFER'
  | 'CONFIDENTIAL_ROLLOVER'
  | 'CONFIDENTIAL_WITHDRAW'
  | 'CONFIDENTIAL_RAGEQUIT'
  | 'PUBLIC_TRANSFER'
  | 'BUSINESS_PROPOSAL_EXECUTE'
  | 'KEY_REGISTER'
  | 'KEY_ROTATE';

export type StarknetOperationStatus =
  | 'QUEUED'
  | 'SUBMITTED'
  | 'CONFIRMED'
  | 'REVERTED'
  | 'FAILED_RETRYABLE'
  | 'RECOVERY_REQUIRED';

export type DisclosurePurpose = 'SUPPORT' | 'COMPLIANCE' | 'THIRD_PARTY';

export type KeyLifecycleAction =
  | 'STARK_KEY_ROTATED'
  | 'PASSKEY_REGISTERED'
  | 'PASSKEY_ROTATED'
  | 'PASSKEY_REVOKED'
  | 'GUARDIAN_SET'
  | 'GUARDIAN_REVOKED'
  | 'RECOVERY_INITIATED'
  | 'RECOVERY_CANCELLED'
  | 'RECOVERY_EXPIRED'
  | 'RECOVERY_FINALIZED'
  | 'TONGO_KEY_REGISTERED'
  | 'TONGO_KEY_ROTATION_PROPOSED'
  | 'TONGO_KEY_ROTATED';

export interface SupportedAsset {
  symbol: string;
  address: string;
  decimals: number;
  tongoRate: bigint;
  minDepositUnits: bigint;
  maxSingleDepositUnits: bigint;
  active: boolean;
}

export interface StarknetDeploymentConfig {
  chainId: string;
  rpcUrl: string;
  asset: SupportedAsset;
  gatewayAddress: string;
  ledgerAddress: string;
  vaultAddress: string;
  shieldedPoolAddress?: string;
  complianceRegistryAddress: string;
  personalAccountClassHash: string;
  businessAccountClassHash: string;
  requireLockedLedger: boolean;
}

export interface StarknetAccountRecord {
  id: string;
  ownerUid: string;
  businessId: string | null;
  accountClass: StarknetAccountClass;
  smartAccountAddress: string;
  starkPublicKey: string;
  passkeyX: string | null;
  passkeyY: string | null;
  passkeyRpIdHash: string | null;
  passkeyEnabled: boolean;
  guardianAddress: string | null;
  recoveryDelaySec: number;
  pendingRecoveryKey: string | null;
  recoveryEta: Date | null;
  recoveryExpiresAt: Date | null;
  tongoPubX: string | null;
  tongoPubY: string | null;
  tongoKeyNonce: number;
  retiredTongoKeys: Array<{ x: string; y: string; retiredAt: string }>;
  gatewayAdmitted: boolean;
  canShieldedFund: boolean;
  canReceive: boolean;
  frozen: boolean;
  assetContract: string;
  gatewayContract: string;
  ledgerContract: string;
  publicBalanceUnits: bigint;
  tongoNonce: number;
  lastSyncedBlock: number;
  status: StarknetAccountStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface KeyLifecycleRecord {
  id: string;
  accountId: string;
  action: KeyLifecycleAction;
  keyFingerprint: string;
  txHash: string | null;
  blockNumber: number | null;
  confirmed: boolean;
  createdAt: Date;
}

export interface DepositRecord {
  id: string;
  accountId: string;
  ownerUid: string;
  accountClass: StarknetAccountClass;
  assetContract: string;
  assetSymbol: string;
  assetDecimals: number;
  amountUnits: bigint;
  tongoUnits: bigint | null;
  sourceTxHash: string;
  sourceEventIndex: number;
  sourceBlockNumber: number;
  senderAddress: string;
  shieldingMode: ShieldingMode;
  status: DepositStatus;
  shieldingOpId: string | null;
  shieldingTxHash: string | null;
  errorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
  confirmedAt: Date | null;
}

export interface StarknetCallPayload {
  contractAddress: string;
  entrypoint: string;
  calldata: string[];
}

export interface OperationRecord {
  id: string;
  accountId: string;
  ownerUid: string;
  accountClass: StarknetAccountClass;
  idempotencyKey: string;
  onchainOpId: string;
  operationType: StarknetOperationType;
  assetContract: string;
  publicAmountUnits: bigint | null;
  destinationAddress: string | null;
  callPayload: StarknetCallPayload[];
  outsideNonce: string | null;
  status: StarknetOperationStatus;
  txHash: string | null;
  blockNumber: number | null;
  finalityStatus: string | null;
  executionStatus: string | null;
  onchainOpSettled: boolean;
  attemptCount: number;
  maxAttempts: number;
  claimedBy: string | null;
  claimedAt: Date | null;
  nextRetryAt: Date | null;
  errorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
  confirmedAt: Date | null;
}

export interface DisclosureRecord {
  id: string;
  accountId: string;
  ownerAddress: string;
  grantId: string;
  reviewerAddress: string;
  purposeTag: DisclosurePurpose;
  scopeHash: string;
  incomingOnly: boolean;
  expiresAt: Date;
  revokedAt: Date | null;
  grantTxHash: string | null;
  revokeTxHash: string | null;
  onchainConfirmed: boolean;
  createdAt: Date;
}

export interface DisclosureAccessLogRecord {
  id: string;
  disclosureId: string | null;
  operatorAddress: string;
  operatorRole: 'SUPPORT' | 'COMPLIANCE';
  caseIdHash: string;
  scopeHash: string;
  onchainEntryId: number | null;
  txHash: string | null;
  createdAt: Date;
}

export interface TreasuryReconciliationRecord {
  id: string;
  chainId: string;
  blockNumber: number;
  assetContract: string;
  gatewayBalanceUnits: bigint;
  gatewayAllowanceUnits: bigint;
  vaultBalanceUnits: bigint;
  ledgerBackingUnits: bigint;
  poolBalanceUnits: bigint;
  poolPendingUnits: bigint;
  ledgerGatewayLocked: boolean;
  directBypassEventsFound: number;
  healthy: boolean;
  anomalies: string[];
  createdAt: Date;
}

export interface StarknetReceiptEvent {
  fromAddress: string;
  keys: string[];
  data: string[];
}

export interface StarknetTxReceipt {
  transactionHash: string;
  blockNumber: number | null;
  blockHash?: string | null;
  finalityStatus: 'RECEIVED' | 'PRE_CONFIRMED' | 'ACCEPTED_ON_L2' | 'ACCEPTED_ON_L1' | 'REJECTED';
  executionStatus: 'SUCCEEDED' | 'REVERTED';
  revertReason?: string;
  actualFee?: { amount: string; unit: 'WEI' | 'FRI' };
  events: StarknetReceiptEvent[];
}

export interface StarknetEmittedEvent {
  transactionHash: string;
  blockNumber: number;
  fromAddress: string;
  keys: string[];
  data: string[];
  eventIndex: number;
}

export interface OnChainGatewayStatus {
  accountClass: number;
  canShieldedFund: boolean;
  canReceive: boolean;
  frozen: boolean;
  registered: boolean;
  keyNonce: number;
}

export interface OnChainPersonalState {
  publicKey: string;
  passkeyEnabled: boolean;
  passkeyX: string;
  passkeyY: string;
  guardian: string;
  recoveryDelay: number;
  pendingPublicKey: string;
  recoveryEta: number;
  recoveryExpiresAt: number;
  boundGateway: string;
  boundLedger: string;
}

export interface StarknetChainClient {
  getChainId(): Promise<string>;
  getBlockNumber(): Promise<number>;
  callContract(contractAddress: string, entrypoint: string, calldata: string[]): Promise<string[]>;
  callContractAt?(contractAddress: string, entrypoint: string, calldata: string[], block: number): Promise<string[]>;
  getTransactionReceipt(txHash: string): Promise<StarknetTxReceipt | null>;
  getEvents(filter: {
    address: string;
    fromBlock: number;
    toBlock: number | 'latest' | 'pre_confirmed';
    keys?: string[][];
  }): Promise<StarknetEmittedEvent[]>;
  submitRelayedCalls(input: {
    actorAddress: string;
    calls: StarknetCallPayload[];
    opId: string;
    outsideNonce: string | null;
  }): Promise<{ txHash: string }>;
}
