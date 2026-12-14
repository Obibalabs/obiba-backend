import { randomUUID } from 'node:crypto';
import { computeExchangeRate, validRefundAddress, type OriginChain } from '../index';
import { SettlementAdapterRegistry } from './registry';
import { orderDestinations, resolveSettlementRoute } from './routing-policy';
import {
  SettlementError,
  canTransitionOrchestration,
  type AccountDestinationContext,
  type DepositLifecycleRecord,
  type DestinationPoolDescriptor,
  type OrchestrationState,
  type PrivacyKind,
  type RouteAsset,
  type RouteQuoteResult,
  type RoutingProvider,
} from './types';

export interface OrchestratorQuoteRequest {
  account: AccountDestinationContext;
  sourceAssetKey: string;
  destinationId?: string | null;
  settlementNetwork?: string | null;
  privacyMode?: PrivacyKind | null;
  amountUnits: string;
  refundAddress: string;
  deadlineMs?: number;
}

export interface OrchestratorQuoteResponse {
  source: RouteAsset;
  destination: DestinationPoolDescriptor;
  quote: RouteQuoteResult;
  exchangeRate: string | null;
  requiresShielding: boolean;
  directPoolDeposit: boolean;
}

export interface OrchestratorStartRequest extends OrchestratorQuoteRequest {
  clientRequestId?: string | null;
}

export interface LedgerCreditor {
  creditDeposit(input: {
    depositId: string;
    uid: string;
    destinationChain: string;
    destinationUsdcContract: string;
    privacyMode: 'public' | 'confidential';
    privacyPoolId: string | null;
    settlementTxHash: string;
    confidentialRef: string | null;
    amount: string;
    idempotencyKey: string;
  }): Promise<{ ledgerCreditRef: string; creditedAmount: string }>;
}

const DEFAULT_DEADLINE_MS = 20 * 60_000;

function pickDestinationTxHash(chain: string, hashes: string[], explorerUrls: string[]): string | null {
  if (!hashes.length) return null;
  if (chain === 'stellar') {
    const byUrl = hashes.find((h, i) => (explorerUrls[i] ?? '').includes('stellar.expert') && /^[0-9a-fA-F]{64}$/.test(h));
    if (byUrl) return byUrl;
    const hex64 = hashes.find((h) => /^[0-9a-fA-F]{64}$/.test(h));
    return hex64 ?? null;
  }
  if (chain === 'evm' || chain === 'starknet') {
    const hex0x = hashes.find((h) => /^0x[0-9a-fA-F]{64}$/.test(h));
    return hex0x ?? null;
  }
  if (chain === 'near') {
    const byUrl = hashes.find((_h, i) => (explorerUrls[i] ?? '').includes('nearblocks'));
    return byUrl ?? hashes[0] ?? null;
  }
  return hashes[hashes.length - 1] ?? null;
}

export class DepositOrchestrator {
  constructor(
    private readonly registry: SettlementAdapterRegistry,
    private readonly router: RoutingProvider,
    private readonly options: {
      appFeeBps?: number;
      now?: () => number;
    } = {},
  ) {}

  private isoNow(): string {
    return new Date((this.options.now ?? Date.now)()).toISOString();
  }

  async listDestinations(account: AccountDestinationContext): Promise<DestinationPoolDescriptor[]> {
    const raw = this.registry.discoverDestinations(account);
    const out: DestinationPoolDescriptor[] = [];
    for (const d of raw) {
      if (!d.eligible) {
        out.push(d);
        continue;
      }
      if (!d.routingAssetId) {
        out.push({ ...d, eligible: false, unavailableReason: 'No routing asset configured for this destination' });
        continue;
      }
      const routeable = await this.router.supportsDestinationAsset(d.routingAssetId);
      if (!routeable) {
        out.push({ ...d, eligible: false, unavailableReason: 'Routing provider does not support this destination asset' });
        continue;
      }
      out.push(d);
    }
    return orderDestinations(out, account.privacyMode);
  }

  resolveDefaultDestination(account: AccountDestinationContext, privacyMode?: PrivacyKind | null) {
    return this.registry.resolveDefaultDestination(account, privacyMode);
  }

  async listEligibleSourceAssets(destinationId: string, account: AccountDestinationContext): Promise<RouteAsset[]> {
    const { destination } = this.registry.resolveDestination(account, destinationId);
    if (!destination.eligible) return [];
    const assets = await this.router.listSupportedAssets();
    return assets.filter((a) => a.assetId !== destination.routingAssetId);
  }

  private async resolveValidatedPlan(req: OrchestratorQuoteRequest): Promise<{
    source: RouteAsset;
    destination: DestinationPoolDescriptor;
    adapter: ReturnType<SettlementAdapterRegistry['resolveDestination']>['adapter'];
  }> {
    const route = resolveSettlementRoute(this.registry, {
      asset: 'USDC',
      destinationId: req.destinationId,
      settlementNetwork: req.settlementNetwork,
      privacyMode: req.privacyMode,
      account: req.account,
    });
    const { adapter, destination } = route;
    if (!destination.eligible || !destination.settlementRecipient || !destination.routingAssetId) {
      throw new SettlementError('UNSUPPORTED_DESTINATION', destination.unavailableReason ?? 'Selected destination is unavailable.');
    }
    if (!adapter.validateAddress(destination.settlementRecipient)) {
      throw new SettlementError('INVALID_ADDRESS', 'Configured destination settlement address is invalid.');
    }
    const assets = await this.router.listSupportedAssets();
    const source = assets.find((a) => a.key === req.sourceAssetKey);
    if (!source) {
      throw new SettlementError('UNSUPPORTED_SOURCE', `Source asset ${req.sourceAssetKey} is not supported.`);
    }
    if (source.assetId === destination.routingAssetId) {
      throw new SettlementError('UNSUPPORTED_SOURCE', 'Source and destination assets are identical; use direct deposit.');
    }
    if (!validRefundAddress(source.chain as OriginChain, req.refundAddress)) {
      throw new SettlementError('INVALID_ADDRESS', `Invalid refund address for ${source.networkName}.`);
    }
    const acceptance = adapter.canAcceptRoutedAsset(destination, destination.routingAssetId, destination.usdcIssuer);
    if (!acceptance.accepted) {
      throw new SettlementError('ASSET_MISMATCH', acceptance.reason ?? 'Destination pool cannot accept the routed USDC asset.');
    }
    const providerSupports = await this.router.supportsDestinationAsset(destination.routingAssetId);
    if (!providerSupports) {
      throw new SettlementError('QUOTE_UNAVAILABLE', `Routing provider cannot deliver to ${destination.networkName}.`);
    }
    return { source, destination, adapter };
  }

  async quoteDeposit(req: OrchestratorQuoteRequest): Promise<OrchestratorQuoteResponse> {
    const { source, destination } = await this.resolveValidatedPlan(req);
    const now = (this.options.now ?? Date.now)();
    const quote = await this.router.quoteRoute({
      dry: true,
      originAssetId: source.assetId,
      destinationAssetId: destination.routingAssetId!,
      amount: req.amountUnits,
      refundAddress: req.refundAddress,
      recipientAddress: destination.settlementRecipient!,
      depositMode: source.depositMode,
      deadlineIso: new Date(now + (req.deadlineMs ?? DEFAULT_DEADLINE_MS)).toISOString(),
    });
    const deadlineMs = Date.parse(quote.deadline);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= now) {
      throw new SettlementError('QUOTE_EXPIRED', 'Routing provider returned an expired quote.');
    }
    const exchangeRate = computeExchangeRate(quote.amountIn, source.decimals, quote.amountOut, destination.usdcDecimals);
    return {
      source,
      destination,
      quote,
      exchangeRate,
      requiresShielding: destination.requiresShielding,
      directPoolDeposit: destination.directPoolDeposit,
    };
  }

  async startDeposit(req: OrchestratorStartRequest): Promise<DepositLifecycleRecord> {
    const { source, destination } = await this.resolveValidatedPlan(req);
    const now = (this.options.now ?? Date.now)();
    const quote = await this.router.quoteRoute({
      dry: false,
      originAssetId: source.assetId,
      destinationAssetId: destination.routingAssetId!,
      amount: req.amountUnits,
      refundAddress: req.refundAddress,
      recipientAddress: destination.settlementRecipient!,
      depositMode: source.depositMode,
      deadlineIso: new Date(now + (req.deadlineMs ?? DEFAULT_DEADLINE_MS)).toISOString(),
    });
    const deadlineMs = Date.parse(quote.deadline);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= now) {
      throw new SettlementError('QUOTE_EXPIRED', 'Routing provider returned an expired quote.');
    }
    if (!quote.depositAddress) {
      throw new SettlementError('QUOTE_UNAVAILABLE', 'Routing provider did not return a deposit address.');
    }
    if (source.depositMode === 'MEMO' && !quote.depositMemo) {
      throw new SettlementError('QUOTE_UNAVAILABLE', 'Routing provider did not return the required deposit memo.');
    }
    const ts = this.isoNow();
    return {
      depositId: randomUUID(),
      clientRequestId: req.clientRequestId ?? null,
      uid: req.account.uid,
      obibaAccountId: destination.settlementRecipient!,
      state: 'AWAITING_AUTHORIZATION',
      sourceChain: source.chain,
      sourceNetwork: source.network,
      sourceAsset: source.assetId,
      sourceSymbol: source.symbol,
      sourceDecimals: source.decimals,
      sourceTxHash: null,
      refundAddress: req.refundAddress,
      routingProviderId: quote.providerId,
      routeId: quote.routeId,
      depositAddress: quote.depositAddress,
      depositMemo: quote.depositMemo,
      destinationId: destination.id,
      destinationChain: destination.chain,
      destinationNetwork: destination.network,
      destinationAdapterId: destination.adapterId,
      destinationUsdcContract: destination.usdcContract,
      destinationUsdcDecimals: destination.usdcDecimals,
      destinationRecipient: destination.settlementRecipient!,
      destinationTxHash: null,
      privacyMode: destination.privacyMode,
      privacyPoolId: destination.poolContract,
      requiresShielding: destination.requiresShielding,
      shieldingTxHash: null,
      confidentialSettlementRef: null,
      shieldingAttempts: 0,
      shieldingError: null,
      quotedAmountIn: quote.amountIn,
      minAmountIn: quote.minAmountIn,
      quotedAmountOut: quote.amountOut,
      minAmountOut: quote.minAmountOut,
      actualSettledAmount: null,
      actualCreditedAmount: null,
      fees: {
        providerSpreadUsd: quote.providerSpreadUsd,
        appFeeBps: this.options.appFeeBps ?? 0,
      },
      deadline: quote.deadline,
      ledgerCreditRef: null,
      lastError: null,
      createdAt: ts,
      updatedAt: ts,
    };
  }

  transition(record: DepositLifecycleRecord, next: OrchestrationState, patch: Partial<DepositLifecycleRecord> = {}): DepositLifecycleRecord {
    if (record.state === next) return { ...record, ...patch, updatedAt: this.isoNow() };
    if (!canTransitionOrchestration(record.state, next)) {
      throw new SettlementError('ILLEGAL_TRANSITION', `Cannot transition deposit ${record.depositId} from ${record.state} to ${next}.`);
    }
    return {
      ...record,
      ...patch,
      state: next,
      updatedAt: this.isoNow(),
    };
  }

  async syncRoutingStatus(record: DepositLifecycleRecord): Promise<DepositLifecycleRecord> {
    if (['LEDGER_CREDITED', 'REFUNDED', 'CONFIDENTIAL_VERIFIED', 'SHIELDING_PENDING', 'SHIELDING_FAILED'].includes(record.state)) {
      return record;
    }
    const status = await this.router.getRouteStatus(record.depositAddress, record.depositMemo);
    const sourceTxHash = status.originTxHashes[0] ?? record.sourceTxHash;
    const pickedDest = pickDestinationTxHash(record.destinationChain, status.destinationTxHashes, status.destinationExplorerUrls ?? []);
    const destinationTxHash = pickedDest ?? record.destinationTxHash;
    const basePatch: Partial<DepositLifecycleRecord> = { sourceTxHash, destinationTxHash };
    switch (status.stage) {
      case 'SOURCE_CONFIRMED':
        return canTransitionOrchestration(record.state, 'SOURCE_CONFIRMED')
          ? this.transition(record, 'SOURCE_CONFIRMED', basePatch)
          : { ...record, ...basePatch, updatedAt: this.isoNow() };
      case 'ROUTING':
        return canTransitionOrchestration(record.state, 'ROUTING_IN_PROGRESS')
          ? this.transition(record, 'ROUTING_IN_PROGRESS', basePatch)
          : { ...record, ...basePatch, updatedAt: this.isoNow() };
      case 'COMPLETED':
        return canTransitionOrchestration(record.state, 'DESTINATION_SETTLEMENT_PENDING')
          ? this.transition(record, 'DESTINATION_SETTLEMENT_PENDING', basePatch)
          : { ...record, ...basePatch, updatedAt: this.isoNow() };
      case 'INCOMPLETE':
      case 'REFUND_PENDING':
        return canTransitionOrchestration(record.state, 'REFUND_PENDING')
          ? this.transition(record, 'REFUND_PENDING', { ...basePatch, lastError: status.refundReason ?? 'incomplete_deposit' })
          : record;
      case 'REFUNDED':
        return canTransitionOrchestration(record.state, 'REFUNDED')
          ? this.transition(record, 'REFUNDED', { ...basePatch, lastError: status.refundReason ?? 'refunded' })
          : record;
      case 'FAILED':
        return canTransitionOrchestration(record.state, 'MANUAL_RECONCILIATION_REQUIRED')
          ? this.transition(record, 'MANUAL_RECONCILIATION_REQUIRED', { ...basePatch, lastError: status.refundReason ?? 'routing_failed' })
          : record;
      default:
        return { ...record, ...basePatch, updatedAt: this.isoNow() };
    }
  }

  async verifyAndComplete(
    record: DepositLifecycleRecord,
    account: AccountDestinationContext,
    creditor: LedgerCreditor,
  ): Promise<DepositLifecycleRecord> {
    if (record.state === 'LEDGER_CREDITED') return record;
    const { adapter, destination } = this.registry.resolveDestination(account, record.destinationId);
    if (destination.chain !== record.destinationChain || destination.adapterId !== record.destinationAdapterId) {
      throw new SettlementError('UNSUPPORTED_DESTINATION', 'Destination adapter mismatch; refusing cross-chain redirection.');
    }

    let current = record;
    if (current.state === 'DESTINATION_SETTLEMENT_PENDING') {
      if (!current.destinationTxHash) {
        return { ...current, lastError: 'awaiting_destination_tx_hash', updatedAt: this.isoNow() };
      }
      const verified = await adapter.verifyDestinationSettlement({
        destination,
        txHash: current.destinationTxHash,
        recipient: current.destinationRecipient,
        minAmount: BigInt(current.minAmountOut),
      });
      if (!verified.verified) {
        return verified.retryable
          ? { ...current, lastError: verified.reason, updatedAt: this.isoNow() }
          : this.transition(current, 'MANUAL_RECONCILIATION_REQUIRED', { lastError: verified.reason });
      }
      current = this.transition(current, 'DESTINATION_SETTLEMENT_CONFIRMED', {
        actualSettledAmount: verified.settledAmount,
        destinationTxHash: verified.txHash,
        lastError: null,
      });
    }

    if (current.state === 'DESTINATION_SETTLEMENT_CONFIRMED') {
      if (!current.requiresShielding) {
        const credit = await creditor.creditDeposit({
          depositId: current.depositId,
          uid: current.uid,
          destinationChain: current.destinationChain,
          destinationUsdcContract: current.destinationUsdcContract,
          privacyMode: current.privacyMode,
          privacyPoolId: null,
          settlementTxHash: current.destinationTxHash!,
          confidentialRef: null,
          amount: current.actualSettledAmount!,
          idempotencyKey: `credit:${current.destinationChain}:${current.destinationTxHash}`,
        });
        return this.transition(current, 'LEDGER_CREDITED', {
          actualCreditedAmount: credit.creditedAmount,
          ledgerCreditRef: credit.ledgerCreditRef,
          lastError: null,
        });
      }

      if (!adapter.executeShielding || !adapter.verifyConfidentialSettlement) {
        return this.transition(current, 'SHIELDING_FAILED', {
          shieldingError: 'adapter_missing_shielding_implementation',
          lastError: 'adapter_missing_shielding_implementation',
        });
      }

      current = this.transition(current, 'SHIELDING_PENDING', {
        shieldingAttempts: current.shieldingAttempts + 1,
        shieldingError: null,
      });

      const shielded = await adapter.executeShielding({
        depositId: current.depositId,
        uid: current.uid,
        destination,
        settlementTxHash: current.destinationTxHash!,
        settledAmount: current.actualSettledAmount!,
        idempotencyKey: `shield:${current.destinationChain}:${current.depositId}:${current.destinationTxHash}`,
      });
      if (!shielded.ok) {
        return this.transition(current, 'SHIELDING_FAILED', {
          shieldingError: shielded.reason,
          lastError: shielded.reason,
        });
      }

      const confVerified = await adapter.verifyConfidentialSettlement({
        depositId: current.depositId,
        destination,
        shieldingTxHash: shielded.shieldingTxHash,
        confidentialRef: shielded.confidentialRef,
        expectedAmount: current.actualSettledAmount!,
      });
      if (!confVerified.verified) {
        return this.transition(current, 'SHIELDING_FAILED', {
          shieldingTxHash: shielded.shieldingTxHash,
          confidentialSettlementRef: shielded.confidentialRef,
          shieldingError: confVerified.reason,
          lastError: confVerified.reason,
        });
      }

      current = this.transition(current, 'CONFIDENTIAL_VERIFIED', {
        shieldingTxHash: shielded.shieldingTxHash,
        confidentialSettlementRef: confVerified.confidentialRef,
        shieldingError: null,
      });
    }

    if (current.state === 'CONFIDENTIAL_VERIFIED') {
      const credit = await creditor.creditDeposit({
        depositId: current.depositId,
        uid: current.uid,
        destinationChain: current.destinationChain,
        destinationUsdcContract: current.destinationUsdcContract,
        privacyMode: 'confidential',
        privacyPoolId: current.privacyPoolId,
        settlementTxHash: current.destinationTxHash!,
        confidentialRef: current.confidentialSettlementRef,
        amount: current.actualSettledAmount!,
        idempotencyKey: `credit:${current.destinationChain}:${current.confidentialSettlementRef}`,
      });
      return this.transition(current, 'LEDGER_CREDITED', {
        actualCreditedAmount: credit.creditedAmount,
        ledgerCreditRef: credit.ledgerCreditRef,
        lastError: null,
      });
    }

    return current;
  }

  async retryShielding(
    record: DepositLifecycleRecord,
    account: AccountDestinationContext,
    creditor: LedgerCreditor,
  ): Promise<DepositLifecycleRecord> {
    if (record.state === 'LEDGER_CREDITED' || record.state === 'CONFIDENTIAL_VERIFIED') {
      return record;
    }
    if (record.state !== 'SHIELDING_FAILED') {
      throw new SettlementError('ILLEGAL_TRANSITION', `Cannot retry shielding when deposit is in ${record.state}.`);
    }
    const { adapter, destination } = this.registry.resolveDestination(account, record.destinationId);
    if (!adapter.capabilities.supportsShieldingRetry || !adapter.recoverOrRetryShielding || !adapter.verifyConfidentialSettlement) {
      throw new SettlementError('SHIELDING_UNSUPPORTED', `Adapter ${adapter.id} does not support shielding retry.`);
    }
    if (!record.destinationTxHash || !record.actualSettledAmount) {
      throw new SettlementError('VERIFICATION_FAILED', 'Cannot retry shielding without verified destination settlement evidence.');
    }

    const attempt = record.shieldingAttempts + 1;
    let current = this.transition(record, 'SHIELDING_PENDING', {
      shieldingAttempts: attempt,
      shieldingError: null,
    });

    const retried = await adapter.recoverOrRetryShielding({
      depositId: current.depositId,
      uid: current.uid,
      destination,
      settlementTxHash: current.destinationTxHash!,
      settledAmount: current.actualSettledAmount!,
      attempt,
    });
    if (!retried.ok) {
      return this.transition(current, 'SHIELDING_FAILED', {
        shieldingError: retried.reason,
        lastError: retried.reason,
      });
    }

    const verified = await adapter.verifyConfidentialSettlement({
      depositId: current.depositId,
      destination,
      shieldingTxHash: retried.shieldingTxHash,
      confidentialRef: retried.confidentialRef,
      expectedAmount: current.actualSettledAmount!,
    });
    if (!verified.verified) {
      return this.transition(current, 'SHIELDING_FAILED', {
        shieldingTxHash: retried.shieldingTxHash,
        confidentialSettlementRef: retried.confidentialRef,
        shieldingError: verified.reason,
        lastError: verified.reason,
      });
    }

    current = this.transition(current, 'CONFIDENTIAL_VERIFIED', {
      shieldingTxHash: retried.shieldingTxHash,
      confidentialSettlementRef: verified.confidentialRef,
      shieldingError: null,
    });

    return this.verifyAndComplete(current, account, creditor);
  }
}
