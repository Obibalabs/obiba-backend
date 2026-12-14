import type {
  AccountDestinationContext,
  AdapterCapabilities,
  AdapterMaturity,
  ChainSettlementAdapter,
  DestinationPoolDescriptor,
  DestinationSettlementVerification,
  RoutedAssetAcceptance,
} from '../types';

export interface NearAdapterConfig {
  network: 'mainnet' | 'testnet' | 'sandbox';
  usdcContract: string;
  routingAssetId?: string;
  verifyNearTransfer?: (input: {
    txHash: string;
    tokenContract: string;
    recipient: string;
    minAmount: bigint;
  }) => Promise<DestinationSettlementVerification>;
}

const NEAR_ACCOUNT_RE = /^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/;

export class NearPublicSettlementAdapter implements ChainSettlementAdapter {
  readonly id = 'near-public';
  readonly chain = 'near';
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

  constructor(private readonly config: NearAdapterConfig) {
    this.maturity = config.network === 'mainnet' ? 'production_ready' : 'testnet_ready';
  }

  supportedNetworks(): string[] {
    return [this.config.network === 'mainnet' ? 'near' : `near-${this.config.network}`];
  }

  validateAddress(address: string): boolean {
    return NEAR_ACCOUNT_RE.test(address);
  }

  describeDestinations(ctx: AccountDestinationContext): DestinationPoolDescriptor[] {
    const net = this.config.network === 'mainnet' ? 'near' : `near-${this.config.network}`;
    const netName = this.config.network === 'mainnet' ? 'NEAR' : this.config.network === 'testnet' ? 'NEAR Testnet' : 'NEAR Sandbox';
    const recipient = ctx.nearAccountId && this.validateAddress(ctx.nearAccountId) ? ctx.nearAccountId : null;
    const eligible = ctx.privacyMode === 'public' && Boolean(recipient) && Boolean(this.config.usdcContract);
    const unavailableReason =
      ctx.privacyMode !== 'public'
        ? 'NEAR public settlement cannot credit a confidential account'
        : !recipient
          ? 'NEAR account is not provisioned yet'
          : null;
    return [
      {
        id: `${net}:usdc:public`,
        adapterId: this.id,
        chain: this.chain,
        network: net,
        networkName: netName,
        label: `USDC on ${netName}`,
        privacyMode: 'public',
        maturity: this.maturity,
        usdcContract: this.config.usdcContract,
        usdcIssuer: null,
        usdcSymbol: 'USDC',
        usdcDecimals: 6,
        poolContract: null,
        settlementRecipient: recipient,
        routingAssetId: this.config.routingAssetId ?? `nep141:${this.config.usdcContract}`,
        directPoolDeposit: true,
        requiresShielding: false,
        capabilities: this.capabilities,
        eligible,
        unavailableReason,
      },
    ];
  }

  canAcceptRoutedAsset(destination: DestinationPoolDescriptor, routedAssetId: string): RoutedAssetAcceptance {
    if (!destination.eligible) {
      return { accepted: false, reason: destination.unavailableReason ?? 'destination_ineligible', requiresShielding: false, directPoolDeposit: false };
    }
    if (destination.routingAssetId !== routedAssetId) {
      return { accepted: false, reason: 'asset_mismatch', requiresShielding: false, directPoolDeposit: false };
    }
    return { accepted: true, requiresShielding: false, directPoolDeposit: true };
  }

  async verifyDestinationSettlement(input: {
    destination: DestinationPoolDescriptor;
    txHash: string;
    recipient: string;
    minAmount: bigint;
  }): Promise<DestinationSettlementVerification> {
    if (!this.validateAddress(input.recipient)) {
      return { verified: false, retryable: false, reason: 'invalid_near_recipient' };
    }
    if (!this.config.verifyNearTransfer) {
      return { verified: false, retryable: true, reason: 'near_verifier_unconfigured' };
    }
    return this.config.verifyNearTransfer({
      txHash: input.txHash,
      tokenContract: input.destination.usdcContract,
      recipient: input.recipient,
      minAmount: input.minAmount,
    });
  }
}
