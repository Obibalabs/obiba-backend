import {
  OneClickClient,
  OneClickError,
  buildDynamicOrigins,
  checkSignedQuote,
  type OneClickToken,
  type QuoteRequest,
} from '../index';
import {
  SettlementError,
  type RouteAsset,
  type RouteQuoteInput,
  type RouteQuoteResult,
  type RouteStatusResult,
  type RoutingProvider,
} from './types';

export interface OneClickRoutingOptions {
  providerId?: string;
  isTestnet: boolean;
  quotePublicKey: string;
  appFeeBps?: number;
  feeRecipient?: string;
  tokenCacheTtlMs?: number;
  now?: () => number;
}

function usdSpread(a: unknown, b: unknown): string | null {
  const x = Number(a);
  const y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const d = Math.max(0, x - y);
  return d.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

export class OneClickRoutingProvider implements RoutingProvider {
  readonly id: string;
  private cachedTokens: { items: OneClickToken[]; expiresAt: number } | null = null;

  constructor(
    private readonly client: Pick<OneClickClient, 'tokens' | 'quote' | 'status'>,
    private readonly options: OneClickRoutingOptions,
  ) {
    this.id = options.providerId ?? (options.isTestnet ? 'tidepool' : 'oneclick');
  }

  private async loadTokens(): Promise<OneClickToken[]> {
    const now = (this.options.now ?? Date.now)();
    if (this.cachedTokens && now < this.cachedTokens.expiresAt) return this.cachedTokens.items;
    const items = await this.client.tokens();
    this.cachedTokens = { items, expiresAt: now + (this.options.tokenCacheTtlMs ?? 5 * 60_000) };
    return items;
  }

  async listSupportedAssets(): Promise<RouteAsset[]> {
    const tokens = await this.loadTokens();
    const origins = buildDynamicOrigins(tokens, { destinationAssetId: '__none__', isTestnet: this.options.isTestnet });
    return origins.map((o) => ({
      key: o.key,
      symbol: o.symbol ?? o.key,
      chain: o.chain,
      network: o.network,
      networkName: o.networkName ?? o.network,
      assetId: o.assetId,
      decimals: o.decimals,
      tokenAddress: o.token ?? null,
      issuer: o.issuer ?? null,
      priceUsd: o.priceUsd ?? null,
      depositMode: o.depositMode ?? null,
      native: Boolean(o.native),
    }));
  }

  async supportsDestinationAsset(destinationAssetId: string): Promise<boolean> {
    try {
      const tokens = await this.loadTokens();
      return tokens.some((t) => t.assetId === destinationAssetId);
    } catch {
      return false;
    }
  }

  async quoteRoute(input: RouteQuoteInput): Promise<RouteQuoteResult> {
    const body: QuoteRequest = {
      dry: input.dry,
      swapType: 'EXACT_INPUT',
      slippageTolerance: input.slippageBps ?? 100,
      originAsset: input.originAssetId,
      depositType: input.depositType ?? 'ORIGIN_CHAIN',
      ...(input.depositMode ? { depositMode: input.depositMode } : {}),
      destinationAsset: input.destinationAssetId,
      amount: input.amount,
      refundTo: input.refundAddress,
      refundType: input.refundType ?? 'ORIGIN_CHAIN',
      recipient: input.recipientAddress,
      recipientType: input.recipientType ?? 'DESTINATION_CHAIN',
      ...(input.confidentiality ? { confidentiality: input.confidentiality } : {}),
      deadline: input.deadlineIso,
      ...(this.options.appFeeBps && this.options.feeRecipient ? { appFees: [{ recipient: this.options.feeRecipient, fee: this.options.appFeeBps }] } : {}),
    };
    let res;
    try {
      res = await this.client.quote(body);
    } catch (err) {
      if (err instanceof OneClickError) {
        if (err.code === 'RECIPIENT_INVALID') throw new SettlementError('INVALID_ADDRESS', 'Refund or destination address rejected by routing provider.');
        throw new SettlementError('QUOTE_UNAVAILABLE', err.message);
      }
      throw new SettlementError('QUOTE_UNAVAILABLE', 'Routing provider is temporarily unavailable.');
    }
    const sig = checkSignedQuote(res, body, { signedAssetIds: [input.originAssetId] }, this.options.quotePublicKey, { dry: input.dry });
    if (!sig.ok) {
      throw new SettlementError('VERIFICATION_FAILED', `Routing quote verification failed (${sig.reason}).`);
    }
    const q = res.quote;
    const deadlineIso = q.deadline ? String(q.deadline) : input.dry ? input.deadlineIso : '';
    const deadlineMs = Date.parse(deadlineIso);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= (this.options.now ?? Date.now)()) {
      throw new SettlementError('QUOTE_EXPIRED', 'Routing provider returned an expired quote.');
    }
    return {
      providerId: this.id,
      routeId: res.correlationId ?? null,
      originAssetId: input.originAssetId,
      destinationAssetId: input.destinationAssetId,
      amountIn: String(q.amountIn ?? input.amount),
      minAmountIn: String(q.minAmountIn ?? q.amountIn ?? input.amount),
      amountOut: String(q.amountOut ?? '0'),
      minAmountOut: String(q.minAmountOut ?? q.amountOut ?? '0'),
      amountInUsd: q.amountInUsd !== undefined ? String(q.amountInUsd) : null,
      amountOutUsd: q.amountOutUsd !== undefined ? String(q.amountOutUsd) : null,
      providerSpreadUsd: usdSpread(q.amountInUsd, q.amountOutUsd),
      depositAddress: q.depositAddress ? String(q.depositAddress) : null,
      depositMemo: q.depositMemo ? String(q.depositMemo) : null,
      deadline: deadlineIso,
      timeEstimateSeconds: typeof q.timeEstimate === 'number' ? q.timeEstimate : null,
      rawQuote: res,
    };
  }

  async getRouteStatus(depositAddress: string, depositMemo?: string | null): Promise<RouteStatusResult> {
    const st = await this.client.status(depositAddress, depositMemo);
    const originTxHashes = (st.swapDetails?.originChainTxHashes ?? []).map((x) => x.hash).filter(Boolean);
    const destinationTxHashes = (st.swapDetails?.destinationChainTxHashes ?? []).map((x) => x.hash).filter(Boolean);
    const destinationExplorerUrls = (st.swapDetails?.destinationChainTxHashes ?? []).map(
      (x) => (x as { hash: string; explorerUrl?: string }).explorerUrl ?? '',
    );
    let stage: RouteStatusResult['stage'] = 'PENDING';
    switch (st.status) {
      case 'PENDING_DEPOSIT':
        stage = 'PENDING';
        break;
      case 'KNOWN_DEPOSIT_TX':
        stage = 'SOURCE_CONFIRMED';
        break;
      case 'PROCESSING':
        stage = 'ROUTING';
        break;
      case 'SUCCESS':
        stage = 'COMPLETED';
        break;
      case 'INCOMPLETE_DEPOSIT':
        stage = 'INCOMPLETE';
        break;
      case 'REFUNDED':
        stage = 'REFUNDED';
        break;
      case 'FAILED':
        stage = 'FAILED';
        break;
      default:
        stage = 'PENDING';
    }
    return {
      providerStatus: st.status,
      stage,
      originTxHashes,
      destinationTxHashes,
      destinationExplorerUrls,
      settledAmountOut: st.swapDetails?.amountOut ? String(st.swapDetails.amountOut) : null,
      refundedAmount: st.swapDetails?.refundedAmount ? String(st.swapDetails.refundedAmount) : null,
      refundReason: st.swapDetails?.refundReason ? String(st.swapDetails.refundReason) : null,
    };
  }
}
