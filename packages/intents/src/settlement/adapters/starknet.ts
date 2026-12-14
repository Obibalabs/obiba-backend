import type {
  AccountDestinationContext,
  AdapterCapabilities,
  AdapterMaturity,
  ChainSettlementAdapter,
  DestinationPoolDescriptor,
  DestinationSettlementVerification,
  RoutedAssetAcceptance,
} from '../types';

export interface StarknetAdapterConfig {
  network?: 'sepolia' | 'mainnet';
  rpcUrl?: string | null;
  usdcContract?: string | null;
  privacyPoolContract?: string | null;
  routingUsdcAssetId?: string | null;
}

const STARKNET_FELT_RE = /^0x[0-9a-fA-F]{1,64}$/;

export class StarknetPrivacySettlementAdapter implements ChainSettlementAdapter {
  readonly id = 'starknet-privacy';
  readonly chain = 'starknet';
  readonly maturity: AdapterMaturity;
  readonly capabilities: AdapterCapabilities;

  constructor(private readonly config: StarknetAdapterConfig = {}) {
    const configured = Boolean(
      config.rpcUrl &&
        config.usdcContract &&
        STARKNET_FELT_RE.test(config.usdcContract) &&
        config.privacyPoolContract &&
        STARKNET_FELT_RE.test(config.privacyPoolContract),
    );
    this.maturity = configured ? 'experimental' : 'incomplete';
    this.capabilities = {
      supportsDirectDeposit: configured,
      supportsCrossChainRouting: configured && Boolean(config.routingUsdcAssetId),
      supportsConfidentialPool: configured,
      supportsConfidentialTransfers: false,
      supportsConfidentialWithdrawals: false,
      requiresShielding: true,
      supportsShieldingRetry: configured,
      supportsIndependentFinalityVerification: configured,
    };
  }

  supportedNetworks(): string[] {
    const net = this.config.network === 'mainnet' ? 'starknet' : 'starknet-sepolia';
    return [net];
  }

  validateAddress(address: string): boolean {
    return STARKNET_FELT_RE.test(address);
  }

  describeDestinations(ctx: AccountDestinationContext): DestinationPoolDescriptor[] {
    const net = this.config.network === 'mainnet' ? 'starknet' : 'starknet-sepolia';
    const netName = this.config.network === 'mainnet' ? 'Starknet' : 'Starknet Sepolia';
    const recipient = ctx.starknetAccount && this.validateAddress(ctx.starknetAccount) ? ctx.starknetAccount : null;
    const configured = this.maturity !== 'incomplete';
    const unavailableReason = !configured
      ? 'Starknet privacy pool contracts and RPC are not deployed in this environment'
      : !this.config.routingUsdcAssetId
        ? 'No verified cross-chain routing provider currently delivers USDC to Starknet'
        : !recipient
          ? 'Starknet account is not configured for this user'
          : null;
    return [
      {
        id: `${net}:usdc:confidential`,
        adapterId: this.id,
        chain: this.chain,
        network: net,
        networkName: netName,
        label: `USDC Privacy Pool on ${netName}`,
        privacyMode: 'confidential',
        maturity: this.maturity,
        usdcContract: this.config.usdcContract ?? '',
        usdcIssuer: null,
        usdcSymbol: 'USDC',
        usdcDecimals: 6,
        poolContract: this.config.privacyPoolContract ?? null,
        settlementRecipient: recipient,
        routingAssetId: this.config.routingUsdcAssetId ?? null,
        directPoolDeposit: false,
        requiresShielding: true,
        capabilities: this.capabilities,
        eligible: unavailableReason === null,
        unavailableReason,
      },
    ];
  }

  canAcceptRoutedAsset(destination: DestinationPoolDescriptor, routedAssetId: string): RoutedAssetAcceptance {
    if (!destination.eligible) {
      return { accepted: false, reason: destination.unavailableReason ?? 'starknet_adapter_incomplete', requiresShielding: true, directPoolDeposit: false };
    }
    if (!destination.routingAssetId || destination.routingAssetId !== routedAssetId) {
      return { accepted: false, reason: 'asset_mismatch', requiresShielding: true, directPoolDeposit: false };
    }
    return { accepted: true, requiresShielding: true, directPoolDeposit: false };
  }

  async verifyDestinationSettlement(): Promise<DestinationSettlementVerification> {
    return {
      verified: false,
      retryable: false,
      reason: 'starknet_verifier_not_implemented',
    };
  }
}
