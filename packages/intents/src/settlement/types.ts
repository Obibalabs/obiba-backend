import type { ConfidentialityMode, QuoteDepositType, QuoteRecipientType } from '../confidential';

export type AdapterMaturity = 'production_ready' | 'testnet_ready' | 'experimental' | 'incomplete';
export type PrivacyKind = 'public' | 'confidential';

export type OrchestrationState =
  | 'QUOTE_UNAVAILABLE'
  | 'UNSUPPORTED_SOURCE'
  | 'UNSUPPORTED_DESTINATION'
  | 'AWAITING_AUTHORIZATION'
  | 'AUTHORIZATION_REJECTED'
  | 'SOURCE_FAILED'
  | 'SOURCE_CONFIRMED'
  | 'ROUTING_IN_PROGRESS'
  | 'CONVERSION_COMPLETED'
  | 'DESTINATION_SETTLEMENT_PENDING'
  | 'DESTINATION_SETTLEMENT_CONFIRMED'
  | 'SHIELDING_PENDING'
  | 'SHIELDING_FAILED'
  | 'CONFIDENTIAL_VERIFIED'
  | 'LEDGER_CREDITED'
  | 'REFUND_PENDING'
  | 'REFUNDED'
  | 'MANUAL_RECONCILIATION_REQUIRED';

export const ORCHESTRATION_EDGES: Record<OrchestrationState, readonly OrchestrationState[]> = {
  QUOTE_UNAVAILABLE: [],
  UNSUPPORTED_SOURCE: [],
  UNSUPPORTED_DESTINATION: [],
  AWAITING_AUTHORIZATION: [
    'AUTHORIZATION_REJECTED',
    'SOURCE_FAILED',
    'SOURCE_CONFIRMED',
    'ROUTING_IN_PROGRESS',
    'DESTINATION_SETTLEMENT_PENDING',
    'REFUND_PENDING',
    'REFUNDED',
    'MANUAL_RECONCILIATION_REQUIRED',
  ],
  AUTHORIZATION_REJECTED: ['AWAITING_AUTHORIZATION'],
  SOURCE_FAILED: ['MANUAL_RECONCILIATION_REQUIRED'],
  SOURCE_CONFIRMED: [
    'ROUTING_IN_PROGRESS',
    'CONVERSION_COMPLETED',
    'DESTINATION_SETTLEMENT_PENDING',
    'REFUND_PENDING',
    'REFUNDED',
    'MANUAL_RECONCILIATION_REQUIRED',
  ],
  ROUTING_IN_PROGRESS: [
    'CONVERSION_COMPLETED',
    'DESTINATION_SETTLEMENT_PENDING',
    'REFUND_PENDING',
    'REFUNDED',
    'MANUAL_RECONCILIATION_REQUIRED',
  ],
  CONVERSION_COMPLETED: ['DESTINATION_SETTLEMENT_PENDING', 'DESTINATION_SETTLEMENT_CONFIRMED', 'REFUND_PENDING', 'REFUNDED', 'MANUAL_RECONCILIATION_REQUIRED'],
  DESTINATION_SETTLEMENT_PENDING: ['DESTINATION_SETTLEMENT_CONFIRMED', 'REFUND_PENDING', 'REFUNDED', 'MANUAL_RECONCILIATION_REQUIRED'],
  DESTINATION_SETTLEMENT_CONFIRMED: ['SHIELDING_PENDING', 'LEDGER_CREDITED', 'MANUAL_RECONCILIATION_REQUIRED'],
  SHIELDING_PENDING: ['CONFIDENTIAL_VERIFIED', 'SHIELDING_FAILED', 'MANUAL_RECONCILIATION_REQUIRED'],
  SHIELDING_FAILED: ['SHIELDING_PENDING', 'MANUAL_RECONCILIATION_REQUIRED'],
  CONFIDENTIAL_VERIFIED: ['LEDGER_CREDITED', 'MANUAL_RECONCILIATION_REQUIRED'],
  LEDGER_CREDITED: [],
  REFUND_PENDING: ['REFUNDED', 'MANUAL_RECONCILIATION_REQUIRED'],
  REFUNDED: [],
  MANUAL_RECONCILIATION_REQUIRED: ['SHIELDING_PENDING', 'LEDGER_CREDITED', 'REFUNDED'],
};

export function canTransitionOrchestration(from: OrchestrationState, to: OrchestrationState): boolean {
  return ORCHESTRATION_EDGES[from]?.includes(to) ?? false;
}

export interface AdapterCapabilities {
  supportsDirectDeposit: boolean;
  supportsCrossChainRouting: boolean;
  supportsConfidentialPool: boolean;
  supportsConfidentialTransfers: boolean;
  supportsConfidentialWithdrawals: boolean;
  requiresShielding: boolean;
  supportsShieldingRetry: boolean;
  supportsIndependentFinalityVerification: boolean;
}

export interface DestinationPoolDescriptor {
  id: string;
  adapterId: string;
  chain: string;
  network: string;
  networkName: string;
  label: string;
  privacyMode: PrivacyKind;
  maturity: AdapterMaturity;
  usdcContract: string;
  usdcIssuer: string | null;
  usdcSymbol: string;
  usdcDecimals: number;
  poolContract: string | null;
  settlementRecipient: string | null;
  routingAssetId: string | null;
  directPoolDeposit: boolean;
  requiresShielding: boolean;
  capabilities: AdapterCapabilities;
  eligible: boolean;
  unavailableReason: string | null;
  isDefault?: boolean;
}

export interface AccountDestinationContext {
  uid: string;
  privacyMode: PrivacyKind;
  nearAccountId?: string | null;
  stellarSettlementAddress?: string | null;
  stellarConfidentialAccount?: string | null;
  starknetAccount?: string | null;
}

export interface RoutedAssetAcceptance {
  accepted: boolean;
  reason?: string;
  requiresShielding: boolean;
  directPoolDeposit: boolean;
}

export type DestinationSettlementVerification =
  | {
      verified: true;
      txHash: string;
      settledAmount: string;
      destinationAsset: string;
      destinationContract: string;
      recipient: string;
      blockOrLedger: string;
    }
  | {
      verified: false;
      retryable: boolean;
      reason: string;
    };

export type ShieldingExecutionResult =
  | {
      ok: true;
      shieldingTxHash: string;
      confidentialRef: string;
      shieldedAmount: string;
    }
  | {
      ok: false;
      retryable: boolean;
      reason: string;
      preservedSettlementTx: string;
      preservedDestination: string;
    };

export type ConfidentialSettlementVerification =
  | {
      verified: true;
      confidentialRef: string;
      creditedAmount: string;
      poolContract: string;
    }
  | {
      verified: false;
      retryable: boolean;
      reason: string;
    };

export interface ChainSettlementAdapter {
  readonly id: string;
  readonly chain: string;
  readonly maturity: AdapterMaturity;
  readonly capabilities: AdapterCapabilities;
  supportedNetworks(): string[];
  validateAddress(address: string): boolean;
  describeDestinations(ctx: AccountDestinationContext): DestinationPoolDescriptor[];
  canAcceptRoutedAsset(destination: DestinationPoolDescriptor, routedAssetId: string, routedContract?: string | null): RoutedAssetAcceptance;
  verifyDestinationSettlement(input: {
    destination: DestinationPoolDescriptor;
    txHash: string;
    recipient: string;
    minAmount: bigint;
  }): Promise<DestinationSettlementVerification>;
  executeShielding?(input: {
    depositId: string;
    uid: string;
    destination: DestinationPoolDescriptor;
    settlementTxHash: string;
    settledAmount: string;
    idempotencyKey: string;
  }): Promise<ShieldingExecutionResult>;
  verifyConfidentialSettlement?(input: {
    depositId: string;
    destination: DestinationPoolDescriptor;
    shieldingTxHash: string;
    confidentialRef: string;
    expectedAmount: string;
  }): Promise<ConfidentialSettlementVerification>;
  recoverOrRetryShielding?(input: {
    depositId: string;
    uid: string;
    destination: DestinationPoolDescriptor;
    settlementTxHash: string;
    settledAmount: string;
    attempt: number;
  }): Promise<ShieldingExecutionResult>;
}

export interface RouteAsset {
  key: string;
  symbol: string;
  chain: string;
  network: string;
  networkName: string;
  assetId: string;
  decimals: number;
  tokenAddress: string | null;
  issuer: string | null;
  priceUsd: number | null;
  depositMode: 'SIMPLE' | 'MEMO' | null;
  native: boolean;
}

export interface RouteQuoteInput {
  dry: boolean;
  originAssetId: string;
  destinationAssetId: string;
  amount: string;
  refundAddress: string;
  recipientAddress: string;
  depositType?: QuoteDepositType;
  refundType?: QuoteDepositType;
  recipientType?: QuoteRecipientType;
  confidentiality?: ConfidentialityMode;
  depositMode?: 'SIMPLE' | 'MEMO' | null;
  deadlineIso: string;
  slippageBps?: number;
}

export interface RouteQuoteResult {
  providerId: string;
  routeId: string | null;
  originAssetId: string;
  destinationAssetId: string;
  amountIn: string;
  minAmountIn: string;
  amountOut: string;
  minAmountOut: string;
  amountInUsd: string | null;
  amountOutUsd: string | null;
  providerSpreadUsd: string | null;
  depositAddress: string | null;
  depositMemo: string | null;
  deadline: string;
  timeEstimateSeconds: number | null;
  rawQuote: unknown;
}

export interface RouteStatusResult {
  providerStatus: string;
  stage: 'PENDING' | 'SOURCE_CONFIRMED' | 'ROUTING' | 'COMPLETED' | 'INCOMPLETE' | 'REFUND_PENDING' | 'REFUNDED' | 'FAILED';
  originTxHashes: string[];
  destinationTxHashes: string[];
  destinationExplorerUrls?: string[];
  settledAmountOut: string | null;
  refundedAmount: string | null;
  refundReason: string | null;
}

export interface RoutingProvider {
  readonly id: string;
  listSupportedAssets(): Promise<RouteAsset[]>;
  supportsDestinationAsset(destinationAssetId: string): Promise<boolean>;
  quoteRoute(input: RouteQuoteInput): Promise<RouteQuoteResult>;
  getRouteStatus(depositAddress: string, depositMemo?: string | null): Promise<RouteStatusResult>;
}

export interface DepositLifecycleRecord {
  depositId: string;
  clientRequestId: string | null;
  uid: string;
  obibaAccountId: string;
  state: OrchestrationState;
  sourceChain: string;
  sourceNetwork: string;
  sourceAsset: string;
  sourceSymbol: string;
  sourceDecimals: number;
  sourceTxHash: string | null;
  refundAddress: string;
  routingProviderId: string;
  routeId: string | null;
  depositAddress: string;
  depositMemo: string | null;
  destinationId: string;
  destinationChain: string;
  destinationNetwork: string;
  destinationAdapterId: string;
  destinationUsdcContract: string;
  destinationUsdcDecimals: number;
  destinationRecipient: string;
  destinationTxHash: string | null;
  privacyMode: PrivacyKind;
  privacyPoolId: string | null;
  requiresShielding: boolean;
  shieldingTxHash: string | null;
  confidentialSettlementRef: string | null;
  shieldingAttempts: number;
  shieldingError: string | null;
  quotedAmountIn: string;
  minAmountIn: string;
  quotedAmountOut: string;
  minAmountOut: string;
  actualSettledAmount: string | null;
  actualCreditedAmount: string | null;
  fees: {
    providerSpreadUsd: string | null;
    appFeeBps: number;
  };
  deadline: string;
  ledgerCreditRef: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export class SettlementError extends Error {
  constructor(
    readonly code:
      | 'UNSUPPORTED_SOURCE'
      | 'UNSUPPORTED_DESTINATION'
      | 'ADAPTER_NOT_CONFIGURED'
      | 'ASSET_MISMATCH'
      | 'QUOTE_UNAVAILABLE'
      | 'QUOTE_EXPIRED'
      | 'INVALID_ADDRESS'
      | 'ILLEGAL_TRANSITION'
      | 'SHIELDING_UNSUPPORTED'
      | 'VERIFICATION_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'SettlementError';
  }
}
