import { normalizeStarknetAddress } from '../../index';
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
  gatewayContract?: string | null;
  routingUsdcAssetId?: string | null;
}

const STARKNET_FELT_RE = /^0x[0-9a-fA-F]{1,64}$/;
const TRANSFER_EVENT_KEY = '0x0099cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9';

function normFelt(v: string | null | undefined): string | null {
  if (!v || !STARKNET_FELT_RE.test(v.trim())) return null;
  return `0x${BigInt(v.trim()).toString(16).padStart(64, '0')}`;
}

export class StarknetPrivacySettlementAdapter implements ChainSettlementAdapter {
  readonly id = 'starknet-privacy';
  readonly chain = 'starknet';
  readonly maturity: AdapterMaturity;
  readonly capabilities: AdapterCapabilities;

  constructor(private readonly config: StarknetAdapterConfig = {}) {
    const poolOrGateway = config.privacyPoolContract ?? config.gatewayContract ?? null;
    const configured = Boolean(
      config.rpcUrl &&
        config.usdcContract &&
        STARKNET_FELT_RE.test(config.usdcContract) &&
        poolOrGateway &&
        STARKNET_FELT_RE.test(poolOrGateway),
    );
    this.maturity = configured
      ? config.network === 'mainnet'
        ? 'production_ready'
        : 'testnet_ready'
      : 'incomplete';
    this.capabilities = {
      supportsDirectDeposit: configured,
      supportsCrossChainRouting: configured && Boolean(config.routingUsdcAssetId),
      supportsConfidentialPool: configured,
      supportsConfidentialTransfers: configured,
      supportsConfidentialWithdrawals: configured,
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
    return normalizeStarknetAddress(address) !== null;
  }

  describeDestinations(ctx: AccountDestinationContext): DestinationPoolDescriptor[] {
    const net = this.config.network === 'mainnet' ? 'starknet' : 'starknet-sepolia';
    const netName = this.config.network === 'mainnet' ? 'Starknet' : 'Starknet Sepolia';
    const recipient = ctx.starknetAccount && this.validateAddress(ctx.starknetAccount) ? normalizeStarknetAddress(ctx.starknetAccount) : null;
    const configured = this.maturity !== 'incomplete';
    const poolContract = this.config.privacyPoolContract ?? this.config.gatewayContract ?? null;
    const unavailableReason = !configured
      ? 'Starknet privacy contracts and RPC are not deployed in this environment'
      : !recipient && !poolContract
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
        poolContract,
        settlementRecipient: recipient ?? poolContract,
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

  async verifyDestinationSettlement(input: {
    destination: DestinationPoolDescriptor;
    txHash: string;
    recipient: string;
    minAmount: bigint;
  }): Promise<DestinationSettlementVerification> {
    if (!this.config.rpcUrl || !this.config.usdcContract) {
      return { verified: false, retryable: false, reason: 'starknet_not_configured' };
    }
    const txHash = normFelt(input.txHash);
    const expectedRecipient = normFelt(input.recipient);
    const expectedToken = normFelt(this.config.usdcContract);
    if (!txHash || !expectedRecipient || !expectedToken) {
      return { verified: false, retryable: false, reason: 'invalid_starknet_verification_input' };
    }
    try {
      const res = await fetch(this.config.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'starknet_getTransactionReceipt',
          params: [txHash],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        return { verified: false, retryable: true, reason: 'starknet_rpc_unavailable' };
      }
      const json = (await res.json()) as {
        result?: {
          block_number?: number;
          finality_status?: string;
          execution_status?: string;
          events?: Array<{ from_address: string; keys: string[]; data: string[] }>;
        };
        error?: { code?: number; message?: string };
      };
      if (json.error) {
        if (/not found/i.test(json.error.message ?? '')) {
          return { verified: false, retryable: true, reason: 'starknet_tx_pending' };
        }
        return { verified: false, retryable: true, reason: 'starknet_rpc_error' };
      }
      const receipt = json.result;
      if (!receipt) {
        return { verified: false, retryable: true, reason: 'starknet_tx_pending' };
      }
      if (receipt.execution_status === 'REVERTED') {
        return { verified: false, retryable: false, reason: 'starknet_tx_reverted' };
      }
      if (receipt.finality_status !== 'ACCEPTED_ON_L2' && receipt.finality_status !== 'ACCEPTED_ON_L1') {
        return { verified: false, retryable: true, reason: 'starknet_tx_not_final' };
      }
      let matchedTotal = 0n;
      for (const ev of receipt.events ?? []) {
        if (normFelt(ev.from_address) !== expectedToken) continue;
        if (!ev.keys?.length || normFelt(ev.keys[0]) !== TRANSFER_EVENT_KEY) continue;
        let toAddr: string | null = null;
        let amount = 0n;
        if (ev.keys.length >= 3 && ev.data.length >= 2) {
          toAddr = normFelt(ev.keys[2]);
          amount = BigInt(ev.data[0]!) + (BigInt(ev.data[1]!) << 128n);
        } else if (ev.data.length >= 4) {
          toAddr = normFelt(ev.data[1]);
          amount = BigInt(ev.data[2]!) + (BigInt(ev.data[3]!) << 128n);
        }
        if (toAddr === expectedRecipient) {
          matchedTotal += amount;
        }
      }
      if (matchedTotal < input.minAmount) {
        return { verified: false, retryable: false, reason: 'starknet_transfer_amount_insufficient' };
      }
      return {
        verified: true,
        txHash,
        settledAmount: matchedTotal.toString(),
        destinationAsset: input.destination.usdcSymbol,
        destinationContract: expectedToken,
        recipient: expectedRecipient,
        blockOrLedger: String(receipt.block_number ?? 0),
      };
    } catch {
      return { verified: false, retryable: true, reason: 'starknet_rpc_network_error' };
    }
  }
}
