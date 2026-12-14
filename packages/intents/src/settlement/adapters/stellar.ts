import { stellarOk, verifyStellarTransfer } from '../../index';
import type {
  AccountDestinationContext,
  AdapterCapabilities,
  AdapterMaturity,
  ChainSettlementAdapter,
  ConfidentialSettlementVerification,
  DestinationPoolDescriptor,
  DestinationSettlementVerification,
  RoutedAssetAcceptance,
  ShieldingExecutionResult,
} from '../types';

export interface StellarAdapterConfig {
  network: 'mainnet' | 'testnet' | 'local';
  horizonUrl: string;
  usdcIssuer: string | null;
  usdcSacContract: string | null;
  confidentialPoolContract: string | null;
  routingUsdcAssetId: string | null;
  settlementCustodyAddress?: string | null;
  fetchImpl?: typeof fetch;
  shieldExecutor?: (input: {
    depositId: string;
    uid: string;
    destination: DestinationPoolDescriptor;
    settlementTxHash: string;
    settledAmount: string;
    idempotencyKey: string;
  }) => Promise<ShieldingExecutionResult>;
  confidentialVerifier?: (input: {
    depositId: string;
    destination: DestinationPoolDescriptor;
    shieldingTxHash: string;
    confidentialRef: string;
    expectedAmount: string;
  }) => Promise<ConfidentialSettlementVerification>;
}

const CONTRACT_RE = /^C[A-Z2-7]{55}$/;

export interface StellarPublicAdapterConfig {
  network: 'mainnet' | 'testnet' | 'local';
  horizonUrl: string;
  usdcIssuer: string | null;
  usdcSacContract?: string | null;
  routingUsdcAssetId: string | null;
  settlementCustodyAddress?: string | null;
  fetchImpl?: typeof fetch;
}

export class StellarPublicSettlementAdapter implements ChainSettlementAdapter {
  readonly id = 'stellar-public';
  readonly chain = 'stellar';
  readonly maturity: AdapterMaturity;
  readonly capabilities: AdapterCapabilities = {
    supportsDirectDeposit: true,
    supportsCrossChainRouting: true,
    supportsConfidentialPool: false,
    supportsConfidentialTransfers: false,
    supportsConfidentialWithdrawals: false,
    requiresShielding: false,
    supportsShieldingRetry: false,
    supportsIndependentFinalityVerification: true,
  };

  constructor(private readonly config: StellarPublicAdapterConfig) {
    this.maturity = config.network === 'mainnet' ? 'production_ready' : 'testnet_ready';
  }

  supportedNetworks(): string[] {
    return [this.config.network === 'mainnet' ? 'stellar' : `stellar-${this.config.network}`];
  }

  validateAddress(address: string): boolean {
    return stellarOk(address);
  }

  describeDestinations(ctx: AccountDestinationContext): DestinationPoolDescriptor[] {
    const net = this.config.network === 'mainnet' ? 'stellar' : `stellar-${this.config.network}`;
    const netName = this.config.network === 'mainnet' ? 'Stellar' : this.config.network === 'testnet' ? 'Stellar Testnet' : 'Stellar Local';
    const issuer = this.config.usdcIssuer && stellarOk(this.config.usdcIssuer) ? this.config.usdcIssuer : null;
    const recipientCandidate = ctx.stellarSettlementAddress ?? this.config.settlementCustodyAddress ?? null;
    const recipient = recipientCandidate && stellarOk(recipientCandidate) ? recipientCandidate : null;

    let unavailableReason: string | null = null;
    if (ctx.privacyMode !== 'public') unavailableReason = 'Stellar public settlement cannot credit a confidential account';
    else if (!issuer) unavailableReason = 'Stellar USDC asset issuer is not configured';
    else if (!recipient) unavailableReason = 'Stellar settlement account is not configured';
    else if (!this.config.routingUsdcAssetId) unavailableReason = 'Stellar USDC routing asset is not configured';

    const eligible = unavailableReason === null;
    return [
      {
        id: `${net}:usdc:public`,
        adapterId: this.id,
        chain: this.chain,
        network: net,
        networkName: netName,
        label: `USDC on ${netName} (Public)`,
        privacyMode: 'public',
        maturity: this.maturity,
        usdcContract: this.config.usdcSacContract ?? (issuer ? `USDC:${issuer}` : ''),
        usdcIssuer: issuer,
        usdcSymbol: 'USDC',
        usdcDecimals: 7,
        poolContract: null,
        settlementRecipient: recipient,
        routingAssetId: this.config.routingUsdcAssetId,
        directPoolDeposit: true,
        requiresShielding: false,
        capabilities: this.capabilities,
        eligible,
        unavailableReason,
      },
    ];
  }

  canAcceptRoutedAsset(destination: DestinationPoolDescriptor, routedAssetId: string, routedContract?: string | null): RoutedAssetAcceptance {
    if (!destination.eligible) {
      return { accepted: false, reason: destination.unavailableReason ?? 'destination_ineligible', requiresShielding: false, directPoolDeposit: false };
    }
    if (!destination.routingAssetId || destination.routingAssetId !== routedAssetId) {
      return { accepted: false, reason: 'asset_mismatch', requiresShielding: false, directPoolDeposit: false };
    }
    if (routedContract && destination.usdcIssuer && routedContract !== destination.usdcIssuer) {
      return { accepted: false, reason: 'issuer_mismatch', requiresShielding: false, directPoolDeposit: false };
    }
    return { accepted: true, requiresShielding: false, directPoolDeposit: true };
  }

  async verifyDestinationSettlement(input: {
    destination: DestinationPoolDescriptor;
    txHash: string;
    recipient: string;
    minAmount: bigint;
  }): Promise<DestinationSettlementVerification> {
    if (!stellarOk(input.recipient)) {
      return { verified: false, retryable: false, reason: 'invalid_stellar_recipient' };
    }
    if (!input.destination.usdcIssuer) {
      return { verified: false, retryable: false, reason: 'missing_stellar_usdc_issuer' };
    }
    const check = await verifyStellarTransfer(
      this.config.horizonUrl,
      {
        txHash: input.txHash,
        recipient: input.recipient,
        minAmount: input.minAmount,
        assetCode: input.destination.usdcSymbol,
        assetIssuer: input.destination.usdcIssuer,
      },
      this.config.fetchImpl,
    );
    if (!check.ok) {
      return { verified: false, retryable: !check.final, reason: check.reason };
    }
    return {
      verified: true,
      txHash: input.txHash,
      settledAmount: check.amount.toString(),
      destinationAsset: input.destination.routingAssetId ?? `USDC:${input.destination.usdcIssuer}`,
      destinationContract: input.destination.usdcContract,
      recipient: input.recipient,
      blockOrLedger: check.ledger.toString(),
    };
  }
}

export class StellarConfidentialSettlementAdapter implements ChainSettlementAdapter {
  readonly id = 'stellar-confidential';
  readonly chain = 'stellar';
  readonly maturity: AdapterMaturity;
  readonly capabilities: AdapterCapabilities = {
    supportsDirectDeposit: true,
    supportsCrossChainRouting: true,
    supportsConfidentialPool: true,
    supportsConfidentialTransfers: true,
    supportsConfidentialWithdrawals: false,
    requiresShielding: true,
    supportsShieldingRetry: true,
    supportsIndependentFinalityVerification: true,
  };

  constructor(private readonly config: StellarAdapterConfig) {
    this.maturity = config.network === 'mainnet' ? 'incomplete' : 'testnet_ready';
  }

  supportedNetworks(): string[] {
    return [this.config.network === 'mainnet' ? 'stellar' : `stellar-${this.config.network}`];
  }

  validateAddress(address: string): boolean {
    return stellarOk(address);
  }

  describeDestinations(ctx: AccountDestinationContext): DestinationPoolDescriptor[] {
    const net = this.config.network === 'mainnet' ? 'stellar' : `stellar-${this.config.network}`;
    const netName = this.config.network === 'mainnet' ? 'Stellar' : this.config.network === 'testnet' ? 'Stellar Testnet' : 'Stellar Local';
    const pool = this.config.confidentialPoolContract && CONTRACT_RE.test(this.config.confidentialPoolContract) ? this.config.confidentialPoolContract : null;
    const issuer = this.config.usdcIssuer && stellarOk(this.config.usdcIssuer) ? this.config.usdcIssuer : null;
    const recipientCandidate = ctx.stellarSettlementAddress ?? this.config.settlementCustodyAddress ?? ctx.stellarConfidentialAccount ?? null;
    const recipient = recipientCandidate && stellarOk(recipientCandidate) ? recipientCandidate : null;

    let unavailableReason: string | null = null;
    if (this.config.network === 'mainnet') unavailableReason = 'Stellar confidential pool is testnet-only';
    else if (!pool) unavailableReason = 'Stellar confidential pool contract is not configured';
    else if (!issuer) unavailableReason = 'Stellar USDC asset issuer is not configured';
    else if (!recipient) unavailableReason = 'Stellar settlement account is not configured for this user';

    const eligible = unavailableReason === null;
    return [
      {
        id: `${net}:usdc:confidential`,
        adapterId: this.id,
        chain: this.chain,
        network: net,
        networkName: netName,
        label: `USDC Confidential Pool on ${netName}`,
        privacyMode: 'confidential',
        maturity: this.maturity,
        usdcContract: this.config.usdcSacContract ?? (issuer ? `USDC:${issuer}` : ''),
        usdcIssuer: issuer,
        usdcSymbol: 'USDC',
        usdcDecimals: 7,
        poolContract: pool,
        settlementRecipient: recipient,
        routingAssetId: this.config.routingUsdcAssetId,
        directPoolDeposit: false,
        requiresShielding: true,
        capabilities: this.capabilities,
        eligible,
        unavailableReason,
      },
    ];
  }

  canAcceptRoutedAsset(destination: DestinationPoolDescriptor, routedAssetId: string, routedContract?: string | null): RoutedAssetAcceptance {
    if (!destination.eligible) {
      return { accepted: false, reason: destination.unavailableReason ?? 'destination_ineligible', requiresShielding: true, directPoolDeposit: false };
    }
    if (!destination.routingAssetId || destination.routingAssetId !== routedAssetId) {
      return { accepted: false, reason: 'asset_mismatch', requiresShielding: true, directPoolDeposit: false };
    }
    if (routedContract && destination.usdcIssuer && routedContract !== destination.usdcIssuer) {
      return { accepted: false, reason: 'issuer_mismatch', requiresShielding: true, directPoolDeposit: false };
    }
    return { accepted: true, requiresShielding: true, directPoolDeposit: false };
  }

  async verifyDestinationSettlement(input: {
    destination: DestinationPoolDescriptor;
    txHash: string;
    recipient: string;
    minAmount: bigint;
  }): Promise<DestinationSettlementVerification> {
    if (!stellarOk(input.recipient)) {
      return { verified: false, retryable: false, reason: 'invalid_stellar_recipient' };
    }
    if (!input.destination.usdcIssuer) {
      return { verified: false, retryable: false, reason: 'missing_stellar_usdc_issuer' };
    }
    const check = await verifyStellarTransfer(
      this.config.horizonUrl,
      {
        txHash: input.txHash,
        recipient: input.recipient,
        minAmount: input.minAmount,
        assetCode: input.destination.usdcSymbol,
        assetIssuer: input.destination.usdcIssuer,
      },
      this.config.fetchImpl,
    );
    if (!check.ok) {
      return { verified: false, retryable: !check.final, reason: check.reason };
    }
    return {
      verified: true,
      txHash: input.txHash,
      settledAmount: check.amount.toString(),
      destinationAsset: input.destination.routingAssetId ?? `USDC:${input.destination.usdcIssuer}`,
      destinationContract: input.destination.usdcContract,
      recipient: input.recipient,
      blockOrLedger: check.ledger.toString(),
    };
  }

  async executeShielding(input: {
    depositId: string;
    uid: string;
    destination: DestinationPoolDescriptor;
    settlementTxHash: string;
    settledAmount: string;
    idempotencyKey: string;
  }): Promise<ShieldingExecutionResult> {
    if (!this.config.shieldExecutor) {
      return {
        ok: false,
        retryable: true,
        reason: 'stellar_shielding_executor_unconfigured',
        preservedSettlementTx: input.settlementTxHash,
        preservedDestination: input.destination.settlementRecipient ?? input.destination.network,
      };
    }
    return this.config.shieldExecutor(input);
  }

  async verifyConfidentialSettlement(input: {
    depositId: string;
    destination: DestinationPoolDescriptor;
    shieldingTxHash: string;
    confidentialRef: string;
    expectedAmount: string;
  }): Promise<ConfidentialSettlementVerification> {
    if (!this.config.confidentialVerifier) {
      return { verified: false, retryable: true, reason: 'stellar_confidential_verifier_unconfigured' };
    }
    return this.config.confidentialVerifier(input);
  }

  async recoverOrRetryShielding(input: {
    depositId: string;
    uid: string;
    destination: DestinationPoolDescriptor;
    settlementTxHash: string;
    settledAmount: string;
    attempt: number;
  }): Promise<ShieldingExecutionResult> {
    return this.executeShielding({
      depositId: input.depositId,
      uid: input.uid,
      destination: input.destination,
      settlementTxHash: input.settlementTxHash,
      settledAmount: input.settledAmount,
      idempotencyKey: `stellar-shield:${input.depositId}:${input.settlementTxHash}`,
    });
  }
}
