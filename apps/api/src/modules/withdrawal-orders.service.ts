import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import type { Pool, PoolClient } from 'pg';
import { withUserTx } from '@obiba/db';
import { USDC_DECIMALS, killSwitchKey } from '@obiba/domain';
import {
  OneClickClient, OneClickRoutingProvider, TidepoolCatalog, chooseRoute, computeExchangeRate, normalizeStarknetAddress, rescaleUnits, routeLimits,
  routedAssets, validRefundAddress, withdrawalNetworks,
  type DestinationAsset, type PayoutRail, type SavingsAccountDescriptor, type SavingsContext, type WithdrawalAsset, type WithdrawalExecution,
  type WithdrawalNetwork, type WithdrawalProblem, type WithdrawalSource,
} from '@obiba/intents';
import { deriveOnchainOpId, networkDrawAuthorization } from '@obiba/starknet-service';
import { APP_CONFIG, type AppConfig } from '../config';
import { PG_POOL, PRIVATE_BALANCES, REDIS } from '../infra/tokens';
import { ONECLICK } from './deposits.resolver';
import { withdrawalRoom } from './personal-money.resolver';
import type { PrivateBalances } from './private-balance.resolver';
import { SavingsProviders } from './savings.resolver';
import { STELLAR_SAVINGS_PROVIDER_ID } from './savings/stellar.provider';
import { STRK20_SAVINGS_PROVIDER_ID } from './savings/strk20.provider';
import { StarknetBackendService } from './starknet.service';
import { withdrawalDestinations } from './withdrawals.resolver';

export const VERIFIABLE_NETWORKS_KEY = 'withdrawals:verifiable-networks';
export const PLAN_TTL_SECONDS = 90;
const TRANSFER_WINDOW_SECONDS = 600;
const SLIPPAGE_BPS = 100;
const STARKNET_USDC_KEY = 'USDC_STARKNET_DIRECT';
const STELLAR_USDC_KEY = 'USDC_STELLAR_DIRECT';
const ETA_SECONDS: Record<WithdrawalExecution, number> = { ACCOUNT_TRANSFER: 45, LEDGER_PAYOUT: 45, SAVINGS_DIRECT: 90, SAVINGS_ROUTED: 135 };

export interface WithdrawalPlanInput {
  sourceKind: 'PUBLIC' | 'SAVINGS';
  sourceAccountId: string | null;
  providerId: string | null;
  assetKey: string;
  recipient: string;
  memo: string | null;
  amount: string;
}

export interface StoredPlan {
  planId: string;
  uid: string;
  sourceKind: 'PUBLIC' | 'SAVINGS';
  sourceAccountId: string;
  providerId: string | null;
  execution: WithdrawalExecution;
  payoutRail: string | null;
  sourceNetwork: string;
  amount: string;
  asset: WithdrawalAsset;
  recipient: string;
  memo: string | null;
  custodyAddress: string | null;
  expectedOut: string;
  minOut: string;
  expiresAt: string;
  held: boolean;
  transfer: { accountId: string; accountAddress: string; credentialId: string; nonce: string; expires: number } | null;
}

export interface WithdrawalPlan {
  problem: WithdrawalProblem | null;
  minUnits: string | null;
  maxUnits: string | null;
  stored: StoredPlan | null;
  sameAsset: boolean;
  rate: string | null;
  providerFeeUsd: string | null;
  etaSeconds: number | null;
}

interface SourceState {
  source: WithdrawalSource;
  sourceAccountId: string;
  transfer: { accountId: string; accountAddress: string; credentialId: string } | null;
  rails: PayoutRail[];
}

interface FloatState {
  savingsIssuer: string | null;
  stellarAsset: string | null;
  stellarFunder: string | null;
  starknetFunder: string | null;
  rails: PayoutRail[];
  ownStarknet: (ledger: bigint, drawable: bigint) => PayoutRail | null;
}

type Room = { enabled: boolean; min_units: string; max_units: string; daily_left: string; liquidity_left: string };
const least = (a: bigint, b: bigint) => (a < b ? a : b);

export function approvedByPasskey(plan: Pick<StoredPlan, 'execution' | 'providerId'>): boolean {
  return plan.execution === 'LEDGER_PAYOUT' || plan.execution === 'SAVINGS_ROUTED' ||
    (plan.execution === 'SAVINGS_DIRECT' && plan.providerId !== STRK20_SAVINGS_PROVIDER_ID);
}

@Injectable()
export class WithdrawalOrders {
  private readonly staticDestinations: DestinationAsset[];
  private readonly catalog: TidepoolCatalog | null;
  private readonly router: OneClickRoutingProvider;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ONECLICK) oneclick: OneClickClient,
    private readonly starknet: StarknetBackendService,
    private readonly savings: SavingsProviders,
    @Inject(PRIVATE_BALANCES) private readonly balances: PrivateBalances,
  ) {
    const isTestnet = config.NEAR_NETWORK !== 'mainnet';
    this.staticDestinations = withdrawalDestinations(config);
    this.catalog = config.DEPOSIT_NETWORKS === 'tidepool' && !config.WITHDRAW_DESTINATIONS
      ? new TidepoolCatalog(oneclick, {
          destinationAssetId: config.STELLAR_ROUTING_USDC_ASSET ?? '__none__', isTestnet, fallbackOrigins: [], fallbackDestinations: [],
        })
      : null;
    this.router = new OneClickRoutingProvider(oneclick, {
      isTestnet, quotePublicKey: config.ONECLICK_QUOTE_PUBLIC_KEY, appFeeBps: config.ONECLICK_APP_FEE_BPS, feeRecipient: config.ONECLICK_FEE_RECIPIENT,
    });
  }

  private mainnet(): boolean {
    return this.config.NEAR_NETWORK === 'mainnet';
  }

  private starknetAsset(): WithdrawalAsset | null {
    const token = this.starknet.config?.asset.address ?? this.config.STARKNET_USDC_CONTRACT ?? null;
    if (!token) return null;
    return {
      key: STARKNET_USDC_KEY, symbol: 'USDC', decimals: USDC_DECIMALS, chain: 'starknet', network: this.mainnet() ? 'starknet' : 'starknet-sepolia',
      networkName: this.mainnet() ? 'Starknet' : 'Starknet Sepolia', assetId: null, token, issuer: null, native: false, confirmations: 1,
    };
  }

  private stellarAsset(issuer: string | null): WithdrawalAsset | null {
    if (!issuer) return null;
    return {
      key: STELLAR_USDC_KEY, symbol: 'USDC', decimals: 7, chain: 'stellar', network: this.mainnet() ? 'stellar-mainnet' : 'stellar-testnet',
      networkName: this.mainnet() ? 'Stellar' : 'Stellar Testnet', assetId: null, token: null, issuer, native: false, confirmations: 1,
    };
  }

  private async savingsIssuer(): Promise<string | null> {
    return (await this.balances.service?.wallets().catch(() => null))?.asset.issuer ?? null;
  }

  private async paused(): Promise<{ all: boolean; stellar: boolean }> {
    try {
      const [all, stellar] = await Promise.all([this.redis.exists(killSwitchKey('withdrawals')), this.redis.exists(killSwitchKey('stellar_withdrawals'))]);
      return { all: all > 0, stellar: stellar > 0 };
    } catch {
      return { all: true, stellar: true };
    }
  }

  private async verifiable(): Promise<Set<string>> {
    try {
      const raw = await this.redis.get(VERIFIABLE_NETWORKS_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === 'string') : []);
    } catch {
      return new Set();
    }
  }

  private async floats(c: PoolClient): Promise<FloatState> {
    const paused = await this.paused();
    const direct = (await c.query<Room>("select * from ops.stellar_withdrawal_room('direct')")).rows[0]!;
    const routed = (await c.query<Room>("select * from ops.stellar_withdrawal_room('intents')")).rows[0]!;
    const starknet = (await c.query<Room>('select * from ops.starknet_withdrawal_room()')).rows[0]!;
    const stellarFunder = (await c.query<{ account: string; asset: string; route_asset: string | null }>(
      'select account, asset, route_asset from ops.stellar_funder_status where id = 1')).rows[0] ?? null;
    const starknetFunder = (await c.query<{ account: string }>('select account from ops.starknet_funder_status where id = 1')).rows[0] ?? null;
    const rail = (id: PayoutRail['id'], room: Room, live: boolean, settles: PayoutRail['settles'], left?: bigint): PayoutRail => ({
      id, enabled: room.enabled && live && !paused.all, minUnits: BigInt(room.min_units), maxUnits: BigInt(room.max_units),
      roomUnits: left ?? least(BigInt(room.daily_left), BigInt(room.liquidity_left)), settles,
    });
    const starknetRail = (left?: bigint) => rail('starknet_direct', starknet, starknetFunder !== null, (a) => a.key === STARKNET_USDC_KEY, left);
    return {
      stellarAsset: stellarFunder?.asset.split(':')[1] ?? null,
      savingsIssuer: await this.savingsIssuer(),
      stellarFunder: stellarFunder?.account ?? null,
      starknetFunder: starknetFunder?.account ?? null,
      rails: [
        starknetRail(),
        rail('direct', direct, stellarFunder !== null && !paused.stellar, (a) => a.key === STELLAR_USDC_KEY),
        rail('intents', routed, Boolean(stellarFunder?.route_asset && this.config.STELLAR_ROUTING_USDC_ASSET) && !paused.stellar, (a) => a.assetId !== null),
      ],
      ownStarknet: (ledger, drawable) => starknetRail(BigInt(withdrawalRoom({
        dailyLeft: starknet.daily_left, liquidity: starknet.liquidity_left, ledger: ledger.toString(), drawable: drawable.toString(),
      }))),
    };
  }

  private async networks(float: FloatState): Promise<WithdrawalNetwork[]> {
    const [destinations, verifiable] = await Promise.all([
      this.catalog ? this.catalog.destinations().catch(() => []) : Promise.resolve(this.staticDestinations), this.verifiable(),
    ]);
    const direct = [this.starknetAsset(), this.stellarAsset(float.stellarAsset ?? float.savingsIssuer)].filter((a): a is WithdrawalAsset => a !== null);
    const routed = routedAssets(destinations, verifiable).filter((a) => a.assetId !== this.config.STELLAR_ROUTING_USDC_ASSET);
    return withdrawalNetworks(direct, routed);
  }

  private async publicState(c: PoolClient, float: FloatState, accountId: string | null): Promise<SourceState | null> {
    const row = (await c.query<{ id: string; available: string; drawable: string; main: boolean }>(
      `select p.id, p.slot = 1 as main, b.available::text as available, case when p.slot = 1 then f.drawable_units else '0' end as drawable
         from identity.personal_accounts p
         join ledger.personal_account_balances_for_user() b on b.personal_account_id = p.id
        cross join ops.network_funds() f
        where p.uid = ops.current_uid() and p.account_type = 'PUBLIC' and p.status = 'ACTIVE' and p.asset = 'USDC'
          and p.ledger_ref is not null and left(p.ledger_ref, 7) <> 'wallet:' and ($1::uuid is null or p.id = $1::uuid)
        order by p.slot limit 1`, [accountId])).rows[0];
    if (!row) return null;
    const own = this.starknet.enabled && row.main
      ? (await c.query<{ account_id: string; smart_account_address: string; free_units: string }>(
          'select account_id, smart_account_address, free_units from ops.my_network_accounts() limit 1')).rows[0] ?? null
      : null;
    const passkey = own
      ? (await c.query<{ credential_id: string }>('select credential_id from starknet.savings_passkey($1)', [own.account_id])).rows[0] ?? null
      : null;
    const ledger = BigInt(row.available);
    const drawable = BigInt(row.drawable);
    const free = own && passkey ? BigInt(own.free_units) : 0n;
    const spendable = ledger + drawable;
    return {
      sourceAccountId: row.id,
      transfer: own && passkey && free > 0n
        ? { accountId: own.account_id, accountAddress: own.smart_account_address, credentialId: passkey.credential_id } : null,
      source: {
        kind: 'PUBLIC', providerId: null, network: free > 0n && ledger < free ? this.starknetAsset()!.network : this.stellarNetwork(),
        availableUnits: spendable > free ? spendable : free, directUnits: free, directAssetKey: free > 0n ? STARKNET_USDC_KEY : null, custodyAddress: null,
      },
      rails: float.rails.map((r) => (r.id === 'starknet_direct' ? float.ownStarknet(ledger, drawable) ?? r : { ...r, roomUnits: least(r.roomUnits, spendable) })),
    };
  }

  private stellarNetwork(): string {
    return this.mainnet() ? 'stellar-mainnet' : 'stellar-testnet';
  }

  private savingsSource(account: SavingsAccountDescriptor, available: bigint | null, float: FloatState): WithdrawalSource | null {
    if (account.status !== 'ACTIVE' || !account.supportedVerbs.includes('WITHDRAW')) return null;
    const cap = available ?? 10n ** 30n;
    if (account.providerId === STRK20_SAVINGS_PROVIDER_ID) {
      return {
        kind: 'SAVINGS', providerId: account.providerId, network: this.mainnet() ? 'starknet' : 'starknet-sepolia', availableUnits: available,
        directUnits: cap, directAssetKey: STARKNET_USDC_KEY, custodyAddress: float.starknetFunder,
      };
    }
    if (account.providerId === STELLAR_SAVINGS_PROVIDER_ID) {
      if (float.savingsIssuer === null) return null;
      const oneToken = float.savingsIssuer === float.stellarAsset && float.savingsIssuer === this.config.STELLAR_USDC_ISSUER;
      return {
        kind: 'SAVINGS', providerId: account.providerId, network: this.stellarNetwork(), availableUnits: null,
        directUnits: cap, directAssetKey: STELLAR_USDC_KEY, custodyAddress: oneToken ? (this.config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS ?? null) : null,
      };
    }
    return null;
  }

  async describe(ctx: SavingsContext) {
    const { accounts } = await this.savings.registry.describeAccounts(ctx).catch(() => ({ accounts: [] as SavingsAccountDescriptor[] }));
    return withUserTx(this.pool, ctx.uid, async (c) => {
      const float = await this.floats(c);
      const networks = await this.networks(float);
      const main = await this.publicState(c, float, null);
      const sources = [
        ...(main ? [{ ...main, id: main.sourceAccountId }] : []),
        ...accounts.flatMap((account) => {
          const source = this.savingsSource(account, null, float);
          return source && main ? [{ id: account.providerId, source, rails: float.rails, sourceAccountId: main.sourceAccountId, transfer: null }] : [];
        }),
      ];
      return {
        networks,
        sources: sources.map((state) => ({
          id: state.id, kind: state.source.kind, providerId: state.source.providerId, network: state.source.network,
          assets: networks.flatMap((network) => network.assets.flatMap((asset) => {
            const limits = routeLimits(state.source, asset, state.rails);
            return limits ? [{ assetKey: asset.key, sameAsset: limits.sameAsset, minUnits: limits.minUnits.toString(),
              maxUnits: limits.maxUnits >= 10n ** 30n ? null : limits.maxUnits.toString() }] : [];
          })),
        })),
      };
    });
  }

  private recipientOf(asset: WithdrawalAsset, raw: string): string | null {
    const value = raw.trim();
    if (!validRefundAddress(asset.chain, value)) return null;
    if (asset.chain !== 'starknet') return value;
    if (/^0x[0-9a-fA-F]{40}$/.test(value)) return null;
    return normalizeStarknetAddress(value);
  }

  private async recipientReady(asset: WithdrawalAsset, recipient: string): Promise<boolean> {
    if (asset.chain === 'starknet') {
      if (!this.starknet.enabled) return true;
      const deployed = await this.starknet.requireEnabled().chain.getClassHashAt(recipient);
      return deployed !== null && BigInt(deployed) !== 0n;
    }
    if (asset.chain === 'stellar') {
      const base = (this.config.STELLAR_HORIZON_URL ?? (this.mainnet() ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org')).replace(/\/+$/, '');
      const res = await fetch(`${base}/accounts/${recipient}`, { signal: AbortSignal.timeout(8_000), redirect: 'error' });
      if (res.status === 404) return false;
      if (!res.ok) throw new Error('horizon unavailable');
      if (asset.native) return true;
      const body = (await res.json()) as { balances?: Array<{ asset_code?: string; asset_issuer?: string; is_authorized?: boolean }> };
      return (body.balances ?? []).some((b) => b.asset_code === asset.symbol && b.asset_issuer === asset.issuer && b.is_authorized !== false);
    }
    return true;
  }

  async plan(ctx: SavingsContext, input: WithdrawalPlanInput): Promise<WithdrawalPlan> {
    const none = (problem: WithdrawalProblem, minUnits: bigint | null = null, maxUnits: bigint | null = null): WithdrawalPlan => ({
      problem, minUnits: minUnits?.toString() ?? null, maxUnits: maxUnits !== null && maxUnits < 10n ** 30n ? maxUnits.toString() : null,
      stored: null, sameAsset: false, rate: null, providerFeeUsd: null, etaSeconds: null,
    });
    const units = BigInt(input.amount);
    const account = input.sourceKind === 'SAVINGS'
      ? (await this.savings.registry.describeAccounts(ctx)).accounts.find((a) => a.providerId === input.providerId) ?? null : null;
    if (input.sourceKind === 'SAVINGS' && !account) return none('UNAVAILABLE');
    const balance = account ? await this.savings.registry.get(account.providerId).readBalance(ctx, account).catch(() => null) : null;
    const available = balance?.availableUnits != null ? BigInt(rescaleUnits(balance.availableUnits, balance.decimals, USDC_DECIMALS)) : null;
    const read = await withUserTx(this.pool, ctx.uid, async (c) => {
      const float = await this.floats(c);
      const networks = await this.networks(float);
      const main = await this.publicState(c, float, input.sourceKind === 'PUBLIC' ? input.sourceAccountId : null);
      return { float, networks, main };
    });
    const listed = read.networks.flatMap((n) => n.assets).find((a) => a.key === input.assetKey);
    if (!listed || !read.main) return none('UNAVAILABLE');
    const asset = account?.providerId === STELLAR_SAVINGS_PROVIDER_ID && listed.key === STELLAR_USDC_KEY
      ? { ...listed, issuer: read.float.savingsIssuer } : listed;
    const recipient = this.recipientOf(asset, input.recipient);
    if (!recipient) return none('INVALID_ADDRESS');
    const source = account ? this.savingsSource(account, available, read.float) : read.main.source;
    if (!source) return none('UNAVAILABLE');
    const own = [read.float.starknetFunder, read.float.stellarFunder, source.custodyAddress];
    if (own.some((address) => address !== null && (asset.chain === 'starknet' ? normalizeStarknetAddress(address) : address) === recipient)) return none('INVALID_ADDRESS');
    if (read.main.transfer && source.kind === 'PUBLIC' && asset.chain === 'starknet' &&
        normalizeStarknetAddress(read.main.transfer.accountAddress) === recipient) return none('INVALID_ADDRESS');

    const decision = chooseRoute(source, asset, account ? read.float.rails : read.main.rails, units);
    if (!decision.ok) return none(decision.problem, decision.minUnits, decision.maxUnits);
    try {
      if (!(await this.recipientReady(asset, recipient))) return none('RECIPIENT_NOT_READY');
    } catch {
      return none('QUOTE_UNAVAILABLE');
    }

    const { route } = decision;
    const now = Date.now();
    let expectedOut = BigInt(rescaleUnits(input.amount, USDC_DECIMALS, asset.decimals));
    let minOut = expectedOut;
    let providerFeeUsd: string | null = null;
    let etaSeconds = ETA_SECONDS[route.execution];
    let expiresAt = now + PLAN_TTL_SECONDS * 1000;
    if (route.rail === 'intents') {
      const quote = await this.router.quoteRoute({
        dry: true, originAssetId: this.config.STELLAR_ROUTING_USDC_ASSET!, destinationAssetId: asset.assetId!, amount: (units * 10n).toString(),
        refundAddress: read.float.stellarFunder!, recipientAddress: recipient, depositMode: 'MEMO', slippageBps: SLIPPAGE_BPS,
        deadlineIso: new Date(now + 3_600_000).toISOString(),
      }).catch(() => null);
      if (!quote || !/^[1-9]\d*$/.test(quote.amountOut) || !/^[1-9]\d*$/.test(quote.minAmountOut)) return none('QUOTE_UNAVAILABLE');
      expectedOut = BigInt(quote.amountOut);
      minOut = BigInt(quote.minAmountOut);
      if (minOut > expectedOut) return none('QUOTE_UNAVAILABLE');
      providerFeeUsd = quote.providerSpreadUsd;
      etaSeconds += quote.timeEstimateSeconds ?? 60;
      expiresAt = Math.min(expiresAt, Date.parse(quote.deadline));
    }
    const stored: StoredPlan = {
      planId: randomBytes(16).toString('hex'), uid: ctx.uid, sourceKind: source.kind, sourceAccountId: read.main.sourceAccountId, providerId: source.providerId,
      execution: route.execution, payoutRail: route.rail, sourceNetwork: route.execution === 'ACCOUNT_TRANSFER' ? asset.network
        : route.rail && source.kind === 'PUBLIC' ? (route.rail === 'starknet_direct' ? asset.network : this.stellarNetwork()) : source.network,
      amount: units.toString(), asset, recipient,
      memo: route.rail === 'direct' ? input.memo : null, custodyAddress: route.execution === 'SAVINGS_ROUTED' ? source.custodyAddress : null,
      expectedOut: expectedOut.toString(), minOut: minOut.toString(), expiresAt: new Date(expiresAt).toISOString(), held: false,
      transfer: route.execution === 'ACCOUNT_TRANSFER' && read.main.transfer
        ? { ...read.main.transfer, nonce: '0x' + randomBytes(15).toString('hex').replace(/^0+/, '1'), expires: Math.floor(now / 1000) + TRANSFER_WINDOW_SECONDS } : null,
    };
    if (stored.execution === 'ACCOUNT_TRANSFER' && !stored.transfer) return none('UNAVAILABLE');
    await this.redis.set(this.planKey(ctx.uid, stored.planId), JSON.stringify(stored), 'PX', Math.max(1, expiresAt - now));
    return {
      problem: null, minUnits: route.minUnits.toString(), maxUnits: null, stored, sameAsset: route.sameAsset,
      rate: route.rail === 'intents' ? computeExchangeRate(units.toString(), USDC_DECIMALS, expectedOut.toString(), asset.decimals) : null,
      providerFeeUsd, etaSeconds,
    };
  }

  private planKey(uid: string, planId: string): string {
    return `withdrawal-plan:${uid}:${planId}`;
  }

  async load(uid: string, planId: string): Promise<StoredPlan | null> {
    const raw = await this.redis.get(this.planKey(uid, planId));
    if (!raw) return null;
    const plan = JSON.parse(raw) as StoredPlan;
    return plan.uid === uid && Date.parse(plan.expiresAt) > Date.now() ? plan : null;
  }

  async holdForApproval(plan: StoredPlan): Promise<void> {
    if (plan.held) return;
    const expiresAt = Date.now() + PLAN_TTL_SECONDS * 1000;
    await this.redis.set(this.planKey(plan.uid, plan.planId), JSON.stringify({ ...plan, held: true, expiresAt: new Date(expiresAt).toISOString() }), 'PX', PLAN_TTL_SECONDS * 1000);
  }

  binding(plan: StoredPlan): string {
    return ['withdrawal', plan.planId, plan.sourceKind, plan.providerId ?? '', plan.sourceAccountId, plan.execution, plan.amount, plan.asset.key,
      plan.asset.network, plan.recipient, plan.memo ?? '', plan.minOut].join(':');
  }

  transferAuthorization(plan: StoredPlan) {
    const s = this.starknet.requireEnabled();
    const t = plan.transfer!;
    const idempotencyKey = 'withdrawal:' + plan.planId;
    return {
      idempotencyKey,
      ...networkDrawAuthorization({
        chainId: s.config.chainId, asset: s.config.asset, gatewayAddress: s.config.gatewayAddress, accountAddress: t.accountAddress,
        custodyAddress: plan.recipient, opId: deriveOnchainOpId(t.accountAddress, idempotencyKey), amountUnits: BigInt(plan.amount), nonce: t.nonce,
        executeBefore: t.expires,
      }),
      opId: deriveOnchainOpId(t.accountAddress, idempotencyKey),
      gatewayAddress: s.config.gatewayAddress, chainId: s.config.chainId, token: s.config.asset.address,
    };
  }

  async open(c: PoolClient, plan: StoredPlan, starknetOperationId: string | null) {
    const order = {
      order_id: randomUUID(), client_ref: plan.planId, source_kind: plan.sourceKind, source_account_id: plan.sourceAccountId, provider_id: plan.providerId,
      execution: plan.execution, payout_rail: plan.payoutRail, source_network: plan.sourceNetwork, amount: plan.amount, network: plan.asset.network,
      recipient: plan.recipient, memo: plan.memo, custody_address: plan.custodyAddress, expected_out: plan.expectedOut, min_out: plan.minOut,
      quote_expires_at: plan.expiresAt, starknet_account_id: plan.transfer?.accountId ?? null, starknet_operation_id: starknetOperationId,
      target: {
        key: plan.asset.key, symbol: plan.asset.symbol, networkName: plan.asset.networkName, decimals: plan.asset.decimals, assetId: plan.asset.assetId,
        token: plan.asset.token, issuer: plan.asset.issuer, native: plan.asset.native, chain: plan.asset.chain, confirmations: plan.asset.confirmations,
        amountOut: plan.expectedOut, minAmountOut: plan.minOut,
      },
    };
    const { rows } = await c.query<{ status: string; withdrawal: OrderJson | null }>('select * from ops.open_withdrawal_order($1::jsonb)', [JSON.stringify(order)]);
    return rows[0]!;
  }

  async list(uid: string, first: number, id: string | null = null): Promise<OrderJson[]> {
    const { rows } = await withUserTx(this.pool, uid, (c) =>
      c.query<{ w: OrderJson }>('select w from ops.my_withdrawal_orders($1, $2) as w', [first, id]));
    return rows.map((r) => r.w);
  }

  async byPlan(uid: string, planId: string): Promise<OrderJson | null> {
    const { rows } = await withUserTx(this.pool, uid, (c) =>
      c.query<{ id: string }>('select order_id as id from ops.withdrawal_orders where uid = $1 and client_ref = $2', [uid, planId]));
    return rows[0] ? (await this.list(uid, 1, rows[0].id))[0] ?? null : null;
  }
}

export interface OrderJson {
  orderId: string;
  sourceKind: string;
  sourceAccountId: string;
  providerId: string | null;
  execution: WithdrawalExecution;
  sourceNetwork: string;
  amount: string;
  network: string;
  networkName: string;
  assetKey: string;
  symbol: string;
  decimals: number;
  recipient: string;
  memo: string | null;
  expectedOut: string;
  minOut: string;
  custodyAddress: string | null;
  state: string;
  savingsOperationId: string | null;
  sourceTx: string | null;
  destinationTx: string | null;
  received: string | null;
  failure: string | null;
  createdAt: string;
  sourceConfirmedAt: string | null;
  completedAt: string | null;
}
