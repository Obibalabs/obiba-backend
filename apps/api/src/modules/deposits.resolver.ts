import { Inject, Optional } from '@nestjs/common';
import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { Pool } from 'pg';
import type Redis from 'ioredis';
import { withUserTx } from '@obiba/db';
import { isHexId, publishUserEvents } from '@obiba/domain';
import { createHash, randomUUID } from 'node:crypto';
import { BusinessError, type StellarWallets, type VerifiedCaller } from '@obiba/confidential';
import {
  buildBusinessDepositClaimTypedData,
  businessDepositScanner,
  hexEquals,
  normalizeClaimSignature,
  normalizeHex,
  verifyBusinessDepositSignature,
} from '@obiba/starknet-service';
import { GraphQLError } from 'graphql';
import { StellarDeposit, StellarTrustlineDraft } from '../graphql/types';
import {
  DepositOrchestrator,
  NearPublicSettlementAdapter,
  OneClickClient,
  OneClickError,
  OneClickRoutingProvider,
  SettlementAdapterRegistry,
  SettlementError,
  StarknetPrivacySettlementAdapter,
  StellarConfidentialSettlementAdapter,
  StellarPublicSettlementAdapter,
  TidepoolCatalog,
  checkSignedQuote,
  originsFor,
  resolveSettlementRoute,
  validRefundAddress,
  validateOrigins,
  walletOrigins,
  type AccountDestinationContext,
  type DestinationPoolDescriptor,
  type OriginAsset,
  type QuoteRequest,
} from '@obiba/intents';
import { APP_CONFIG, explorerTxUrl, type AppConfig } from '../config';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { FeeEngine } from '../infra/fees';
import { PG_POOL, PRIVATE_BALANCES, REDIS } from '../infra/tokens';
import { AddsMoney, Public, RateLimit } from '../security/decorators';
import { KillSwitch } from '../security/kill-switch';
import { identityOf, type ObibaRequest } from '../security/request';
import { DEPOSIT_WATCH_SECONDS } from './incoming/sources';
import { QUOTE_SECONDS } from './commerce.resolver';
import { activeAccount } from './payments.resolver';
import type { PrivateBalances } from './private-balance.resolver';
import { StarknetBackendService } from './starknet.service';
import { treasuryMessage } from './treasury-funding';
import { amount } from './validation';
import { QuoteFees, QuoteView, feesOf, quoteView } from './quotes';

export const ONECLICK = Symbol('ONECLICK');
const DEADLINE_MS = 60 * 60 * 1000;
const EXACT_DEADLINE_MS = 24 * 60 * 60 * 1000;
const MAX_UNITS = 100_000n;

@ObjectType()
export class DepositOption {
  @Field() key!: string;
  @Field() label!: string;
  @Field(() => Int) decimals!: number;
  @Field(() => Int) minUsd!: number;
  @Field() symbol!: string;
  @Field() network!: string;
  @Field() networkName!: string;
  @Field() chain!: string;
  @Field(() => Int, { nullable: true }) chainId!: number | null;
  @Field(() => String, { nullable: true }) tokenAddress!: string | null;
  @Field(() => String, { nullable: true }) issuer!: string | null;
  @Field(() => String, { nullable: true }) priceUsd!: string | null;
  @Field(() => String, { nullable: true }) depositMode!: string | null;
  @Field() native!: boolean;
}

@ObjectType()
export class DepositDestination {
  @Field() id!: string;
  @Field() adapterId!: string;
  @Field() chain!: string;
  @Field() network!: string;
  @Field() networkName!: string;
  @Field() label!: string;
  @Field() privacyMode!: string;
  @Field() maturity!: string;
  @Field() usdcContract!: string;
  @Field(() => String, { nullable: true }) usdcIssuer!: string | null;
  @Field() usdcSymbol!: string;
  @Field(() => Int) usdcDecimals!: number;
  @Field(() => String, { nullable: true }) poolContract!: string | null;
  @Field() directPoolDeposit!: boolean;
  @Field() requiresShielding!: boolean;
  @Field() eligible!: boolean;
  @Field(() => String, { nullable: true }) unavailableReason!: string | null;
  @Field() isDefault!: boolean;
}

@ObjectType()
export class DepositRecoveryCase {
  @Field(() => ID) id!: string;
  @Field() depositId!: string;
  @Field(() => Int) chainId!: number;
  @Field() token!: string;
  @Field() amount!: string;
  @Field() reason!: string;
  @Field() status!: string;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field() createdAt!: string;
}

@InputType()
export class StartDepositInput {
  @Field() origin!: string;
  @Field() amount!: string;
  @Field(() => String, { nullable: true }) destinationId?: string | null;
  @Field(() => String, { nullable: true }) settlementNetwork?: string | null;
  @Field(() => String, { nullable: true }) refundAddress?: string | null;
  @Field(() => String, { nullable: true }) sourceAddress?: string | null;
  @Field(() => String, { nullable: true }) clientRequestId?: string | null;
  @Field(() => String, { nullable: true }) businessId?: string | null;
  @Field(() => ID, { nullable: true }) personalAccountId?: string | null;
}

@ObjectType()
export class DepositNetwork {
  @Field() key!: string;
  @Field() network!: string;
  @Field() label!: string;
  @Field(() => Int) chainId!: number;
  @Field() token!: string;
  @Field() symbol!: string;
  @Field(() => Int) decimals!: number;
  @Field(() => Int) minUsd!: number;
}

@ObjectType()
export class DepositRefund {
  @Field() status!: string;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field(() => String, { nullable: true }) amount!: string | null;
}

@ObjectType()
export class DepositEvent {
  @Field(() => String, { nullable: true }) fromStatus!: string | null;
  @Field() toStatus!: string;
  @Field() source!: string;
  @Field() at!: string;
}

@ObjectType()
export class DepositInstructions {
  @Field(() => ID) depositId!: string;
  @Field(() => String, { nullable: true }) businessId?: string | null;
  @Field(() => ID, { nullable: true }) personalAccountId?: string | null;
  @Field() origin!: string;
  @Field() depositAddress!: string;
  @Field(() => String, { nullable: true }) depositMemo!: string | null;
  @Field() amountIn!: string;
  @Field() minAmountIn!: string;
  @Field() minAmountOut!: string;
  @Field() deadline!: string;
  @Field(() => Int, { nullable: true }) timeEstimateSeconds!: number | null;
  @Field() status!: string;
  @Field(() => [String]) originTxHashes!: string[];
  @Field(() => [String]) nearTxHashes!: string[];
  @Field(() => [String]) nearExplorerUrls!: string[];
  @Field(() => String, { nullable: true }) createdAt!: string | null;
  @Field(() => QuoteFees) fees!: QuoteFees;
  @Field(() => String, { nullable: true }) sourceNetwork!: string | null;
  @Field(() => Int, { nullable: true }) sourceChainId!: number | null;
  @Field(() => String, { nullable: true }) sourceToken!: string | null;
  @Field(() => String, { nullable: true }) destinationNetwork!: string | null;
  @Field(() => String, { nullable: true }) refundAddress!: string | null;
  @Field(() => DepositRefund, { nullable: true }) refund!: DepositRefund | null;
  @Field(() => String, { nullable: true }) expectedAmountOut!: string | null;
  @Field(() => String, { nullable: true }) settledAmount!: string | null;
  @Field(() => String, { nullable: true }) sourceSymbol!: string | null;
  @Field(() => Int, { nullable: true }) sourceDecimals!: number | null;
  @Field(() => String, { nullable: true }) sourceChain!: string | null;
  @Field(() => String, { nullable: true }) sourceIssuer!: string | null;
  @Field(() => String, { nullable: true }) providerStatus!: string | null;
  @Field(() => String, { nullable: true }) destinationId!: string | null;
  @Field(() => String, { nullable: true }) destinationChain!: string | null;
  @Field(() => String, { nullable: true }) destinationAdapterId!: string | null;
  @Field(() => String, { nullable: true }) destinationUsdcContract!: string | null;
  @Field(() => String, { nullable: true }) privacyMode!: string | null;
  @Field(() => String, { nullable: true }) privacyPoolId!: string | null;
  @Field() requiresShielding!: boolean;
  @Field(() => String, { nullable: true }) shieldingStatus!: string | null;
  @Field(() => String, { nullable: true }) shieldingTxHash!: string | null;
  @Field(() => String, { nullable: true }) confidentialSettlementRef!: string | null;
  @Field(() => String, { nullable: true }) shieldingError!: string | null;
  @Field(() => String, { nullable: true }) claimTypedDataJson?: string | null;
}

@ObjectType()
export class DirectDeposit {
  @Field() network!: string;
  @Field() token!: string;
  @Field() tokenContract!: string;
  @Field(() => String, { nullable: true }) address!: string | null;
}

interface DepositRow {
  id: string;
  business_id?: string | null;
  personal_account_id?: string | null;
  origin_asset: string;
  deposit_address: string;
  deposit_memo: string | null;
  amount_in: string;
  min_amount_out: string;
  quote: { quote?: Record<string, unknown>; claimTypedData?: Record<string, unknown> };
  status: string;
  tx_hashes: { origin?: unknown; near?: unknown };
  created_at: Date;
  deadline?: Date | null;
  source_network: string | null;
  source_chain_id: string | null;
  source_token: string | null;
  destination_network: string | null;
  refund_address: string | null;
  refund_status: string | null;
  refund_tx_hash: string | null;
  refund_amount: string | null;
  expected_amount_out: string | null;
  settled_amount: string | null;
  token_decimals: number | null;
  provider_status: string | null;
  privacy_mode: string | null;
  destination_id?: string | null;
  destination_chain?: string | null;
  destination_adapter?: string | null;
  destination_usdc_contract?: string | null;
  destination_address?: string | null;
  destination_tx_hash?: string | null;
  privacy_pool_id?: string | null;
  requires_shielding?: boolean | null;
  shielding_status?: string | null;
  shielding_tx_hash?: string | null;
  confidential_settlement_ref?: string | null;
  shielding_error?: string | null;
  actual_settled_amount?: string | null;
  source_address?: string | null;
  provider?: string | null;
}

const DEPOSIT_SELECT = `select d.id, d.origin_asset, d.deposit_address, d.deposit_memo, d.amount_in, d.min_amount_out::text, d.quote, d.status, d.tx_hashes, d.created_at, d.deadline,
  d.source_network, d.source_chain_id::text, d.source_token, d.source_address, d.provider, d.destination_network, d.destination_address, d.refund_address, d.privacy_mode,
  d.destination_id, d.destination_chain, d.destination_adapter, d.destination_usdc_contract, d.destination_tx_hash,
  d.privacy_pool_id, d.requires_shielding, d.shielding_status, d.shielding_tx_hash, d.confidential_settlement_ref, d.shielding_error,
  d.actual_settled_amount::text as actual_settled_amount,
  r.status as refund_status, r.refund_tx_hash, r.refund_amount::text as refund_amount,
  d.expected_amount_out::text as expected_amount_out, s.amount::text as settled_amount, d.token_decimals, d.provider_status, d.business_id, d.personal_account_id
  from ops.deposits d
  left join ops.deposit_refunds r on r.deposit_id = d.id
  left join ops.deposit_settlements s on s.deposit_id = d.id`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UNITS = /^[1-9]\d{0,38}$/;
const BUSINESS_ID = /^[0-9a-f]{24}$/;
const CHECKOUT_KEY = /^[0-9a-f]{24}$/;
const DEPOSIT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

@ObjectType()
export class CheckoutWalletPayment {
  @Field() status!: string;
  @Field(() => String, { nullable: true }) depositId!: string | null;
  @Field(() => String, { nullable: true }) originAsset!: string | null;
  @Field(() => String, { nullable: true }) depositAddress!: string | null;
  @Field(() => String, { nullable: true }) depositMemo!: string | null;
  @Field(() => String, { nullable: true }) amountIn!: string | null;
  @Field(() => Int, { nullable: true }) tokenDecimals!: number | null;
  @Field(() => String, { nullable: true }) usdc!: string | null;
  @Field(() => String, { nullable: true }) deadline!: string | null;
  @Field(() => String, { nullable: true }) receipt!: string | null;
  @Field(() => String, { nullable: true }) paymentId!: string | null;
}

function routeRequestId(incoming: string, attempt: number): string {
  const h = createHash('sha256').update(`xlm-route:${incoming}:${attempt}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const WALLET_STATUS: Record<string, string> = {
  AWAITING_DEPOSIT: 'AWAITING_DEPOSIT',
  DETECTED: 'CONFIRMING',
  CONVERTING: 'CONFIRMING',
  VERIFYING_SETTLEMENT: 'CONFIRMING',
  CREDITED: 'PAID',
  INCOMPLETE: 'REFUNDING',
  REFUND_PENDING: 'REFUNDING',
  REFUNDED: 'REFUNDED',
  EXPIRED: 'EXPIRED',
  REVIEW_REQUIRED: 'REVIEW',
};

function walletPayment(status: string, v: Record<string, unknown> | null = null): CheckoutWalletPayment {
  const s = (k: string) => (v && v[k] !== null && v[k] !== undefined ? String(v[k]) : null);
  return {
    status,
    depositId: s('depositId'),
    originAsset: s('originAsset'),
    depositAddress: s('depositAddress'),
    depositMemo: s('depositMemo'),
    amountIn: s('amountIn'),
    tokenDecimals: v && typeof v.tokenDecimals === 'number' ? v.tokenDecimals : null,
    usdc: s('usdc'),
    deadline: v && v.deadline ? new Date(String(v.deadline)).toISOString() : null,
    receipt: s('receipt'),
    paymentId: s('paymentId'),
  };
}
const MIN_DEADLINE_MS = 5 * 60 * 1000;
const ACTIVE_SYNC_STATES = new Set(['AWAITING_DEPOSIT', 'DETECTED', 'CONVERTING', 'VERIFYING_SETTLEMENT']);

function hashes(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((h): h is string => typeof h === 'string' && /^[0-9A-Za-z]{32,90}$/.test(h)).slice(0, 10) : [];
}

function destExplorerUrl(config: AppConfig, chain: string, txHash: string): string | null {
  if (chain === 'stellar') {
    if (!/^[0-9a-fA-F]{64}$/.test(txHash)) return null;
    const net = config.NEAR_NETWORK === 'mainnet' ? 'public' : 'testnet';
    return `https://stellar.expert/explorer/${net}/tx/${txHash}`;
  }
  return explorerTxUrl(config, txHash);
}

export function toDepositView(d: DepositRow, config: AppConfig, origin?: OriginAsset): DepositInstructions {
  const destChain = d.destination_chain ?? (d.destination_network?.startsWith('stellar') ? 'stellar' : d.destination_network?.startsWith('starknet') ? 'starknet' : 'near');
  const rawDestHashes = d.destination_tx_hash ? [d.destination_tx_hash, ...hashes(d.tx_hashes?.near).filter((h) => h !== d.destination_tx_hash)] : hashes(d.tx_hashes?.near);
  const destHashes =
    destChain === 'stellar'
      ? rawDestHashes.filter((h) => /^[0-9a-fA-F]{64}$/.test(h))
      : rawDestHashes;
  return {
    depositId: d.id,
    businessId: d.business_id ?? null,
    personalAccountId: d.personal_account_id ?? null,
    origin: d.origin_asset,
    depositAddress: d.deposit_address,
    depositMemo: d.deposit_memo,
    amountIn: d.amount_in,
    minAmountIn: String(d.quote?.quote?.minAmountIn ?? d.amount_in),
    minAmountOut: d.min_amount_out,
    deadline: String(d.quote?.quote?.deadline ?? (d.deadline ? new Date(d.deadline).toISOString() : '')),
    timeEstimateSeconds: typeof d.quote?.quote?.timeEstimate === 'number' ? d.quote.quote.timeEstimate : null,
    status: d.status,
    originTxHashes: hashes(d.tx_hashes?.origin),
    nearTxHashes: destHashes,
    nearExplorerUrls: destHashes.map((h) => destExplorerUrl(config, destChain, h)).filter((u): u is string => u !== null),
    createdAt: d.created_at ? new Date(d.created_at).toISOString() : null,
    fees: feesOf(d.quote),
    sourceNetwork: d.source_network,
    sourceChainId: d.source_chain_id ? Number(d.source_chain_id) : null,
    sourceToken: d.source_token,
    destinationNetwork: d.destination_network,
    refundAddress: d.refund_address,
    refund: d.refund_status ? { status: d.refund_status, txHash: d.refund_tx_hash, amount: d.refund_amount } : null,
    expectedAmountOut: d.expected_amount_out ?? (d.quote?.quote?.amountOut ? String(d.quote.quote.amountOut) : null),
    settledAmount: d.actual_settled_amount ?? d.settled_amount ?? null,
    sourceSymbol: origin?.symbol ?? d.origin_asset.split('_')[0] ?? null,
    sourceDecimals: d.token_decimals ?? origin?.decimals ?? null,
    sourceChain: origin?.chain ?? null,
    sourceIssuer: origin?.issuer ?? null,
    providerStatus: d.provider_status ?? null,
    destinationId: d.destination_id ?? (d.destination_network ? `${d.destination_network}:usdc:${d.privacy_mode ?? 'public'}` : null),
    destinationChain: destChain,
    destinationAdapterId: d.destination_adapter ?? (destChain === 'stellar' ? 'stellar-confidential' : destChain === 'starknet' ? 'starknet-privacy' : 'near-public'),
    destinationUsdcContract: d.destination_usdc_contract ?? null,
    privacyMode: d.privacy_mode ?? 'public',
    privacyPoolId: d.privacy_pool_id ?? null,
    requiresShielding: Boolean(d.requires_shielding ?? d.privacy_mode === 'confidential'),
    shieldingStatus: d.shielding_status ?? (d.privacy_mode === 'confidential' ? 'PENDING' : 'NOT_REQUIRED'),
    shieldingTxHash: d.shielding_tx_hash ?? null,
    confidentialSettlementRef: d.confidential_settlement_ref ?? null,
    shieldingError: d.shielding_error ?? null,
    claimTypedDataJson: d.provider === 'starknet_direct' && d.quote?.claimTypedData ? JSON.stringify(d.quote.claimTypedData) : null,
  };
}

export function settlementDestination(config: AppConfig, accountId: string): { network: string; asset: string; address: string } {
  return { network: 'near', asset: `nep141:${config.USDC_CONTRACT}`, address: accountId };
}

export function depositOrigins(config: AppConfig): OriginAsset[] {
  if (config.DEPOSIT_ORIGINS) return validateOrigins(JSON.parse(config.DEPOSIT_ORIGINS) as OriginAsset[]);
  return originsFor(config.DEPOSIT_NETWORKS);
}

export function toDepositOption(o: OriginAsset): DepositOption {
  return {
    key: o.key,
    label: o.label,
    decimals: o.decimals,
    minUsd: o.minUsd,
    symbol: o.symbol ?? o.label.split(' ')[0] ?? o.key,
    network: o.network,
    networkName: o.networkName ?? o.label.split(' on ')[1] ?? o.network,
    chain: o.chain,
    chainId: o.chainId ?? null,
    tokenAddress: o.token ?? null,
    issuer: o.issuer ?? null,
    priceUsd: o.priceUsd !== undefined ? String(o.priceUsd) : null,
    depositMode: o.depositMode ?? null,
    native: Boolean(o.native),
  };
}

@Resolver()
export class DepositsResolver {
  private readonly staticOrigins: OriginAsset[];
  private readonly origins: Map<string, OriginAsset>;
  private readonly catalog: TidepoolCatalog | null;
  private readonly registry: SettlementAdapterRegistry;
  private readonly orchestrator: DepositOrchestrator;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ONECLICK) private readonly oneclick: OneClickClient,
    private readonly audit: AuditService,
    private readonly fees: FeeEngine,
    @Optional() @Inject(PRIVATE_BALANCES) private readonly privateBalances?: PrivateBalances | null,
    @Optional() @Inject(StarknetBackendService) private readonly starknet?: StarknetBackendService | null,
    @Optional() @Inject(REDIS) private readonly redis?: Redis | null,
  ) {
    this.staticOrigins = depositOrigins(config);
    this.origins = new Map(this.staticOrigins.map((o) => [o.key, o]));
    const isTestnet = config.NEAR_NETWORK !== 'mainnet';
    this.catalog =
      config.DEPOSIT_NETWORKS === 'tidepool' && !config.DEPOSIT_ORIGINS
        ? new TidepoolCatalog(oneclick, {
            destinationAssetId: '',
            isTestnet,
            fallbackOrigins: this.staticOrigins,
            fallbackDestinations: [],
          })
        : null;

    const stellarNetwork = config.PRIVATE_BALANCE_NETWORK ?? (isTestnet ? 'testnet' : 'mainnet');
    const stellarHorizon = config.STELLAR_HORIZON_URL ?? (isTestnet ? 'https://horizon-testnet.stellar.org' : 'https://horizon.stellar.org');
    const stellarUsdcIssuer = config.STELLAR_USDC_ISSUER ?? (config.DEPOSIT_NETWORKS === 'tidepool' ? 'GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN' : null);
    const stellarRoutingUsdc =
      config.STELLAR_ROUTING_USDC_ASSET ??
      (config.DEPOSIT_NETWORKS === 'tidepool' ? 'nep141:stellar-0da9087074a12ebeb5dcdc8bcf33cf163ab498fc.tp-omft.testnet' : null);
    const stellarCustody = config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS ?? config.PRIVATE_BALANCE_VIEW_ACCOUNT ?? null;

    this.registry = new SettlementAdapterRegistry([
      new StellarPublicSettlementAdapter({
        network: stellarNetwork,
        horizonUrl: stellarHorizon,
        usdcIssuer: stellarUsdcIssuer,
        usdcSacContract: config.STELLAR_USDC_SAC ?? null,
        routingUsdcAssetId: stellarRoutingUsdc,
        settlementCustodyAddress: stellarCustody,
      }),
      new StellarConfidentialSettlementAdapter({
        network: stellarNetwork,
        horizonUrl: stellarHorizon,
        usdcIssuer: stellarUsdcIssuer,
        usdcSacContract: config.STELLAR_USDC_SAC ?? null,
        confidentialPoolContract: config.PRIVATE_BALANCE_TOKEN ?? null,
        routingUsdcAssetId: stellarRoutingUsdc,
        settlementCustodyAddress: stellarCustody,
      }),
      new NearPublicSettlementAdapter({
        network: config.NEAR_NETWORK,
        usdcContract: config.USDC_CONTRACT,
        routingAssetId: `nep141:${config.USDC_CONTRACT}`,
      }),
      new StarknetPrivacySettlementAdapter({
        network: isTestnet ? 'sepolia' : 'mainnet',
        rpcUrl: config.STARKNET_RPC_URL ?? null,
        usdcContract: config.STARKNET_USDC_CONTRACT ?? null,
        privacyPoolContract: config.STARKNET_PRIVACY_POOL_CONTRACT ?? null,
        gatewayContract: config.STARKNET_GATEWAY_CONTRACT ?? null,
        routingUsdcAssetId: config.STARKNET_ROUTING_USDC_ASSET ?? null,
      }),
    ]);
    const routingProvider = new OneClickRoutingProvider(oneclick, {
      providerId: config.DEPOSIT_NETWORKS === 'tidepool' ? 'tidepool' : 'oneclick',
      isTestnet,
      quotePublicKey: config.ONECLICK_QUOTE_PUBLIC_KEY,
    });
    this.orchestrator = new DepositOrchestrator(this.registry, routingProvider, { appFeeBps: 0 });
  }

  private async ownStellarWallet(uid: string): Promise<DirectDeposit | null> {
    if (!this.privateBalances?.service) return null;
    try {
      const wallets = await this.privateBalances.service.wallets();
      const status = await wallets.status({ uid, email: null, emailVerified: true, authTime: Math.floor(Date.now() / 1000) });
      if (!status?.address) return null;
      const network = this.config.PRIVATE_BALANCE_NETWORK === 'testnet' ? 'Stellar Testnet' : 'Stellar Local';
      return { network, token: status.assetCode, tokenContract: `${status.assetCode}:${status.assetIssuer}`, address: status.address };
    } catch {
      return null;
    }
  }

  private async resolveConfidentialStellarAccount(uid: string): Promise<string | null> {
    if (this.privateBalances?.service) {
      try {
        const view = await this.privateBalances.service.personal.view({
          uid,
          email: null,
          emailVerified: true,
          authTime: Math.floor(Date.now() / 1000),
        });
        if (view && view.state === 'active' && /^G[A-Z2-7]{55}$/.test(view.account)) {
          return view.account;
        }
      } catch {
      }
    }
    return null;
  }

  private async accountContext(uid: string, asked = false): Promise<AccountDestinationContext> {
    const forcePublic = asked || this.config.NEAR_NETWORK === 'mainnet';
    const confidentialAccount = forcePublic ? null : await this.resolveConfidentialStellarAccount(uid);
    return withUserTx(this.pool, uid, async (c) => {
      const modeRow = forcePublic ? null : (await c.query<{ privacy_mode: string }>('select privacy_mode from identity.users where uid = $1', [uid])).rows[0];
      const privacyMode = !forcePublic && modeRow?.privacy_mode === 'confidential' ? 'confidential' : 'public';
      let nearAccountId: string | null = null;
      try {
        nearAccountId = await activeAccount(c, uid);
      } catch {
        nearAccountId = null;
      }
      return {
        uid,
        privacyMode,
        nearAccountId,
        stellarSettlementAddress: this.config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS ?? this.config.PRIVATE_BALANCE_VIEW_ACCOUNT ?? null,
        stellarConfidentialAccount: confidentialAccount,
      };
    });
  }

  @Query(() => [DepositDestination])
  async depositDestinations(@Context('req') req: ObibaRequest): Promise<DepositDestination[]> {
    const { uid } = identityOf(req);
    const ctx = await this.accountContext(uid);
    const list = await this.orchestrator.listDestinations(ctx);
    return list.map((d) => ({
      id: d.id,
      adapterId: d.adapterId,
      chain: d.chain,
      network: d.network,
      networkName: d.networkName,
      label: d.label,
      privacyMode: d.privacyMode,
      maturity: d.maturity,
      usdcContract: d.usdcContract,
      usdcIssuer: d.usdcIssuer,
      usdcSymbol: d.usdcSymbol,
      usdcDecimals: d.usdcDecimals,
      poolContract: d.poolContract,
      directPoolDeposit: d.directPoolDeposit,
      requiresShielding: d.requiresShielding,
      eligible: d.eligible,
      unavailableReason: d.unavailableReason,
      isDefault: d.isDefault === true,
    }));
  }

  private async currentOrigins(): Promise<OriginAsset[]> {
    return this.catalog ? this.catalog.origins() : this.staticOrigins;
  }

  private async resolveOrigin(key: string): Promise<OriginAsset | undefined> {
    if (this.catalog) {
      const dynamic = await this.catalog.origin(key);
      if (dynamic) return dynamic;
    }
    return this.origins.get(key);
  }

  @Query(() => [DepositOption])
  async depositOptions(): Promise<DepositOption[]> {
    return (await this.currentOrigins()).map(toDepositOption);
  }

  @Query(() => [DepositNetwork])
  depositNetworks(): DepositNetwork[] {
    return walletOrigins(this.staticOrigins).map((o) => ({
      key: o.key,
      network: o.network,
      label: o.label,
      chainId: o.chainId!,
      token: o.token!,
      symbol: o.symbol ?? 'USDC',
      decimals: o.decimals,
      minUsd: o.minUsd,
    }));
  }

  private async publicAccount(uid: string): Promise<string> {
    const r = await withUserTx(this.pool, uid, async (c) => {
      const accountId = await activeAccount(c, uid);
      const mode = (await c.query<{ privacy_mode: string }>('select privacy_mode from identity.users where uid = $1', [uid])).rows[0]?.privacy_mode;
      return { accountId, mode };
    });
    if (r.mode !== 'public' && this.config.NEAR_NETWORK !== 'mainnet') throw appError('FORBIDDEN', 'privacy_mode');
    return r.accountId;
  }

  private dryRefundPlaceholder(origin: OriginAsset): string {
    switch (origin.chain) {
      case 'evm':
        return '0x000000000000000000000000000000000000dEaD';
      case 'stellar':
        return this.config.NEAR_NETWORK === 'mainnet' ? 'GB5CLRWUCBQ6DFK2LR5ZMWJ7QCVEB3XKMPTQUYCDIYB4DRZJBEW6M26D' : 'GBWLJSU3XF6NKHBY25VSDVVKIYS2ATCHHUVYLNWSARHLOLDDXSP2BA4Z';
      case 'starknet':
        return '0x0000000000000000000000000000000000000000000000000000000000000001';
      case 'solana':
        return '11111111111111111111111111111111';
      case 'near':
        return this.config.NEAR_NETWORK === 'mainnet' ? 'system' : 'obiba-test.testnet';
      case 'tron':
        return 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb';
      case 'sui':
        return '0x' + '0'.repeat(63) + '1';
      case 'btc':
        return this.config.NEAR_NETWORK === 'mainnet' ? 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' : 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
      case 'xrp':
        return 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
      case 'zec':
        return 't1Rv4exT7bqhZqi2j7xz8bUHDMxwosrjADU';
    }
  }

  private async resolveDestination(
    uid: string,
    destinationId?: string | null,
    settlementNetwork?: string | null,
    forcePublic = false,
  ): Promise<{ destination: DestinationPoolDescriptor; accountId: string | null }> {
    const ctx = await this.accountContext(uid, forcePublic);
    try {
      const route = resolveSettlementRoute(this.registry, {
        asset: 'USDC',
        destinationId: destinationId ?? null,
        settlementNetwork: settlementNetwork ?? null,
        account: ctx,
      });
      const { adapter, destination } = route;
      if (!destination.eligible || !destination.settlementRecipient || !destination.routingAssetId) {
        throw appError('BAD_INPUT', destinationId ? 'destinationId' : 'settlementNetwork');
      }
      if (!adapter.validateAddress(destination.settlementRecipient)) {
        throw appError('SERVICE_PAUSED');
      }
      return { destination, accountId: ctx.nearAccountId ?? null };
    } catch (err) {
      if (err instanceof SettlementError) {
        if (!destinationId && !settlementNetwork) {
          if (ctx.privacyMode === 'confidential') throw appError('FORBIDDEN', 'privacy_mode');
          if (!ctx.nearAccountId) throw appError('FORBIDDEN', 'account_not_active');
        }
        throw appError('BAD_INPUT', destinationId ? 'destinationId' : 'settlementNetwork');
      }
      throw err;
    }
  }

  private async treasuryDestination(uid: string, businessId: string): Promise<{ destination: DestinationPoolDescriptor; accountId: string | null; message: string }> {
    if (!BUSINESS_ID.test(businessId)) throw appError('BAD_INPUT', 'businessId');
    const message = await withUserTx(this.pool, uid, (c) => treasuryMessage(c, uid, businessId));
    const ctx = await this.accountContext(uid, true);
    const near = this.registry.discoverDestinations(ctx).find((d) => d.chain === 'near' && d.eligible && d.routingAssetId === `nep141:${this.config.USDC_CONTRACT}`);
    if (!near) throw appError('SERVICE_PAUSED');
    return { destination: { ...near, settlementRecipient: this.config.TREASURY_CONTRACT! }, accountId: ctx.nearAccountId ?? null, message };
  }

  private async quoteBody(
    uid: string,
    input: StartDepositInput,
    dry: boolean,
  ): Promise<{ body: QuoteRequest; origin: OriginAsset; destination: DestinationPoolDescriptor; units: bigint; accountId: string | null; refund: string; source: string | null }> {
    const treasury = input.businessId && this.config.TREASURY_CONTRACT ? await this.treasuryDestination(uid, input.businessId) : null;
    const origin = await this.resolveOrigin(input.origin);
    if (!origin) throw appError('BAD_INPUT', 'origin');
    const source = input.sourceAddress ?? null;
    if (source !== null && !validRefundAddress(origin.chain, source)) throw appError('BAD_INPUT', 'sourceAddress');
    const rawRefund = input.refundAddress?.trim() || source || null;
    const refund = rawRefund ?? (dry ? this.dryRefundPlaceholder(origin) : null);
    if (!refund || !validRefundAddress(origin.chain, refund)) throw appError('BAD_INPUT', 'refundAddress');
    const units = amount(input.amount, origin.decimals, MAX_UNITS * 10n ** BigInt(origin.decimals));
    const forcePublic = Boolean(input.businessId || input.personalAccountId);
    const { destination, accountId } = treasury ?? (await this.resolveDestination(uid, input.destinationId, input.settlementNetwork, forcePublic));
    if (!destination.routingAssetId || !destination.settlementRecipient) throw appError('BAD_INPUT', 'destinationId');
    if (origin.assetId === destination.routingAssetId) throw appError('BAD_INPUT', 'origin');
    const body: QuoteRequest = {
      dry,
      swapType: this.config.DEPOSIT_NETWORKS === 'tidepool' || origin.depositMode === 'MEMO' ? 'EXACT_INPUT' : 'FLEX_INPUT',
      slippageTolerance: 100,
      originAsset: origin.assetId,
      depositType: 'ORIGIN_CHAIN',
      ...(origin.depositMode ? { depositMode: origin.depositMode } : {}),
      destinationAsset: destination.routingAssetId,
      amount: units.toString(),
      refundTo: refund,
      refundType: 'ORIGIN_CHAIN',
      recipient: destination.settlementRecipient,
      recipientType: 'DESTINATION_CHAIN',
      ...(treasury ? { customRecipientMsg: treasury.message } : {}),
      deadline: new Date(Date.now() + DEADLINE_MS).toISOString(),
    };
    return { body, origin, destination, units, accountId, refund, source };
  }

  private async fetchQuote(body: QuoteRequest) {
    try {
      return await this.oneclick.quote(body);
    } catch (err) {
      if (err instanceof OneClickError) {
        if (err.code === 'ONECLICK_UNAVAILABLE') throw appError('SERVICE_PAUSED');
        throw appError('BAD_INPUT', err.code === 'RECIPIENT_INVALID' ? 'refundAddress' : 'amount');
      }
      throw appError('SERVICE_PAUSED');
    }
  }

  @Query(() => DirectDeposit)
  @AddsMoney()
  async directDeposit(@Context('req') req: ObibaRequest): Promise<DirectDeposit> {
    const { uid } = identityOf(req);
    const ctx = await this.accountContext(uid);
    if (ctx.privacyMode === 'public' && ctx.nearAccountId) {
      return { network: this.config.NEAR_NETWORK === 'mainnet' ? 'NEAR' : 'NEAR Testnet', token: 'USDC', tokenContract: this.config.USDC_CONTRACT, address: ctx.nearAccountId };
    }
    const own = ctx.privacyMode === 'public' ? null : await this.ownStellarWallet(uid);
    if (own) return own;
    const stellarDest = this.registry.discoverDestinations(ctx).find((d) => d.chain === 'stellar' && d.eligible && d.settlementRecipient);
    if (stellarDest && stellarDest.settlementRecipient) {
      return { network: stellarDest.networkName, token: stellarDest.usdcSymbol, tokenContract: stellarDest.usdcContract, address: null };
    }
    const accountId = await this.publicAccount(uid);
    return { network: 'NEAR', token: 'USDC', tokenContract: this.config.USDC_CONTRACT, address: accountId };
  }

  @Mutation(() => QuoteView)
  @RateLimit('quote')
  @KillSwitch('deposits')
  @AddsMoney()
  async quoteDeposit(@Context('req') req: ObibaRequest, @Args('input') input: StartDepositInput): Promise<QuoteView> {
    const { uid } = identityOf(req);
    const { body, origin, destination, units } = await this.quoteBody(uid, input, true);
    const res = await this.fetchQuote(body);
    const check = checkSignedQuote(res, body, origin, this.config.ONECLICK_QUOTE_PUBLIC_KEY, { dry: true });
    const quoteDeadline = res.quote.deadline ? String(res.quote.deadline) : body.deadline;
    if (!check.ok || !Number.isFinite(Date.parse(quoteDeadline)) || Date.parse(quoteDeadline) <= Date.now()) {
      await this.audit.record({ actor: uid, action: 'deposit.quote', outcome: 'DENIED', requestId: req.requestId, details: { reason: check.ok ? 'quote:deadline' : check.reason, dry: true } });
      throw appError('SERVICE_PAUSED');
    }
    return quoteView(origin.key, { quote: { ...res.quote, deadline: quoteDeadline }, quoteRequest: res.quoteRequest }, units.toString(), {
      sourceSymbol: origin.symbol ?? origin.key.split('_')[0] ?? null,
      sourceDecimals: origin.decimals,
      destinationSymbol: destination.usdcSymbol,
      destinationDecimals: destination.usdcDecimals,
    });
  }

  @Query(() => [DepositOption])
  @Public()
  @RateLimit('checkout_view')
  async checkoutPaymentAssets(): Promise<DepositOption[]> {
    const destination = this.checkoutDestination();
    if (!destination) return [];
    return (await this.currentOrigins()).filter((o) => o.assetId !== destination.routingAssetId).map(toDepositOption);
  }

  @Query(() => CheckoutWalletPayment, { nullable: true })
  @Public()
  @RateLimit('checkout_view')
  async checkoutWalletPayment(@Args('checkoutId') checkoutId: string, @Args('depositId') depositId: string): Promise<CheckoutWalletPayment | null> {
    if (!CHECKOUT_KEY.test(checkoutId) || !DEPOSIT_UUID.test(depositId)) throw appError('BAD_INPUT', 'checkoutId');
    const v = (await this.pool.query<{ v: Record<string, unknown> | null }>('select ops.checkout_wallet_payment($1, $2) as v', [checkoutId, depositId])).rows[0]?.v ?? null;
    return v ? walletPayment(WALLET_STATUS[String(v.status)] ?? 'CONFIRMING', v) : null;
  }

  @Mutation(() => CheckoutWalletPayment)
  @Public()
  @RateLimit('checkout_pay')
  @KillSwitch('deposits')
  async startCheckoutWalletPayment(
    @Context('req') req: ObibaRequest,
    @Args('checkoutId') checkoutId: string,
    @Args('origin') originKey: string,
    @Args('refundAddress') refundAddress: string,
  ): Promise<CheckoutWalletPayment> {
    if (!CHECKOUT_KEY.test(checkoutId)) throw appError('BAD_INPUT', 'checkoutId');
    const actor = req.identity?.uid ?? 'public';
    const origin = typeof originKey === 'string' && originKey.length <= 120 ? await this.resolveOrigin(originKey) : undefined;
    if (!origin) return walletPayment('ASSET_UNSUPPORTED');
    const destination = this.checkoutDestination();
    if (!destination || !destination.routingAssetId || !destination.settlementRecipient) return walletPayment('ROUTE_UNAVAILABLE');
    if (origin.assetId === destination.routingAssetId) return walletPayment('ASSET_UNSUPPORTED');
    const refund = refundAddress.trim();
    if (!validRefundAddress(origin.chain, refund)) return walletPayment('REFUND_ADDRESS_INVALID');
    const terms = (await this.pool.query<{ status: string; usdc: string | null; deposit_id: string | null }>('select * from ops.checkout_wallet_terms($1, $2)', [checkoutId, QUOTE_SECONDS])).rows[0]!;
    if (terms.status === 'IN_PROGRESS' && terms.deposit_id) {
      const live = (await this.pool.query<{ v: Record<string, unknown> | null }>('select ops.checkout_wallet_payment($1, $2) as v', [checkoutId, terms.deposit_id])).rows[0]?.v ?? null;
      return walletPayment('IN_PROGRESS', live);
    }
    if (terms.status !== 'OK' || !terms.usdc) return walletPayment(terms.status);
    const destinationUnits = BigInt(terms.usdc) * 10n ** BigInt(Math.max(destination.usdcDecimals - 6, 0));
    const body: QuoteRequest = {
      dry: false,
      swapType: 'EXACT_OUTPUT',
      slippageTolerance: 100,
      originAsset: origin.assetId,
      depositType: 'ORIGIN_CHAIN',
      ...(origin.depositMode ? { depositMode: origin.depositMode } : {}),
      destinationAsset: destination.routingAssetId,
      amount: destinationUnits.toString(),
      refundTo: refund,
      refundType: 'ORIGIN_CHAIN',
      recipient: destination.settlementRecipient,
      recipientType: 'DESTINATION_CHAIN',
      deadline: new Date(Date.now() + DEADLINE_MS).toISOString(),
    };
    let res;
    try {
      res = await this.oneclick.quote(body);
    } catch (err) {
      const unsupported = err instanceof OneClickError && err.code !== 'ONECLICK_UNAVAILABLE';
      await this.audit.record({ actor, action: 'checkout.wallet_quote', target: checkoutId, outcome: 'DENIED', requestId: req.requestId, details: { reason: unsupported ? 'route' : 'provider' } });
      return walletPayment(unsupported ? 'ASSET_UNSUPPORTED' : 'ROUTE_UNAVAILABLE');
    }
    const check = checkSignedQuote(res, body, origin, this.config.ONECLICK_QUOTE_PUBLIC_KEY);
    const q = res.quote;
    const minOut = String(q.minAmountOut ?? '');
    const amountIn = String(q.amountIn ?? '');
    const minIn = String(q.minAmountIn ?? amountIn);
    const depositAddress = String(q.depositAddress ?? '');
    const deadline = Date.parse(String(q.deadline ?? ''));
    const problem = !check.ok
      ? check.reason
      : !UNITS.test(minOut) || BigInt(minOut) < destinationUnits
        ? 'min_amount_out'
        : !UNITS.test(amountIn) || !UNITS.test(minIn)
          ? 'amount_in'
          : !validRefundAddress(origin.chain, depositAddress)
            ? 'deposit_address'
            : origin.depositMode === 'MEMO' && !q.depositMemo
              ? 'deposit_memo'
              : !Number.isFinite(deadline) || deadline < Date.now() + MIN_DEADLINE_MS
                ? 'deadline'
                : null;
    if (problem) {
      await this.audit.record({ actor, action: 'checkout.wallet_quote', target: checkoutId, outcome: 'DENIED', requestId: req.requestId, details: { reason: `quote:${problem}` } });
      return walletPayment('ROUTE_UNAVAILABLE');
    }
    const fee = await this.fees.decide('BUSINESS_COLLECTION');
    const created = (
      await this.pool.query<{ status: string; deposit_id: string | null }>('select * from ops.create_checkout_deposit($1, $2, $3, $4::jsonb)', [
        checkoutId,
        fee.bps,
        QUOTE_SECONDS,
        JSON.stringify({
          checkout_usdc: terms.usdc,
          origin_asset: origin.key,
          deposit_address: depositAddress,
          deposit_memo: q.depositMemo ? String(q.depositMemo) : '',
          amount_in: amountIn,
          min_amount_out: minOut,
          correlation_id: res.correlationId ?? '',
          quote: res,
          provider: this.config.DEPOSIT_NETWORKS === 'tidepool' ? 'tidepool' : 'oneclick',
          source_network: origin.network,
          source_chain_id: origin.chainId ?? '',
          source_token: origin.token ?? '',
          source_asset: origin.assetId,
          token_decimals: origin.decimals,
          refund_address: refund,
          destination_network: destination.network,
          destination_asset: destination.routingAssetId,
          destination_address: destination.settlementRecipient,
          destination_id: destination.id,
          destination_chain: destination.chain,
          destination_adapter: destination.adapterId,
          destination_usdc_contract: destination.usdcContract || '',
          min_amount_in: minIn,
          expected_amount_out: q.amountOut === undefined || q.amountOut === null ? '' : String(q.amountOut),
          fees: feesOf({ quote: q }),
          deadline: new Date(deadline).toISOString(),
        }),
      ])
    ).rows[0]!;
    await this.audit.record({ actor, action: 'checkout.wallet_start', target: checkoutId, outcome: created.status === 'OK' ? 'ALLOWED' : 'DENIED', requestId: req.requestId, details: { status: created.status, origin: origin.key } });
    if (!created.deposit_id) return walletPayment(created.status);
    const v = (await this.pool.query<{ v: Record<string, unknown> | null }>('select ops.checkout_wallet_payment($1, $2) as v', [checkoutId, created.deposit_id])).rows[0]?.v ?? null;
    return walletPayment(created.status === 'OK' ? 'AWAITING_DEPOSIT' : created.status, v);
  }

  private checkoutDestination(): DestinationPoolDescriptor | null {
    const custody = this.config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS ?? null;
    if (!custody) return null;
    const ctx: AccountDestinationContext = { uid: 'checkout', privacyMode: 'public', nearAccountId: null, stellarSettlementAddress: custody };
    return (
      this.registry
        .discoverDestinations(ctx)
        .find((d) => d.chain === 'stellar' && d.privacyMode === 'public' && !d.requiresShielding && d.eligible && d.settlementRecipient === custody && d.routingAssetId) ?? null
    );
  }

  private async existing(uid: string, requestId: string): Promise<DepositInstructions | null> {
    const r = await withUserTx(this.pool, uid, (c) => c.query<DepositRow>(`${DEPOSIT_SELECT} where d.client_request_id = $1`, [requestId]));
    return r.rows[0] ? toDepositView(r.rows[0], this.config) : null;
  }

  @Mutation(() => DepositInstructions)
  @RateLimit('quote')
  @KillSwitch('deposits')
  @AddsMoney()
  async startDeposit(@Context('req') req: ObibaRequest, @Args('input') input: StartDepositInput): Promise<DepositInstructions> {
    const { uid } = identityOf(req);
    return this.openDeposit(uid, input, req.requestId, null);
  }

  @Query(() => [DepositRecoveryCase])
  async depositRecoveryCases(@Context('req') req: ObibaRequest): Promise<DepositRecoveryCase[]> {
    const { uid } = identityOf(req);
    const rows = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ id: string; deposit_id: string; chain_id: string; token: string; amount: string; reason: string; status: string; tx_hash: string; created_at: Date }>(
        `select id::text, deposit_id::text, chain_id::text, token, amount::text, reason, status, tx_hash, created_at from ops.deposit_recovery_cases
          where uid = $1 and confirmed and status in ('OPEN', 'PROVIDER_REFUNDED') order by created_at desc limit 20`,
        [uid],
      )).rows,
    );
    return rows.map((r) => ({
      id: r.id, depositId: r.deposit_id, chainId: Number(r.chain_id), token: r.token, amount: r.amount, reason: r.reason, status: r.status,
      txHash: r.tx_hash === 'balance' ? null : r.tx_hash, createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  @Mutation(() => StellarTrustlineDraft, { nullable: true })
  @RateLimit('quote')
  @KillSwitch('deposits')
  async prepareStellarRoute(@Context('req') req: ObibaRequest, @Args('id') id: string): Promise<StellarTrustlineDraft | null> {
    const { uid } = identityOf(req);
    return this.withWallets(uid, async (wallets, caller) => {
      const candidate = await wallets.routeCandidate(caller, id);
      if (!candidate) return null;
      const origin = (await this.currentOrigins()).find((o) => o.chain === 'stellar' && (o.symbol === 'XLM' || o.native === true));
      if (!origin) throw appError('SERVICE_PAUSED');
      const now = Math.floor(Date.now() / 1000);
      const reuse = candidate.routeState === 'quoted' && candidate.routeExpiresAt !== null && candidate.routeExpiresAt > now + 180;
      const attempt = candidate.routeState === 'quoted' && !reuse ? candidate.attempt + 1 : candidate.attempt;
      const whole = candidate.units / 10_000_000n;
      const fraction = (candidate.units % 10_000_000n).toString().padStart(7, '0');
      const deposit = await this.openDeposit(
        uid,
        { origin: origin.key, amount: `${whole}.${fraction}`, refundAddress: candidate.account, sourceAddress: candidate.account, clientRequestId: routeRequestId(id, attempt) },
        req.requestId,
        { incoming: id, account: candidate.account },
      );
      if (!deposit.depositMemo || BigInt(deposit.amountIn) !== candidate.units) throw appError('SERVICE_PAUSED');
      return wallets.prepareRoute(caller, { ...candidate, attempt }, {
        depositId: deposit.depositId, address: deposit.depositAddress, memo: deposit.depositMemo, units: candidate.units, expiresAt: Math.floor(Date.parse(deposit.deadline) / 1000),
      });
    });
  }

  @Mutation(() => StellarDeposit)
  @RateLimit('quote')
  async submitStellarRoute(@Context('req') req: ObibaRequest, @Args('id') id: string, @Args('envelope') envelope: string): Promise<StellarDeposit> {
    const { uid } = identityOf(req);
    return this.withWallets(uid, (wallets, caller) => wallets.submitRoute(caller, id, envelope));
  }

  private async withWallets<T>(uid: string, fn: (w: StellarWallets, caller: VerifiedCaller) => Promise<T>): Promise<T> {
    if (!this.privateBalances?.service) throw new GraphQLError('Your wallet is not available right now', { extensions: { code: 'UNAVAILABLE' } });
    const caller: VerifiedCaller = { uid, email: null, emailVerified: true, authTime: Math.floor(Date.now() / 1000) };
    try {
      return await fn(await this.privateBalances.service.wallets(), caller);
    } catch (error) {
      if (error instanceof BusinessError) throw new GraphQLError(error.message, { extensions: { code: error.code } });
      throw error;
    }
  }

  private async isOwnWallet(uid: string, personalAccountId: string): Promise<boolean> {
    if (this.config.NEAR_NETWORK !== 'mainnet') return false;
    const r = await withUserTx(this.pool, uid, (c) =>
      c.query(
        `select 1 from identity.personal_accounts pa join chain.accounts a on a.uid = pa.uid and a.status = 'active' and pa.ledger_ref = 'wallet:' || a.account_id
          where pa.id = $1 and pa.uid = $2 and pa.account_type = 'PUBLIC' and pa.status = 'ACTIVE'`,
        [personalAccountId, uid],
      ),
    );
    return r.rowCount === 1;
  }

  private async openDeposit(uid: string, input: StartDepositInput, auditRequestId: string | undefined, manual: { incoming: string; account: string } | null): Promise<DepositInstructions> {
    const req = { requestId: auditRequestId };
    const requestId = input.clientRequestId ?? null;
    if (requestId !== null && !UUID.test(requestId)) throw appError('BAD_INPUT', 'clientRequestId');
    const businessId = input.businessId ?? null;
    const chosenAccountId = input.personalAccountId ?? null;
    if (businessId !== null && (manual || !BUSINESS_ID.test(businessId))) throw appError('BAD_INPUT', 'businessId');
    if (chosenAccountId !== null && (manual || businessId !== null || !UUID.test(chosenAccountId))) throw appError('BAD_INPUT', 'personalAccountId');
    const personalAccountId = chosenAccountId !== null && (await this.isOwnWallet(uid, chosenAccountId)) ? null : chosenAccountId;
    if (requestId !== null) {
      const prior = await this.existing(uid, requestId);
      if (prior && ((prior.businessId ?? null) !== businessId || (prior.personalAccountId ?? null) !== personalAccountId)) throw appError('CONFLICT');
      if (prior) return prior;
    }
    const { body, origin, destination, units, accountId, refund, source } = await this.quoteBody(uid, input, false);
    if ((businessId !== null || personalAccountId !== null) && !body.customRecipientMsg && (destination.chain !== 'stellar' || destination.requiresShielding || destination.privacyMode !== 'public')) {
      throw appError('BAD_INPUT', 'destinationId');
    }
    const res = await this.fetchQuote(body);
    const check = checkSignedQuote(res, body, origin, this.config.ONECLICK_QUOTE_PUBLIC_KEY);
    if (!check.ok) {
      await this.audit.record({ actor: uid, action: 'deposit.quote', outcome: 'DENIED', requestId: req.requestId, details: { reason: check.reason } });
      throw appError('SERVICE_PAUSED');
    }
    const q = res.quote;
    const minOut = String(q.minAmountOut ?? '');
    const minIn = String(q.minAmountIn ?? units);
    const amountIn = String(q.amountIn ?? units);
    const amountOut = q.amountOut === undefined || q.amountOut === null ? null : String(q.amountOut);
    const depositAddress = String(q.depositAddress ?? '');
    const deadline = Date.parse(String(q.deadline ?? ''));
    const problem = !UNITS.test(minOut)
      ? 'min_amount_out'
      : !UNITS.test(minIn) || !UNITS.test(amountIn)
        ? 'amount_in'
        : amountOut !== null && !UNITS.test(amountOut)
          ? 'amount_out'
          : !validRefundAddress(origin.chain, depositAddress)
            ? 'deposit_address'
            : origin.depositMode === 'MEMO' && !q.depositMemo
              ? 'deposit_memo'
              : !Number.isFinite(deadline) || deadline < Date.now() + MIN_DEADLINE_MS
                ? 'deadline'
                : null;
    if (problem) {
      await this.audit.record({ actor: uid, action: 'deposit.quote', outcome: 'DENIED', requestId: req.requestId, details: { reason: `quote:${problem}` } });
      throw appError('SERVICE_PAUSED');
    }
    const memo = q.depositMemo ? String(q.depositMemo) : null;
    const fees = feesOf({ quote: q });
    try {
      return await withUserTx(this.pool, uid, async (c) => {
        const r = await c.query<{ id: string }>(
          `insert into ops.deposits(uid, account_id, origin_asset, deposit_address, deposit_memo, amount_in, min_amount_out, correlation_id, quote, status,
             provider, privacy_mode, source_network, source_chain_id, source_token, source_asset, source_address, token_decimals, refund_address,
             destination_network, destination_asset, destination_address, destination_id, destination_chain, destination_adapter, destination_usdc_contract,
             privacy_pool_id, route_id, requires_shielding, shielding_status, min_amount_in, expected_amount_out, fees, quote_verified_at, deadline, client_request_id, business_id, personal_account_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'AWAITING_DEPOSIT',
             $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, now(), $33, $34, $35, $36) returning id`,
          [
            uid,
            accountId,
            origin.key,
            depositAddress,
            memo,
            amountIn,
            minOut,
            res.correlationId ?? null,
            JSON.stringify(res),
            this.config.DEPOSIT_NETWORKS === 'tidepool' ? 'tidepool' : 'oneclick',
            destination.privacyMode,
            origin.network,
            origin.chainId ?? null,
            origin.token ?? null,
            origin.assetId,
            source,
            origin.decimals,
            refund,
            destination.network,
            destination.routingAssetId!,
            destination.settlementRecipient!,
            destination.id,
            destination.chain,
            destination.adapterId,
            destination.usdcContract || null,
            destination.poolContract,
            res.correlationId ?? null,
            destination.requiresShielding,
            destination.requiresShielding ? 'PENDING' : 'NOT_REQUIRED',
            minIn,
            amountOut,
            JSON.stringify(fees),
            new Date(deadline).toISOString(),
            requestId,
            businessId,
            personalAccountId,
          ],
        );
        const id = r.rows[0]!.id;
        await c.query(
          "insert into ops.deposit_events(deposit_id, uid, to_status, source, reference, details) values ($1, $2, 'AWAITING_DEPOSIT', 'api', $3, $4)",
          [id, uid, res.correlationId ?? null, JSON.stringify(manual ? { origin_kind: 'manual_wallet_deposit', incoming_op: manual.incoming, wallet: manual.account } : { origin_kind: 'user_started' })],
        );
        await this.audit.record({ actor: uid, action: manual ? 'deposit.start_manual' : 'deposit.start', target: id, outcome: 'ALLOWED', requestId: req.requestId }, c);
        const view = await c.query<DepositRow>(`${DEPOSIT_SELECT} where d.id = $1`, [id]);
        return toDepositView(view.rows[0]!, this.config, origin);
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        const prior = requestId !== null ? await this.existing(uid, requestId) : null;
        if (prior && (prior.businessId ?? null) === businessId && (prior.personalAccountId ?? null) === personalAccountId) return prior;
        throw appError('CONFLICT');
      }
      if ((err as { code?: string }).code === '42501') throw appError(personalAccountId !== null ? 'BAD_INPUT' : 'FORBIDDEN', personalAccountId !== null ? 'personalAccountId' : undefined);
      throw err;
    }
  }

  private async syncLiveDeposit(uid: string, row: DepositRow): Promise<DepositRow> {
    if (row.provider === 'starknet_direct') return row;
    if (!ACTIVE_SYNC_STATES.has(row.status)) return row;
    try {
      const st = await this.oneclick.status(row.deposit_address, row.deposit_memo);
      const originHashes = (st.swapDetails?.originChainTxHashes ?? []).map((x) => x.hash).filter(Boolean);
      const destEntries = st.swapDetails?.destinationChainTxHashes ?? [];
      const destChain = row.destination_chain ?? (row.destination_network?.startsWith('stellar') ? 'stellar' : 'near');
      const allDestHashes = destEntries.map((x) => x.hash).filter(Boolean);
      const stellarDestHash = allDestHashes.find((h) => /^[0-9a-fA-F]{64}$/.test(h)) ?? null;
      const pickedDestHash = destChain === 'stellar' ? stellarDestHash : (allDestHashes[0] ?? null);

      let nextStatus = row.status;
      let shieldingStatus = row.shielding_status ?? (row.requires_shielding ? 'PENDING' : 'NOT_REQUIRED');
      let shieldingError = row.shielding_error ?? null;
      let actualSettled = row.actual_settled_amount ?? null;

      switch (st.status) {
        case 'KNOWN_DEPOSIT_TX':
          if (row.status === 'AWAITING_DEPOSIT') nextStatus = 'DETECTED';
          break;
        case 'PROCESSING':
          if (row.status === 'AWAITING_DEPOSIT' || row.status === 'DETECTED') nextStatus = 'CONVERTING';
          break;
        case 'INCOMPLETE_DEPOSIT':
          nextStatus = 'INCOMPLETE';
          break;
        case 'REFUNDED':
          nextStatus = 'REFUNDED';
          break;
        case 'FAILED':
          nextStatus = 'REVIEW_REQUIRED';
          break;
        case 'SUCCESS':
          if (destChain === 'stellar' && pickedDestHash) {
            const ctx = await this.accountContext(uid);
            const destId = row.destination_id ?? `${row.destination_network ?? 'stellar-testnet'}:usdc:${row.privacy_mode ?? 'public'}`;
            try {
              const { adapter, destination } = this.registry.resolveDestination(ctx, destId);
              const verified = await adapter.verifyDestinationSettlement({
                destination,
                txHash: pickedDestHash,
                recipient: row.destination_address ?? destination.settlementRecipient ?? '',
                minAmount: BigInt(row.min_amount_out),
              });
              if (verified.verified) {
                actualSettled = verified.settledAmount;
                if (!row.requires_shielding && (row.privacy_mode ?? 'public') === 'public') {
                  await withUserTx(this.pool, uid, async (c) => {
                    await c.query(
                      'select * from ops.credit_verified_stellar_public_deposit($1, $2, $3::numeric, $4::bigint, $5, $6)',
                      [
                        row.id,
                        verified.txHash,
                        verified.settledAmount,
                        verified.blockOrLedger,
                        verified.recipient,
                        destination.usdcContract || destination.usdcSymbol,
                      ],
                    );
                  });
                  const refreshed = await withUserTx(this.pool, uid, (c) =>
                    c.query<DepositRow>(`${DEPOSIT_SELECT} where d.id = $1`, [row.id]),
                  );
                  return refreshed.rows[0] ?? row;
                }
                if (row.requires_shielding) {
                  nextStatus = 'SHIELDING_PENDING';
                  shieldingStatus = 'PENDING';
                  shieldingError = null;
                } else {
                  nextStatus = 'DESTINATION_SETTLEMENT_CONFIRMED';
                }
              } else if (!verified.retryable) {
                nextStatus = 'REVIEW_REQUIRED';
              } else {
                nextStatus = 'VERIFYING_SETTLEMENT';
              }
            } catch {
              nextStatus = 'VERIFYING_SETTLEMENT';
            }
          } else if (destChain === 'stellar') {
            nextStatus = 'VERIFYING_SETTLEMENT';
          } else if (row.status === 'AWAITING_DEPOSIT' || row.status === 'DETECTED') {
            nextStatus = 'CONVERTING';
          }
          break;
        default:
          break;
      }
      if (destChain === 'near' && (nextStatus === 'REFUNDED' || nextStatus === 'REVIEW_REQUIRED')) nextStatus = row.status;

      const txHashes = {
        origin: originHashes.length ? originHashes : hashes(row.tx_hashes?.origin),
        near: destChain === 'stellar' ? (stellarDestHash ? [stellarDestHash] : hashes(row.tx_hashes?.near)) : (allDestHashes.length ? allDestHashes : hashes(row.tx_hashes?.near)),
      };

      const known = hashes(row.tx_hashes?.origin).join() === txHashes.origin.join() && hashes(row.tx_hashes?.near).join() === txHashes.near.join();
      if (destChain === 'near' && nextStatus === row.status && known) return row;

      const updated = await withUserTx(this.pool, uid, async (c) => {
        await c.query(
          `update ops.deposits
             set status = $2,
                 provider_status = $3,
                 tx_hashes = $4,
                 destination_tx_hash = coalesce($5, destination_tx_hash),
                 actual_settled_amount = coalesce($6, actual_settled_amount),
                 shielding_status = $7,
                 shielding_error = $8,
                 shielding_next_at = case when $2 = 'SHIELDING_PENDING' then coalesce(shielding_next_at, now()) else shielding_next_at end,
                 updated_at = now()
           where id = $1 and status = $9`,
          [row.id, nextStatus, st.status, JSON.stringify(txHashes), pickedDestHash, actualSettled, shieldingStatus, shieldingError, row.status],
        );
        if (nextStatus !== row.status) {
          await c.query(
            "insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference) values ($1, $2, $3, $4, 'provider', $5)",
            [row.id, uid, row.status, nextStatus, pickedDestHash],
          );
        }
        return (await c.query<DepositRow>(`${DEPOSIT_SELECT} where d.id = $1`, [row.id])).rows[0]!;
      });
      return updated;
    } catch {
      return row;
    }
  }

  @Query(() => DepositInstructions, { nullable: true })
  async deposit(@Context('req') req: ObibaRequest, @Args('id') id: string): Promise<DepositInstructions | null> {
    const { uid } = identityOf(req);
    if (!/^[0-9a-f-]{36}$/.test(id) && !isHexId(id)) throw appError('BAD_INPUT', 'id');
    const r = await withUserTx(this.pool, uid, (c) => c.query<DepositRow>(`${DEPOSIT_SELECT} where d.id = $1`, [id]));
    const row = r.rows[0];
    if (!row) return null;
    const synced = await this.syncLiveDeposit(uid, row);
    const origin = await this.resolveOrigin(synced.origin_asset);
    return toDepositView(synced, this.config, origin);
  }

  @Mutation(() => DepositInstructions)
  @RateLimit('money', 'money_daily')
  @KillSwitch('deposits')
  @AddsMoney()
  async startBusinessStarknetDeposit(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('amount') rawAmount: string,
    @Args('senderAddress') senderAddress: string,
    @Args('clientRequestId', { type: () => String, nullable: true }) clientRequestId: string | null,
  ): Promise<DepositInstructions> {
    const { uid } = identityOf(req);
    if (!BUSINESS_ID.test(businessId)) throw appError('BAD_INPUT', 'businessId');
    if (clientRequestId !== null && !UUID.test(clientRequestId)) throw appError('BAD_INPUT', 'clientRequestId');
    if (!this.starknet?.enabled || !this.starknet.config) throw appError('SERVICE_PAUSED');
    const s = this.starknet.requireEnabled();
    const units = amount(rawAmount, s.config.asset.decimals, MAX_UNITS * 10n ** BigInt(s.config.asset.decimals));
    const trimmedSender = senderAddress?.trim() ?? '';
    if (!trimmedSender || !/^0x[0-9a-fA-F]{1,64}$/.test(trimmedSender)) {
      throw appError('BAD_INPUT', 'senderAddress');
    }
    const normalizedSender = normalizeHex(trimmedSender);
    if (!normalizedSender || normalizedSender === '0x0') {
      throw appError('BAD_INPUT', 'senderAddress');
    }
    if (clientRequestId !== null) {
      const prior = await this.existing(uid, clientRequestId);
      if (prior && (prior.businessId ?? null) !== businessId) throw appError('CONFLICT');
      if (prior) return prior;
    }
    const net = this.config.NEAR_NETWORK === 'mainnet' ? 'starknet' : 'starknet-sepolia';
    const usdcContract = normalizeHex(s.config.asset.address);
    const custody = await withUserTx(this.pool, uid, async (c) => {
      const allowed = (await c.query<{ ok: boolean }>("select ops.business_can($1, $2, 'treasury.manage') as ok", [businessId, uid])).rows[0]?.ok === true;
      if (!allowed) throw appError('FORBIDDEN', 'businessId');
      const raw = this.config.STARKNET_FUNDER_ADDRESS
        ?? (await c.query<{ account: string }>('select account from ops.starknet_funder_status where id = 1')).rows[0]?.account
        ?? null;
      if (!raw) throw appError('SERVICE_PAUSED');
      const destAddr = normalizeHex(raw);
      if (hexEquals(normalizedSender, destAddr)) throw appError('BAD_INPUT', 'senderAddress');
      const ownAccount = await c.query<{ ok: number }>(
        'select 1 as ok from starknet.accounts where smart_account_address = $1 limit 1',
        [normalizedSender],
      );
      if (ownAccount.rows.length > 0) throw appError('BAD_INPUT', 'senderAddress');
      return destAddr;
    });
    const openedBlock = await s.chain.getBlockNumber().catch(() => null);
    if (openedBlock === null || !Number.isSafeInteger(openedBlock) || openedBlock <= 0) {
      throw appError('SERVICE_PAUSED');
    }
    const depositId = randomUUID();
    const deadlineMs = Date.now() + DEADLINE_MS;
    const expiresAtUnix = Math.floor(deadlineMs / 1000);
    const deadline = new Date(deadlineMs).toISOString();
    const claimTypedData = buildBusinessDepositClaimTypedData({
      chainId: s.config.chainId,
      depositId,
      businessId,
      senderAddress: normalizedSender,
      recipientAddress: custody,
      assetAddress: usdcContract,
      expectedAmountUnits: units.toString(),
      expiresAtUnix,
    });
    const row = await withUserTx(this.pool, uid, async (c) => {
      await c.query(
        `insert into ops.deposits(
           id, uid, account_id, origin_asset, deposit_address, deposit_memo, amount_in, min_amount_out, correlation_id, quote, status,
           provider, privacy_mode, source_network, source_chain_id, source_token, source_asset, source_address, token_decimals, refund_address,
           destination_network, destination_asset, destination_address, destination_id, destination_chain, destination_adapter, destination_usdc_contract,
           requires_shielding, shielding_status, min_amount_in, expected_amount_out, fees, quote_verified_at, deadline, client_request_id, business_id, opened_block_height
         ) values (
           $1, $2, null, $3, $4, null, $5::text, $5::text::numeric, null, $6::jsonb, 'AWAITING_DEPOSIT',
           'starknet_direct', 'public', $7, null, $8, $9, $10, $11, $10,
           $7, $9, $4, $12, 'starknet', 'starknet_direct', $8,
           false, 'NOT_REQUIRED', $5::text::numeric, $5::text::numeric, '{"appFeeBps":0}'::jsonb, now(), $13, $14, $15, $16
         )`,
        [
          depositId,
          uid,
          'USDC_STARKNET',
          custody,
          units.toString(),
          JSON.stringify({ direct: true, startBlock: openedBlock, expiresAtUnix, chainId: s.config.chainId, network: net, usdcContract, claimTypedData }),
          net,
          usdcContract,
          `USDC:${usdcContract}`,
          normalizedSender,
          s.config.asset.decimals,
          `${net}:usdc:public`,
          deadline,
          clientRequestId,
          businessId,
          openedBlock,
        ],
      );
      await c.query(
        "insert into ops.deposit_events(deposit_id, uid, to_status, source, reference, details) values ($1, $2, 'AWAITING_DEPOSIT', 'api', null, $3)",
        [depositId, uid, JSON.stringify({ origin_kind: 'starknet_direct_business', business_id: businessId, opened_block_height: openedBlock, sender: normalizedSender })],
      );
      await this.audit.record({ actor: uid, action: 'deposit.start_starknet_business', target: depositId, outcome: 'ALLOWED', requestId: req.requestId }, c);
      return (await c.query<DepositRow>(`${DEPOSIT_SELECT} where d.id = $1`, [depositId])).rows[0]!;
    });
    return toDepositView(row, this.config, undefined);
  }

  @Mutation(() => DepositInstructions)
  @RateLimit('money', 'money_daily')
  @KillSwitch('deposits')
  @AddsMoney()
  async startBusinessAddressDeposit(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('amount') rawAmount: string,
    @Args('clientRequestId', { type: () => ID }) clientRequestId: string,
  ): Promise<DepositInstructions> {
    const { uid } = identityOf(req);
    if (!BUSINESS_ID.test(businessId)) throw appError('BAD_INPUT', 'businessId');
    if (!UUID.test(clientRequestId)) throw appError('BAD_INPUT', 'clientRequestId');
    if (!/^\d{1,9}(\.\d{1,2})?$/.test(rawAmount.trim())) throw appError('BAD_INPUT', 'amount');
    if (!this.starknet?.enabled || !this.starknet.config) throw appError('SERVICE_PAUSED');
    const s = this.starknet.requireEnabled();
    const base = amount(rawAmount.trim(), s.config.asset.decimals, MAX_UNITS * 10n ** BigInt(s.config.asset.decimals));
    const prior = await this.existing(uid, clientRequestId);
    if (prior && (prior.businessId ?? null) !== businessId) throw appError('CONFLICT');
    if (prior) return prior;
    const net = this.config.NEAR_NETWORK === 'mainnet' ? 'starknet' : 'starknet-sepolia';
    const usdcContract = normalizeHex(s.config.asset.address);
    const openedBlock = await s.chain.getBlockNumber().catch(() => null);
    if (openedBlock === null || !Number.isSafeInteger(openedBlock) || openedBlock <= 0) throw appError('SERVICE_PAUSED');
    const depositId = randomUUID();
    const deadline = new Date(Date.now() + EXACT_DEADLINE_MS).toISOString();
    const row = await withUserTx(this.pool, uid, async (c) => {
      const allowed = (await c.query<{ ok: boolean }>("select ops.business_can($1, $2, 'treasury.manage') as ok", [businessId, uid])).rows[0]?.ok === true;
      if (!allowed) throw appError('FORBIDDEN', 'businessId');
      const live = (await c.query<{ ok: boolean }>('select ops.deposit_route_live($1, $2) as ok', [businessDepositScanner(s.config.chainId), DEPOSIT_WATCH_SECONDS])).rows[0]?.ok === true;
      const raw = (await c.query<{ account: string }>('select account from ops.starknet_funder_status where id = 1')).rows[0]?.account ?? null;
      if (!live || !raw) throw appError('SERVICE_PAUSED');
      const custody = normalizeHex(raw);
      const units = (await c.query<{ units: string | null }>('select ops.reserve_exact_deposit_units($1, $2::numeric)::text as units', [businessId, base.toString()])).rows[0]?.units;
      if (!units) throw appError('RATE_LIMITED');
      await c.query(
        `insert into ops.deposits(
           id, uid, account_id, origin_asset, deposit_address, deposit_memo, amount_in, min_amount_out, correlation_id, quote, status,
           provider, claim_mode, privacy_mode, source_network, source_token, source_asset, token_decimals,
           destination_network, destination_asset, destination_address, destination_id, destination_chain, destination_adapter, destination_usdc_contract,
           requires_shielding, shielding_status, min_amount_in, expected_amount_out, fees, quote_verified_at, deadline, client_request_id, business_id, opened_block_height
         ) values (
           $1, $2, null, 'USDC_STARKNET', $3, null, $4::text, $4::text::numeric, null, $5::jsonb, 'AWAITING_DEPOSIT',
           'starknet_direct', 'EXACT_AMOUNT', 'public', $6, $7, $8, $9,
           $6, $8, $3, $10, 'starknet', 'starknet_direct', $7,
           false, 'NOT_REQUIRED', $4::text::numeric, $4::text::numeric, '{"appFeeBps":0}'::jsonb, now(), $11, $12, $13, $14
         )`,
        [depositId, uid, custody, units, JSON.stringify({ direct: true, exactAmount: true, startBlock: openedBlock, chainId: s.config.chainId, network: net, usdcContract }),
          net, usdcContract, `USDC:${usdcContract}`, s.config.asset.decimals, `${net}:usdc:public`, deadline, clientRequestId, businessId, openedBlock],
      );
      await c.query(
        "insert into ops.deposit_events(deposit_id, uid, to_status, source, reference, details) values ($1, $2, 'AWAITING_DEPOSIT', 'api', null, $3)",
        [depositId, uid, JSON.stringify({ origin_kind: 'starknet_exact_business', business_id: businessId, opened_block_height: openedBlock })],
      );
      await this.audit.record({ actor: uid, action: 'deposit.start_address_business', target: depositId, outcome: 'ALLOWED', requestId: req.requestId }, c);
      return (await c.query<DepositRow>(`${DEPOSIT_SELECT} where d.id = $1`, [depositId])).rows[0]!;
    });
    return toDepositView(row, this.config, undefined);
  }

  @Mutation(() => DepositInstructions)
  @RateLimit('quote')
  async confirmBusinessStarknetDeposit(
    @Context('req') req: ObibaRequest,
    @Args('depositId', { type: () => ID }) depositId: string,
    @Args('txHash') rawTxHash: string,
    @Args('signature', { type: () => [String] }) rawSignature: string[],
  ): Promise<DepositInstructions> {
    const { uid } = identityOf(req);
    if (!UUID.test(depositId)) throw appError('BAD_INPUT', 'depositId');
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(rawTxHash.trim())) throw appError('BAD_INPUT', 'txHash');
    const txHash = normalizeHex(rawTxHash.trim());
    if (txHash.length < 34) throw appError('BAD_INPUT', 'txHash');
    const signature = normalizeClaimSignature(rawSignature);
    if (!signature) throw appError('BAD_INPUT', 'signature');
    if (!this.starknet?.enabled || !this.starknet.config) throw appError('SERVICE_PAUSED');
    const s = this.starknet.requireEnabled();
    const found = await withUserTx(this.pool, uid, async (c) => {
      const row = (await c.query<DepositRow>(`${DEPOSIT_SELECT} where d.id = $1`, [depositId])).rows[0];
      if (!row || !row.business_id || row.provider !== 'starknet_direct') throw appError('NOT_FOUND', 'depositId');
      const allowed = (await c.query<{ ok: boolean }>("select ops.business_can($1, $2, 'treasury.manage') as ok", [row.business_id, uid])).rows[0]?.ok === true;
      if (!allowed) throw appError('FORBIDDEN', 'businessId');
      return row;
    });
    if (found.status === 'CREDITED') return toDepositView(found, this.config, undefined);
    if (found.status !== 'AWAITING_DEPOSIT' && found.status !== 'VERIFYING_SETTLEMENT') throw appError('CONFLICT');
    if (found.deadline && new Date(found.deadline).getTime() < Date.now()) throw appError('EXPIRED');
    const q = (found.quote ?? {}) as { expiresAtUnix?: number; chainId?: string; usdcContract?: string };
    const expiresAtUnix = Number(q.expiresAtUnix ?? (found.deadline ? Math.floor(new Date(found.deadline).getTime() / 1000) : 0));
    if (!found.source_address || !expiresAtUnix) throw appError('BAD_INPUT', 'depositId');
    const sigOk = await verifyBusinessDepositSignature(
      s.chain,
      {
        chainId: q.chainId ?? s.config.chainId,
        depositId: found.id,
        businessId: found.business_id!,
        senderAddress: found.source_address,
        recipientAddress: found.destination_address ?? found.deposit_address,
        assetAddress: q.usdcContract ?? s.config.asset.address,
        expectedAmountUnits: found.expected_amount_out ?? found.min_amount_out,
        expiresAtUnix,
      },
      signature,
    ).catch(() => {
      throw appError('SERVICE_PAUSED');
    });
    if (!sigOk) throw appError('BAD_INPUT', 'signature');
    const updated = await withUserTx(this.pool, uid, async (c) => {
      await c.query(
        `update ops.deposits
            set destination_tx_hash = $2,
                sender_claim_signature = $3,
                status = case when status = 'AWAITING_DEPOSIT' then 'VERIFYING_SETTLEMENT' else status end,
                updated_at = now()
          where id = $1 and status in ('AWAITING_DEPOSIT', 'VERIFYING_SETTLEMENT')`,
        [depositId, txHash, signature],
      );
      await c.query(
        "insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details) values ($1, $2, $3, 'VERIFYING_SETTLEMENT', 'api', $4, $5)",
        [depositId, uid, found.status, txHash, JSON.stringify({ business_id: found.business_id, sender: found.source_address })],
      );
      await this.audit.record({ actor: uid, action: 'deposit.confirm_starknet_business', target: depositId, outcome: 'ALLOWED', requestId: req.requestId }, c);
      return (await c.query<DepositRow>(`${DEPOSIT_SELECT} where d.id = $1`, [depositId])).rows[0]!;
    });
    return toDepositView(updated, this.config, undefined);
  }

  @Query(() => [DepositInstructions])
  async deposits(
    @Context('req') req: ObibaRequest,
    @Args('first', { type: () => Int, defaultValue: 20 }) first: number,
    @Args('businessId', { type: () => String, nullable: true }) businessId: string | null,
  ): Promise<DepositInstructions[]> {
    const { uid } = identityOf(req);
    if (!Number.isInteger(first) || first < 1 || first > 50) throw appError('BAD_INPUT', 'first');
    if (businessId != null && !BUSINESS_ID.test(businessId)) throw appError('BAD_INPUT', 'businessId');
    const r = await withUserTx(this.pool, uid, async (c) => {
      if (businessId != null) {
        const allowed = (await c.query<{ ok: boolean }>("select ops.business_can($1, $2, 'business.view') as ok", [businessId, uid])).rows[0]?.ok === true;
        if (!allowed) throw appError('FORBIDDEN', 'businessId');
      }
      return c.query<DepositRow>(`${DEPOSIT_SELECT} where d.business_id is not distinct from $2 order by d.created_at desc limit $1`, [first, businessId ?? null]);
    });
    const all = await this.currentOrigins();
    const byKey = new Map(all.map((o) => [o.key, o]));
    return r.rows.map((d) => toDepositView(d, this.config, byKey.get(d.origin_asset)));
  }

  @Mutation(() => DepositInstructions)
  @RateLimit('quote')
  async retryDepositShielding(@Context('req') req: ObibaRequest, @Args('depositId', { type: () => ID }) depositId: string): Promise<DepositInstructions> {
    const { uid } = identityOf(req);
    if (!UUID.test(depositId)) throw appError('BAD_INPUT', 'depositId');
    const row = await withUserTx(this.pool, uid, async (c) => {
      const status = (await c.query<{ s: string }>('select ops.request_shield_retry($1) as s', [depositId])).rows[0]!.s;
      if (status === 'NOT_FOUND') throw appError('NOT_FOUND');
      if (status === 'CONFLICT') throw appError('CONFLICT');
      await this.audit.record({ actor: uid, action: 'deposit.shield_retry', target: depositId, outcome: 'ALLOWED', requestId: req.requestId, details: { status } }, c);
      return (await c.query<DepositRow>(`${DEPOSIT_SELECT} where d.id = $1`, [depositId])).rows[0]!;
    });

    const origin = await this.resolveOrigin(row.origin_asset);
    return toDepositView(row, this.config, origin);
  }

  @Query(() => [DepositEvent])
  async depositHistory(@Context('req') req: ObibaRequest, @Args('id') id: string): Promise<DepositEvent[]> {
    const { uid } = identityOf(req);
    if (!UUID.test(id)) throw appError('BAD_INPUT', 'id');
    const r = await withUserTx(this.pool, uid, (c) =>
      c.query<{ from_status: string | null; to_status: string; source: string; at: Date }>(
        "select from_status, to_status, source, at from ops.deposit_events where deposit_id = $1 and source <> 'reconciler' order by id limit 100",
        [id],
      ),
    );
    return r.rows.map((e) => ({ fromStatus: e.from_status, toStatus: e.to_status, source: e.source === 'source_chain' ? 'network' : e.source === 'provider' ? 'routing' : e.source, at: new Date(e.at).toISOString() }));
  }
}
