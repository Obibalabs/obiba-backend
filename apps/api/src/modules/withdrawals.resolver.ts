import { randomUUID } from 'node:crypto';
import { Inject } from '@nestjs/common';
import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { NEAR_DESTINATION, appFeesOf, isNearAccountId, newHexId, publishUserEvents, UNCAPPED_USD, USDC_DECIMALS, type Op } from '@obiba/domain';
import { isStellarAccount } from '@obiba/confidential';
import {
  MAINNET_DESTINATIONS,
  OneClickClient,
  OneClickError,
  TidepoolCatalog,
  checkExactInputAmounts,
  checkSignedQuote,
  parseDestinations,
  validRefundAddress,
  type DestinationAsset,
  type QuoteRequest,
} from '@obiba/intents';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { PaymentApproval, PreparedOp } from '../graphql/types';
import { AuditService } from '../infra/audit';
import { FeeEngine } from '../infra/fees';
import { NearChain } from '../infra/near-chain';
import { PG_POOL, REDIS } from '../infra/tokens';
import { Approvals } from '../security/approvals';
import { RateLimit } from '../security/decorators';
import { KillSwitch } from '../security/kill-switch';
import { identityOf, type ObibaRequest } from '../security/request';
import { ONECLICK } from './deposits.resolver';
import { activeAccount, nowNs, storePreparedOp } from './payments.resolver';
import { TREASURY_DESTINATION, treasuryMessage } from './treasury-funding';
import { resolveRecipient } from './recipients';
import { amount } from './validation';
import { readSpendingPlan } from './network-draws.resolver';
import { PersonalWithdrawalResult, toWithdrawal, type WithdrawalJson } from './personal-money.resolver';
import { QuoteFees, QuoteView, feesOf, quoteView } from './quotes';

const OP_TTL_NS = 10n * 60n * 1_000_000_000n;
const DEADLINE_MS = 60 * 60 * 1000;

@ObjectType()
export class WithdrawalOption {
  @Field() key!: string;
  @Field() label!: string;
  @Field() network!: string;
  @Field() networkName!: string;
  @Field() chain!: string;
  @Field() symbol!: string;
  @Field(() => Int) decimals!: number;
  @Field(() => String, { nullable: true }) tokenAddress!: string | null;
  @Field(() => String, { nullable: true }) issuer!: string | null;
  @Field(() => String, { nullable: true }) priceUsd!: string | null;
  @Field() native!: boolean;
}

@InputType()
export class PrepareWithdrawalInput {
  @Field() destination!: string;
  @Field() amount!: string;
  @Field() recipientAddress!: string;
}

@ObjectType()
export class WithdrawalView {
  @Field(() => ID) withdrawalId!: string;
  @Field() destination!: string;
  @Field() recipient!: string;
  @Field() amountIn!: string;
  @Field() amountOut!: string;
  @Field() minAmountOut!: string;
  @Field() status!: string;
  @Field(() => [String]) destinationTxHashes!: string[];
  @Field(() => String, { nullable: true }) nearTxHash!: string | null;
  @Field(() => Int, { nullable: true }) timeEstimateSeconds!: number | null;
  @Field() createdAt!: string;
  @Field(() => QuoteFees) fees!: QuoteFees;
  @Field(() => String, { nullable: true }) destinationSymbol!: string | null;
  @Field(() => Int, { nullable: true }) destinationDecimals!: number | null;
  @Field(() => String, { nullable: true }) destinationNetwork!: string | null;
  @Field(() => String, { nullable: true }) destinationChain!: string | null;
}

@ObjectType()
export class PreparedWithdrawal {
  @Field(() => WithdrawalView) withdrawal!: WithdrawalView;
  @Field(() => PreparedOp) op!: PreparedOp;
}

export function withdrawalDestinations(config: AppConfig): DestinationAsset[] {
  if (config.WITHDRAW_DESTINATIONS) return parseDestinations(config.WITHDRAW_DESTINATIONS);
  return config.NEAR_NETWORK === 'mainnet' ? MAINNET_DESTINATIONS : [];
}

interface WithdrawalRow {
  id: string;
  destination: string;
  recipient: string;
  amount_in: string;
  amount_out: string;
  min_amount_out: string;
  status: string;
  tx_hashes: { destination?: string[]; near?: string };
  quote: { quote?: Record<string, unknown> & { timeEstimate?: unknown }; quoteRequest?: unknown };
  created_at: Date;
}

function toView(w: WithdrawalRow, dest?: DestinationAsset): WithdrawalView {
  return {
    withdrawalId: w.id,
    destination: w.destination,
    recipient: w.recipient,
    amountIn: w.amount_in,
    amountOut: w.amount_out,
    minAmountOut: w.min_amount_out,
    status: w.status,
    destinationTxHashes: Array.isArray(w.tx_hashes?.destination) ? w.tx_hashes.destination : [],
    nearTxHash: typeof w.tx_hashes?.near === 'string' ? w.tx_hashes.near : null,
    timeEstimateSeconds: typeof w.quote?.quote?.timeEstimate === 'number' ? w.quote.quote.timeEstimate : null,
    createdAt: new Date(w.created_at).toISOString(),
    fees: feesOf(w.quote, w.amount_in),
    destinationSymbol: w.destination === TREASURY_DESTINATION ? 'USDC' : (dest?.symbol ?? w.destination.split('_')[0] ?? null),
    destinationDecimals: w.destination === TREASURY_DESTINATION ? USDC_DECIMALS : (dest?.decimals ?? null),
    destinationNetwork: w.destination === TREASURY_DESTINATION ? 'Business Treasury' : (dest?.networkName ?? dest?.network ?? null),
    destinationChain: dest?.chain ?? null,
  };
}

const COLUMNS = 'id, destination, recipient, amount_in::text, amount_out, min_amount_out, status, tx_hashes, quote, created_at';

@InputType()
export class PersonalRouteWithdrawalInput {
  @Field(() => ID) sourceAccountId!: string;
  @Field() amount!: string;
  @Field() destination!: string;
  @Field() recipientAddress!: string;
  @Field(() => String, { nullable: true }) clientRef?: string | null;
}

@Resolver()
export class WithdrawalsResolver {
  private readonly staticDestinations: DestinationAsset[];
  private readonly destinations: Map<string, DestinationAsset>;
  private readonly catalog: TidepoolCatalog | null;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ONECLICK) private readonly oneclick: OneClickClient,
    private readonly chain: NearChain,
    private readonly audit: AuditService,
    private readonly approvals: Approvals,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly fees: FeeEngine,
  ) {
    this.staticDestinations = withdrawalDestinations(config);
    this.destinations = new Map(this.staticDestinations.map((d) => [d.key, d]));
    this.catalog =
      config.DEPOSIT_NETWORKS === 'tidepool' && !config.WITHDRAW_DESTINATIONS
        ? new TidepoolCatalog(oneclick, {
            destinationAssetId: `nep141:${config.USDC_CONTRACT}`,
            isTestnet: config.NEAR_NETWORK !== 'mainnet',
            fallbackOrigins: [],
            fallbackDestinations: this.staticDestinations,
          })
        : null;
  }

  private async currentDestinations(): Promise<DestinationAsset[]> {
    return this.catalog ? this.catalog.destinations() : this.staticDestinations;
  }

  private nearDestination(key: string): DestinationAsset | undefined {
    if (key !== NEAR_DESTINATION) return undefined;
    return { key, label: 'USDC on NEAR', chain: 'near', network: 'near', networkName: 'NEAR', symbol: 'USDC', assetId: `nep141:${this.config.USDC_CONTRACT}`, tokenAddress: this.config.USDC_CONTRACT, decimals: USDC_DECIMALS, confirmations: 1 };
  }

  private async externalOnly(uid: string, accountId: string, recipient: string): Promise<void> {
    if (!isNearAccountId(recipient) || recipient === accountId) throw appError('BAD_INPUT', 'recipientAddress');
    const found = await withUserTx(this.pool, uid, (c) => resolveRecipient(c, this.chain, this.config, { by: 'account', value: recipient }));
    if (found?.kind !== 'EXTERNAL') throw appError('BAD_INPUT', 'recipientAddress');
    if (!found.canReceive) throw appError('RECIPIENT_NOT_REGISTERED', 'recipientAddress');
  }

  private async resolveDestination(key: string): Promise<DestinationAsset | undefined> {
    if (key === NEAR_DESTINATION) return this.nearDestination(key);
    if (this.catalog) {
      const dynamic = await this.catalog.destination(key);
      if (dynamic) return dynamic;
    }
    return this.destinations.get(key);
  }

  @Query(() => [WithdrawalOption])
  async withdrawalOptions(): Promise<WithdrawalOption[]> {
    const list = await this.currentDestinations();
    return list.map((d) => ({
      key: d.key,
      label: d.label,
      network: d.network,
      networkName: d.networkName ?? d.network,
      chain: d.chain,
      symbol: d.symbol ?? d.label.split(' ')[0] ?? d.key,
      decimals: d.decimals,
      tokenAddress: d.tokenAddress || null,
      issuer: d.issuer ?? null,
      priceUsd: d.priceUsd !== undefined ? String(d.priceUsd) : null,
      native: Boolean(d.native),
    }));
  }

  private async quoteBody(uid: string, input: PrepareWithdrawalInput, dry: boolean) {
    const dest = await this.resolveDestination(input.destination);
    if (!dest) throw appError('BAD_INPUT', 'destination');
    if (dest.key !== NEAR_DESTINATION && !validRefundAddress(dest.chain, input.recipientAddress)) throw appError('BAD_INPUT', 'recipientAddress');
    const units = amount(input.amount, USDC_DECIMALS, UNCAPPED_USD);
    const accountId = await withUserTx(this.pool, uid, (c) => activeAccount(c, uid));
    const originAsset = `nep141:${this.config.USDC_CONTRACT}`;
    if (dest.key === NEAR_DESTINATION) await this.externalOnly(uid, accountId, input.recipientAddress);
    const fee = await this.fees.decide('WITHDRAWAL');
    const body: QuoteRequest = {
      dry,
      swapType: 'EXACT_INPUT',
      slippageTolerance: dest.key === NEAR_DESTINATION ? 0 : 100,
      originAsset,
      depositType: 'ORIGIN_CHAIN',
      destinationAsset: dest.assetId,
      amount: units.toString(),
      refundTo: accountId,
      refundType: 'ORIGIN_CHAIN',
      recipient: input.recipientAddress,
      recipientType: 'DESTINATION_CHAIN',
      deadline: new Date(Date.now() + DEADLINE_MS).toISOString(),
      ...appFeesOf(fee),
    };
    return { dest, units, accountId, originAsset, body };
  }

  private async fetchQuote(body: QuoteRequest) {
    try {
      return await this.oneclick.quote(body);
    } catch (err) {
      if (err instanceof OneClickError && err.code !== 'ONECLICK_UNAVAILABLE') {
        throw appError('BAD_INPUT', err.code === 'RECIPIENT_INVALID' ? 'recipientAddress' : 'amount');
      }
      throw appError('SERVICE_PAUSED');
    }
  }

  @Mutation(() => QuoteView)
  @RateLimit('quote')
  @KillSwitch('withdrawals')
  async quoteWithdrawal(@Context('req') req: ObibaRequest, @Args('input') input: PrepareWithdrawalInput): Promise<QuoteView> {
    const { uid } = identityOf(req);
    const { dest, units, originAsset, body } = await this.quoteBody(uid, input, true);
    const res = await this.fetchQuote(body);
    const check = checkSignedQuote(res, body, { signedAssetIds: [originAsset] }, this.config.ONECLICK_QUOTE_PUBLIC_KEY, { dry: true });
    const quoteDeadline = res.quote.deadline ? String(res.quote.deadline) : body.deadline;
    if (!check.ok || !Number.isFinite(Date.parse(quoteDeadline)) || Date.parse(quoteDeadline) <= Date.now()) {
      await this.audit.record({ actor: uid, action: 'withdrawal.quote', outcome: 'DENIED', requestId: req.requestId, details: { reason: check.ok ? 'quote:deadline' : check.reason, dry: true } });
      throw appError('SERVICE_PAUSED');
    }
    return quoteView(dest.key, { quote: { ...res.quote, deadline: quoteDeadline }, quoteRequest: res.quoteRequest }, units.toString(), {
      sourceSymbol: 'USDC',
      sourceDecimals: USDC_DECIMALS,
      destinationSymbol: dest.symbol ?? dest.key.split('_')[0] ?? null,
      destinationDecimals: dest.decimals,
    });
  }

  @Mutation(() => PreparedWithdrawal)
  @RateLimit('quote')
  @KillSwitch('withdrawals')
  async prepareWithdrawal(@Context('req') req: ObibaRequest, @Args('input') input: PrepareWithdrawalInput): Promise<PreparedWithdrawal> {
    const { uid } = identityOf(req);
    const { dest, units, accountId, originAsset, body } = await this.quoteBody(uid, input, false);
    const res = await this.fetchQuote(body);
    const check = checkSignedQuote(res, body, { signedAssetIds: [originAsset] }, this.config.ONECLICK_QUOTE_PUBLIC_KEY);
    const q = res.quote;
    const depositAddress = String(q.depositAddress ?? '');
    const amountOut = String(q.amountOut ?? '');
    const minOut = String(q.minAmountOut ?? '');
    const sane =
      check.ok &&
      isNearAccountId(depositAddress) &&
      !q.depositMemo &&
      /^[1-9]\d{0,38}$/.test(amountOut) &&
      /^[1-9]\d{0,38}$/.test(minOut) &&
      String(q.amountIn ?? units) === units.toString();
    if (!sane) {
      await this.audit.record({ actor: uid, action: 'withdrawal.quote', outcome: 'DENIED', requestId: req.requestId, details: { reason: check.ok ? 'quote_shape' : check.reason } });
      throw appError('SERVICE_PAUSED');
    }
    let registered: boolean;
    try {
      registered = await this.chain.storageRegistered(this.config.USDC_CONTRACT, depositAddress);
    } catch {
      throw appError('SERVICE_PAUSED');
    }
    if (!registered) throw appError('RECIPIENT_NOT_REGISTERED', 'destination');
    return withUserTx(this.pool, uid, async (c) => {
      const account = await activeAccount(c, uid);
      if (account !== accountId) throw appError('CONFLICT');
      const op: Op = {
        op_id: newHexId(),
        kind: 'Transfer',
        token: this.config.USDC_CONTRACT,
        receiver: depositAddress,
        amount: units.toString(),
        expires_at_ns: (nowNs() + OP_TTL_NS).toString(),
        memo: null,
      };
      const prepared = await storePreparedOp(c, this.config, uid, accountId, op, 'execute', { op, guardian_sig: null }, null);
      let row: WithdrawalRow;
      try {
        row = (
          await c.query<WithdrawalRow>(
            `insert into ops.withdrawals(uid, account_id, op_id, destination, recipient, deposit_address, amount_in, amount_out, min_amount_out, quote, status)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PREPARED') returning ${COLUMNS}`,
            [uid, accountId, op.op_id, dest.key, input.recipientAddress, depositAddress, units.toString(), amountOut, minOut, JSON.stringify(res)],
          )
        ).rows[0]!;
      } catch (err) {
        if ((err as { code?: string }).code === '23505') throw appError('CONFLICT');
        throw err;
      }
      await this.audit.record({ actor: uid, action: 'withdrawal.prepare', target: row.id, outcome: 'ALLOWED', requestId: req.requestId, details: { op_id: op.op_id } }, c);
      return { withdrawal: toView(row, dest), op: prepared };
    });
  }

  @Mutation(() => PreparedWithdrawal)
  @RateLimit('quote')
  @KillSwitch('withdrawals')
  async prepareTreasuryFunding(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('amount') value: string,
  ): Promise<PreparedWithdrawal> {
    const { uid } = identityOf(req);
    if (!/^[0-9a-f]{24}$/.test(businessId)) throw appError('BAD_INPUT', 'businessId');
    const treasury = this.config.TREASURY_CONTRACT;
    if (!treasury) throw appError('SERVICE_PAUSED');
    const units = amount(value, USDC_DECIMALS, UNCAPPED_USD);
    const { accountId, message } = await withUserTx(this.pool, uid, async (c) => ({ message: await treasuryMessage(c, uid, businessId), accountId: await activeAccount(c, uid) }));
    const asset = `nep141:${this.config.USDC_CONTRACT}`;
    const body: QuoteRequest = {
      dry: false,
      swapType: 'EXACT_INPUT',
      slippageTolerance: 0,
      originAsset: asset,
      depositType: 'ORIGIN_CHAIN',
      destinationAsset: asset,
      amount: units.toString(),
      refundTo: accountId,
      refundType: 'ORIGIN_CHAIN',
      recipient: treasury,
      recipientType: 'DESTINATION_CHAIN',
      customRecipientMsg: message,
      deadline: new Date(Date.now() + DEADLINE_MS).toISOString(),
    };
    const res = await this.fetchQuote(body);
    const signed = checkSignedQuote(res, body, { signedAssetIds: [asset] }, this.config.ONECLICK_QUOTE_PUBLIC_KEY);
    const exact = checkExactInputAmounts(res, body);
    const depositAddress = String(res.quote.depositAddress ?? '');
    const whole = String(res.quote.amountOut) === units.toString() && String(res.quote.minAmountOut) === units.toString();
    if (!signed.ok || !exact.ok || !whole || !isNearAccountId(depositAddress) || res.quote.depositMemo) {
      const reason = !signed.ok ? signed.reason : !exact.ok ? exact.reason : 'quote_shape';
      await this.audit.record({ actor: uid, action: 'treasury.fund_prepare', target: businessId, outcome: 'DENIED', requestId: req.requestId, details: { reason } });
      throw appError('SERVICE_PAUSED');
    }
    const registered = await this.chain.storageRegistered(this.config.USDC_CONTRACT, depositAddress).catch(() => false);
    if (!registered) throw appError('SERVICE_PAUSED');
    return withUserTx(this.pool, uid, async (c) => {
      if ((await activeAccount(c, uid)) !== accountId) throw appError('CONFLICT');
      const op: Op = {
        op_id: newHexId(),
        kind: 'Transfer',
        token: this.config.USDC_CONTRACT,
        receiver: depositAddress,
        amount: units.toString(),
        expires_at_ns: (nowNs() + OP_TTL_NS).toString(),
        memo: null,
      };
      const prepared = await storePreparedOp(c, this.config, uid, accountId, op, 'execute', { op, guardian_sig: null }, null);
      const row = (
        await c.query<WithdrawalRow>(
          `insert into ops.withdrawals(uid, account_id, op_id, destination, recipient, deposit_address, amount_in, amount_out, min_amount_out, quote, status)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, 'PREPARED') returning ${COLUMNS}`,
          [uid, accountId, op.op_id, TREASURY_DESTINATION, treasury, depositAddress, units.toString(), units.toString(), JSON.stringify(res)],
        )
      ).rows[0]!;
      await this.audit.record({ actor: uid, action: 'treasury.fund_prepare', target: businessId, outcome: 'ALLOWED', requestId: req.requestId, details: { op_id: op.op_id } }, c);
      return { withdrawal: toView(row), op: prepared };
    });
  }

  private async routeBody(uid: string, input: PersonalRouteWithdrawalInput, dry: boolean) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.sourceAccountId)) throw appError('BAD_INPUT', 'sourceAccountId');
    if (!dry && !/^[A-Za-z0-9_-]{16,64}$/.test(input.clientRef ?? '')) throw appError('BAD_INPUT', 'clientRef');
    const originAsset = this.config.STELLAR_ROUTING_USDC_ASSET;
    if (!originAsset) throw appError('SERVICE_PAUSED');
    const dest = await this.resolveDestination(input.destination);
    if (!dest) throw appError('BAD_INPUT', 'destination');
    if (!validRefundAddress(dest.chain, input.recipientAddress)) throw appError('BAD_INPUT', 'recipientAddress');
    const units = amount(input.amount, USDC_DECIMALS, UNCAPPED_USD);
    const funder = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ account: string; route_asset: string | null }>('select account, route_asset from ops.stellar_funder_status where id = 1')).rows[0] ?? null,
    );
    if (!funder?.route_asset || !isStellarAccount(funder.account)) throw appError('SERVICE_PAUSED');
    const body: QuoteRequest = {
      dry,
      swapType: 'EXACT_INPUT',
      slippageTolerance: 100,
      originAsset,
      depositType: 'ORIGIN_CHAIN',
      depositMode: 'MEMO',
      destinationAsset: dest.assetId,
      amount: (units * 10n).toString(),
      refundTo: funder.account,
      refundType: 'ORIGIN_CHAIN',
      recipient: input.recipientAddress,
      recipientType: 'DESTINATION_CHAIN',
      deadline: new Date(Date.now() + DEADLINE_MS).toISOString(),
    };
    return { dest, units, originAsset, body };
  }

  private routeBinding(input: PersonalRouteWithdrawalInput): string {
    return `personal_route_withdrawal:${input.sourceAccountId}:${input.destination}:${input.recipientAddress}:${input.amount}:${input.clientRef ?? ''}`;
  }

  @Mutation(() => QuoteView)
  @RateLimit('quote')
  @KillSwitch('withdrawals', 'stellar_withdrawals')
  async quotePersonalWithdrawal(@Context('req') req: ObibaRequest, @Args('input') input: PersonalRouteWithdrawalInput): Promise<QuoteView> {
    const { uid } = identityOf(req);
    const { dest, units, originAsset, body } = await this.routeBody(uid, input, true);
    const res = await this.fetchQuote(body);
    const check = checkSignedQuote(res, body, { signedAssetIds: [originAsset] }, this.config.ONECLICK_QUOTE_PUBLIC_KEY, { dry: true });
    const quoteDeadline = res.quote.deadline ? String(res.quote.deadline) : body.deadline;
    if (!check.ok || !Number.isFinite(Date.parse(quoteDeadline)) || Date.parse(quoteDeadline) <= Date.now()) {
      await this.audit.record({ actor: uid, action: 'personal_withdrawal.quote', outcome: 'DENIED', requestId: req.requestId, details: { reason: check.ok ? 'quote:deadline' : check.reason } });
      throw appError('SERVICE_PAUSED');
    }
    return quoteView(dest.key, { quote: { ...res.quote, amountIn: units.toString(), deadline: quoteDeadline }, quoteRequest: res.quoteRequest }, units.toString(), {
      sourceSymbol: 'USDC',
      sourceDecimals: USDC_DECIMALS,
      destinationSymbol: dest.symbol ?? dest.key.split('_')[0] ?? null,
      destinationDecimals: dest.decimals,
    });
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginPersonalRouteWithdrawalApproval(@Context('req') req: ObibaRequest, @Args('input') input: PersonalRouteWithdrawalInput): Promise<PaymentApproval> {
    const { uid } = identityOf(req);
    await this.routeBody(uid, input, false);
    return { optionsJson: await this.approvals.paymentOptions(req, this.routeBinding(input)) };
  }

  @Mutation(() => PersonalWithdrawalResult)
  @RateLimit('money', 'money_daily')
  @KillSwitch('withdrawals', 'stellar_withdrawals')
  async requestPersonalRouteWithdrawal(
    @Context('req') req: ObibaRequest,
    @Args('input') input: PersonalRouteWithdrawalInput,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<PersonalWithdrawalResult> {
    const { uid } = identityOf(req);
    const { dest, units, originAsset, body } = await this.routeBody(uid, input, false);
    const plan = await withUserTx(this.pool, uid, (c) => readSpendingPlan(c, input.sourceAccountId, units.toString()));
    if (plan.status === 'DRAW_REQUIRED') return { status: 'DRAW_REQUIRED', withdrawal: null };
    await this.approvals.requirePayment(req, this.routeBinding(input), approvalJson ?? null, 'personal_withdrawal.approve');
    const res = await this.fetchQuote(body);
    const check = checkSignedQuote(res, body, { signedAssetIds: [originAsset] }, this.config.ONECLICK_QUOTE_PUBLIC_KEY);
    const q = res.quote;
    const depositAddress = String(q.depositAddress ?? '');
    const memo = q.depositMemo === undefined || q.depositMemo === null ? '' : String(q.depositMemo);
    const amountOut = String(q.amountOut ?? '');
    const minOut = String(q.minAmountOut ?? '');
    const deadline = Date.parse(String(q.deadline ?? ''));
    const sane =
      check.ok &&
      isStellarAccount(depositAddress) &&
      /^[0-9]{1,20}$/.test(memo) &&
      /^[1-9]\d{0,38}$/.test(amountOut) &&
      /^[1-9]\d{0,38}$/.test(minOut) &&
      String(q.amountIn ?? body.amount) === body.amount &&
      Number.isFinite(deadline) &&
      deadline > Date.now() + 10 * 60 * 1000;
    if (!sane) {
      await this.audit.record({ actor: uid, action: 'personal_withdrawal.quote', outcome: 'DENIED', requestId: req.requestId, details: { reason: check.ok ? 'quote_shape' : check.reason } });
      throw appError('SERVICE_PAUSED');
    }
    const target = {
      key: dest.key,
      assetId: dest.assetId,
      symbol: dest.symbol ?? dest.key.split('_')[0] ?? dest.key,
      networkName: dest.networkName ?? dest.network,
      recipient: input.recipientAddress,
      amountOut,
      minAmountOut: minOut,
      decimals: dest.decimals,
      correlationId: res.correlationId ?? null,
      deadline: new Date(deadline).toISOString(),
    };
    const network = this.config.NEAR_NETWORK === 'mainnet' ? 'stellar-mainnet' : 'stellar-testnet';
    const out = await withUserTx(this.pool, uid, async (c) => {
      const r = await c.query<{ status: string; withdrawal: WithdrawalJson | null }>(
        'select * from ops.request_personal_withdrawal($1, $2, $3, $4, null, $5, $6, $7, $8)',
        [randomUUID(), input.clientRef, input.sourceAccountId, depositAddress, units.toString(), network, memo, JSON.stringify(target)],
      );
      const row = r.rows[0]!;
      await this.audit.record(
        { actor: uid, action: 'personal_withdrawal.route', target: row.withdrawal?.withdrawalId, outcome: row.status === 'OK' ? 'ALLOWED' : 'DENIED', requestId: req.requestId, details: { status: row.status } },
        c,
      );
      return row;
    });
    if (out.status === 'OK' && out.withdrawal) {
      await publishUserEvents(this.redis, [{ uid, kind: 'withdrawal', id: out.withdrawal.withdrawalId, status: out.withdrawal.state }]);
    }
    return { status: out.status, withdrawal: out.withdrawal ? toWithdrawal(out.withdrawal) : null };
  }

  @Query(() => WithdrawalView, { nullable: true })
  async withdrawal(@Context('req') req: ObibaRequest, @Args('id') id: string): Promise<WithdrawalView | null> {
    const { uid } = identityOf(req);
    if (!/^[0-9a-f-]{36}$/.test(id)) throw appError('BAD_INPUT', 'id');
    const r = await withUserTx(this.pool, uid, (c) => c.query<WithdrawalRow>(`select ${COLUMNS} from ops.withdrawals where id = $1`, [id]));
    if (!r.rows[0]) return null;
    const dest = await this.resolveDestination(r.rows[0].destination);
    return toView(r.rows[0], dest);
  }

  @Query(() => [WithdrawalView])
  async withdrawals(@Context('req') req: ObibaRequest, @Args('first', { type: () => Int, defaultValue: 20 }) first: number): Promise<WithdrawalView[]> {
    const { uid } = identityOf(req);
    if (!Number.isInteger(first) || first < 1 || first > 50) throw appError('BAD_INPUT', 'first');
    const r = await withUserTx(this.pool, uid, (c) => c.query<WithdrawalRow>(`select ${COLUMNS} from ops.withdrawals order by created_at desc limit $1`, [first]));
    const all = await this.currentDestinations();
    const byKey = new Map(all.map((d) => [d.key, d]));
    return r.rows.map((w) => toView(w, byKey.get(w.destination) ?? this.nearDestination(w.destination)));
  }
}
