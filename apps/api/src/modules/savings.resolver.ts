import { Inject, Injectable } from '@nestjs/common';
import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import { classifyRecipient } from './recipients';
import type { Pool } from 'pg';
import {
  OneClickError,
  ConfidentialSavingsRegistry,
  SavingsError,
  type ConfidentialSavingsProvider,
  type SavingsAccountDescriptor,
  type SavingsContext,
  type SavingsVerb,
} from '@obiba/intents';
import { withUserTx } from '@obiba/db';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { FeeEngine } from '../infra/fees';
import { PG_POOL, PRIVATE_BALANCES } from '../infra/tokens';
import { AddsMoney, RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import type { PrivateBalances } from './private-balance.resolver';
import { isHexId } from '@obiba/domain';
import { KillSwitch } from '../security/kill-switch';
import { NearConfidentialEarnProvider, type EarnKeyCopyInput } from './savings/near-confidential.provider';
import { ConfidentialPayoutRouting, businessSavingsContext, readBusinessActions } from './savings/routing';
import { StellarSavingsProvider } from './savings/stellar.provider';
import { Strk20SavingsProvider } from './savings/strk20.provider';
import { StarknetBackendService } from './starknet.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNITS = /^\d{1,38}$/;
const BUSINESS_ID = /^[0-9a-f]{24}$/;
const TREASURY_DECIMALS = 6;

@Injectable()
export class SavingsProviders {
  readonly registry: ConfidentialSavingsRegistry;
  readonly nearEarn: NearConfidentialEarnProvider;

  constructor(
    @Inject(PRIVATE_BALANCES) balances: PrivateBalances,
    starknet: StarknetBackendService,
    @Inject(PG_POOL) pool: Pool,
    @Inject(APP_CONFIG) config: AppConfig,
    routing: ConfidentialPayoutRouting,
    fees: FeeEngine,
  ) {
    this.nearEarn = new NearConfidentialEarnProvider(config, pool, { fees });
    const list: ConfidentialSavingsProvider[] = [
      new StellarSavingsProvider(balances, config),
      new Strk20SavingsProvider(starknet, pool, config),
    ];
    if (config.NEAR_CONFIDENTIAL_EARN_ENABLED) {
      list.push(this.nearEarn);
    }
    this.registry = new ConfidentialSavingsRegistry(list);
    routing.bind(this.registry, pool);
  }
}

@ObjectType()
export class SavingsProviderView {
  @Field() providerId!: string;
  @Field(() => ID, { nullable: true }) accountRef!: string | null;
  @Field(() => String, { nullable: true }) accountAddress!: string | null;
  @Field() status!: string;
  @Field() deviceFlow!: string;
  @Field(() => String, { nullable: true }) addableUnits!: string | null;
  @Field() balanceSource!: string;
  @Field() custody!: string;
  @Field() maturity!: string;
  @Field(() => Int) decimals!: number;
  @Field(() => [String]) supportedVerbs!: string[];
  @Field(() => String, { nullable: true }) unavailableReason!: string | null;
}

@ObjectType()
export class SavingsAccountView {
  @Field() ready!: boolean;
  @Field(() => Int) decimals!: number;
  @Field(() => [SavingsProviderView]) providers!: SavingsProviderView[];
}

@ObjectType()
export class SavingsBalanceSourceView {
  @Field() providerId!: string;
  @Field(() => Int) decimals!: number;
  @Field(() => String, { nullable: true }) availableUnits!: string | null;
  @Field(() => String, { nullable: true }) pendingUnits!: string | null;
  @Field(() => String, { nullable: true }) confirmedUnits!: string | null;
  @Field(() => String, { nullable: true }) unshieldedUnits!: string | null;
  @Field() source!: string;
  @Field(() => String, { nullable: true }) verifiedAt!: string | null;
  @Field() counted!: boolean;
  @Field(() => String, { nullable: true }) unavailableReason!: string | null;
  @Field() needsUnlock!: boolean;
}

@ObjectType()
export class SavingsBalanceView {
  @Field(() => Int) decimals!: number;
  @Field() availableUnits!: string;
  @Field() pendingUnits!: string;
  @Field(() => String, { nullable: true }) confirmedUnits!: string | null;
  @Field() unshieldedUnits!: string;
  @Field() totalUnits!: string;
  @Field() complete!: boolean;
  @Field(() => [SavingsBalanceSourceView]) sources!: SavingsBalanceSourceView[];
}

@ObjectType()
export class SavingsActivityView {
  @Field(() => ID) id!: string;
  @Field() providerId!: string;
  @Field() verb!: string;
  @Field() amountUnits!: string;
  @Field(() => Int) decimals!: number;
  @Field() state!: string;
  @Field(() => String, { nullable: true }) txRef!: string | null;
  @Field(() => String, { nullable: true }) explorerUrl!: string | null;
  @Field() occurredAt!: string;
  @Field(() => String, { nullable: true }) person!: string | null;
  @Field() requested!: boolean;
}

@ObjectType()
export class SavingsRouteView {
  @Field() providerId!: string;
  @Field(() => ID, { nullable: true }) accountRef!: string | null;
  @Field() ready!: boolean;
}

@ObjectType()
export class SavingsRoutesView {
  @Field(() => String, { nullable: true }) handle!: string | null;
  @Field(() => String, { nullable: true }) displayName!: string | null;
  @Field() ready!: boolean;
  @Field(() => [SavingsRouteView]) routes!: SavingsRouteView[];
}

@ObjectType()
export class SavingsCustodyView {
  @Field() providerId!: string;
  @Field(() => String, { nullable: true }) custodianPublicKey!: string | null;
  @Field() compatible!: boolean;
  @Field(() => String, { nullable: true }) unavailableReason!: string | null;
}

@ObjectType()
export class SavingsBackgroundSyncView {
  @Field() providerId!: string;
  @Field() supported!: boolean;
  @Field() enabled!: boolean;
  @Field(() => String, { nullable: true }) decidedAt!: string | null;
  @Field() keyStored!: boolean;
  @Field(() => String, { nullable: true }) unavailableReason!: string | null;
}

@ObjectType()
export class SavingsOperationView {
  @Field() providerId!: string;
  @Field(() => ID) operationId!: string;
  @Field() state!: string;
  @Field() verb!: string;
  @Field() amountUnits!: string;
  @Field(() => Int) decimals!: number;
  @Field() requiresDeviceAuthorization!: boolean;
  @Field() deviceFlow!: string;
}

@ObjectType()
export class SavingsPayoutRouteView {
  @Field() providerId!: string;
  @Field() reference!: string;
  @Field() ready!: boolean;
  @Field() requiresRecipientSetup!: boolean;
  @Field(() => String, { nullable: true }) unavailableReason!: string | null;
}

@ObjectType()
export class SavingsPayoutDecisionView {
  @Field() reference!: string;
  @Field(() => String, { nullable: true }) displayName!: string | null;
  @Field() ready!: boolean;
  @Field(() => String, { nullable: true }) providerId!: string | null;
  @Field(() => String, { nullable: true }) unavailableReason!: string | null;
  @Field() requiresRecipientSetup!: boolean;
  @Field(() => [SavingsPayoutRouteView]) routes!: SavingsPayoutRouteView[];
}

@ObjectType()
export class SavingsDeliveryItemView {
  @Field(() => ID) id!: string;
  @Field(() => ID) runId!: string;
  @Field(() => String, { nullable: true }) providerId!: string | null;
  @Field() status!: string;
  @Field() amountUnits!: string;
  @Field(() => Int) decimals!: number;
  @Field(() => String, { nullable: true }) waitReason!: string | null;
  @Field(() => String, { nullable: true }) failure!: string | null;
  @Field() settled!: boolean;
  @Field() createdAt!: string;
  @Field() updatedAt!: string;
  @Field(() => String, { nullable: true }) completedAt!: string | null;
}

@ObjectType()
export class SavingsDeliveryView {
  @Field(() => Int) decimals!: number;
  @Field(() => Int) inFlightCount!: number;
  @Field() inFlightUnits!: string;
  @Field(() => Int) waitingCount!: number;
  @Field(() => Int) failedCount!: number;
  @Field(() => Int) deliveredCount!: number;
  @Field() deliveredUnits!: string;
  @Field(() => String, { nullable: true }) oldestInFlight!: string | null;
  @Field() needsDecision!: boolean;
  @Field(() => String, { nullable: true }) treasuryAvailableUnits!: string | null;
  @Field(() => String, { nullable: true }) treasuryReservedUnits!: string | null;
  @Field() reconciled!: boolean;
  @Field(() => String, { nullable: true }) reconciliation!: string | null;
  @Field(() => [SavingsDeliveryItemView]) items!: SavingsDeliveryItemView[];
}

@InputType()
export class SavingsOperationInput {
  @Field() verb!: string;
  @Field() amountUnits!: string;
  @Field() requestKey!: string;
  @Field(() => ID, { nullable: true }) recipientAccountRef!: string | null;
  @Field(() => String, { nullable: true }) providerId!: string | null;
}

@InputType()
export class SavingsViewingKeyInput {
  @Field() providerId!: string;
  @Field(() => ID) accountRef!: string;
  @Field() epk!: string;
  @Field() iv!: string;
  @Field() ct!: string;
}

@ObjectType()
export class SavingsEarnKeyCopyView {
  @Field(() => ID) copyId!: string;
  @Field() kind!: string;
  @Field() refId!: string;
  @Field() wrappedKey!: string;
  @Field() wrapIv!: string;
  @Field(() => String, { nullable: true }) ephemeralPub!: string | null;
  @Field() createdAt!: string;
}

@ObjectType()
export class SavingsEarnSignerView {
  @Field() registered!: boolean;
  @Field(() => String, { nullable: true }) publicKey!: string | null;
  @Field(() => [SavingsEarnKeyCopyView]) copies!: SavingsEarnKeyCopyView[];
  @Field() replaceKey!: boolean;
  @Field(() => [String]) keysToEmpty!: string[];
}

@ObjectType()
export class SavingsEarnChallengeView {
  @Field() challenge!: string;
  @Field() expiresAt!: string;
}

@ObjectType()
export class SavingsEarnUnlockView {
  @Field() authenticated!: boolean;
  @Field() expiresAt!: string;
}

@ObjectType()
export class SavingsEarnDepositQuoteView {
  @Field(() => ID, { nullable: true }) operationId!: string | null;
  @Field() originKey!: string;
  @Field() amountIn!: string;
  @Field() quotedOutUnits!: string;
  @Field() minOutUnits!: string;
  @Field(() => String, { nullable: true }) depositAddress!: string | null;
  @Field(() => String, { nullable: true }) depositMemo!: string | null;
  @Field() deadline!: string;
  @Field() dry!: boolean;
}

@ObjectType()
export class SavingsEarnWithdrawalPreparedView {
  @Field(() => ID) operationId!: string;
  @Field() state!: string;
  @Field() destinationKey!: string;
  @Field() destinationAddress!: string;
  @Field() amountIn!: string;
  @Field() quotedOutUnits!: string;
  @Field() minOutUnits!: string;
  @Field() authExpiresAt!: string;
  @Field() quoteDeadline!: string;
  @Field() intentStandard!: string;
  @Field() intentPayload!: string;
  @Field() signedQuote!: string;
  @Field(() => Int) obibaFeeBps!: number;
}

@ObjectType()
export class SavingsEarnWithdrawalSubmittedView {
  @Field(() => ID) operationId!: string;
  @Field() state!: string;
  @Field(() => String, { nullable: true }) intentHash!: string | null;
}

@ObjectType()
export class SavingsEarnReconciliationView {
  @Field() reconciled!: boolean;
  @Field(() => ID) operationId!: string;
  @Field(() => String, { nullable: true }) state!: string | null;
  @Field(() => String, { nullable: true }) txRef!: string | null;
  @Field() retryable!: boolean;
  @Field(() => String, { nullable: true }) reason!: string | null;
}

@InputType()
export class SavingsEarnKeyCopyInput {
  @Field() copyId!: string;
  @Field() kind!: string;
  @Field() refId!: string;
  @Field() wrappedKey!: string;
  @Field() wrapIv!: string;
  @Field(() => String, { nullable: true }) ephemeralPub?: string | null;
}

@InputType()
export class RegisterSavingsEarnSignerInput {
  @Field() publicKey!: string;
  @Field() challenge!: string;
  @Field() signature!: string;
  @Field(() => SavingsEarnKeyCopyInput) passkeyCopy!: SavingsEarnKeyCopyInput;
  @Field(() => SavingsEarnKeyCopyInput, { nullable: true }) kitCopy?: SavingsEarnKeyCopyInput | null;
}

@InputType()
export class ReplaceSavingsEarnSignerInput {
  @Field() publicKey!: string;
  @Field() challenge!: string;
  @Field() signature!: string;
  @Field() previousSignature!: string;
  @Field(() => SavingsEarnKeyCopyInput) passkeyCopy!: SavingsEarnKeyCopyInput;
}

@InputType()
export class PrepareSavingsEarnMoveInput {
  @Field() fromPublicKey!: string;
  @Field() place!: string;
  @Field(() => ID) requestKey!: string;
}

@InputType()
export class PrepareSavingsSendInput {
  @Field(() => ID) recipientAccountRef!: string;
  @Field() amountUnits!: string;
  @Field(() => ID) requestKey!: string;
  @Field(() => ID, { nullable: true }) moneyRequestId?: string | null;
  @Field(() => ID, { nullable: true }) pendingPaymentId?: string | null;
}

@ObjectType()
export class HeldSavingsSendView {
  @Field(() => ID) paymentId!: string;
  @Field(() => Int) expiresAt!: number;
}

@InputType()
export class SavingsEarnDepositQuoteInput {
  @Field() originKey!: string;
  @Field() amountUnits!: string;
  @Field() refundAddress!: string;
  @Field({ defaultValue: true }) dry!: boolean;
  @Field(() => ID, { nullable: true }) requestKey?: string | null;
  @Field({ defaultValue: 'EARN' }) into!: string;
}

@InputType()
export class PrepareSavingsEarnSwitchInput {
  @Field() on!: boolean;
  @Field() amountUnits!: string;
  @Field(() => ID) requestKey!: string;
}

@ObjectType()
export class SavingsEarnPositionView {
  @Field() on!: boolean;
  @Field(() => Int) decimals!: number;
  @Field(() => String, { nullable: true }) balanceUnits!: string | null;
  @Field(() => String, { nullable: true }) earningUnits!: string | null;
  @Field(() => String, { nullable: true }) earningShares!: string | null;
  @Field() needsUnlock!: boolean;
}

@InputType()
export class PrepareSavingsEarnWithdrawalInput {
  @Field() destinationKey!: string;
  @Field() shareAmountUnits!: string;
  @Field() destinationAddress!: string;
  @Field(() => ID) requestKey!: string;
  @Field({ defaultValue: 'EARN' }) from!: string;
}

@Resolver()
export class SavingsResolver {
  constructor(
    private readonly providers: SavingsProviders,
    private readonly audit: AuditService,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(PRIVATE_BALANCES) private readonly balances: PrivateBalances,
  ) {}

  private context(req: ObibaRequest): SavingsContext {
    const identity = identityOf(req);
    return {
      uid: identity.uid,
      scope: 'PERSONAL',
      businessId: null,
      businessActions: [],
      email: identity.email,
      emailVerified: identity.emailVerified,
      authTime: identity.authTime,
    };
  }

  private async businessContext(req: ObibaRequest, businessIdRaw: string, needs: readonly string[]): Promise<SavingsContext> {
    const businessId = businessIdRaw.trim();
    if (!BUSINESS_ID.test(businessId)) throw appError('BAD_INPUT', 'businessId');
    const identity = identityOf(req);
    const actions = await readBusinessActions(this.pool, identity.uid, businessId);
    if (!actions.includes('business.view')) throw appError('FORBIDDEN', 'businessId');
    if (!needs.some((need) => actions.includes(need))) throw appError('FORBIDDEN', 'businessId');
    return businessSavingsContext(identity.uid, businessId, actions);
  }

  private providerView(account: SavingsAccountDescriptor): SavingsProviderView {
    return {
      providerId: account.providerId,
      accountRef: account.accountRef,
      accountAddress: account.accountAddress,
      status: account.status,
      deviceFlow: account.deviceFlow,
      addableUnits: account.addableUnits,
      balanceSource: account.balanceSource,
      custody: account.custody,
      maturity: account.maturity,
      decimals: account.asset.decimals,
      supportedVerbs: [...account.supportedVerbs],
      unavailableReason: account.unavailableReason,
    };
  }

  @Query(() => SavingsAccountView)
  @RateLimit('savings_read')
  async savingsAccount(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID, nullable: true }) businessId?: string | null,
  ): Promise<SavingsAccountView> {
    const ctx = businessId ? await this.businessContext(req, businessId, ['business.view']) : this.context(req);
    const { accounts, ready } = await this.providers.registry.describeAccounts(ctx);
    return {
      ready,
      decimals: accounts.reduce((max, a) => Math.max(max, a.asset.decimals), 0) || 6,
      providers: accounts.map((a) => this.providerView(a)),
    };
  }

  @Query(() => SavingsBalanceView)
  @RateLimit('savings_read')
  async savingsBalance(@Context('req') req: ObibaRequest): Promise<SavingsBalanceView> {
    const ctx = this.context(req);
    const { balance } = await this.providers.registry.aggregate(ctx);
    return {
      decimals: balance.decimals,
      availableUnits: balance.availableUnits,
      pendingUnits: balance.pendingUnits,
      confirmedUnits: balance.confirmedUnits,
      unshieldedUnits: balance.unshieldedUnits,
      totalUnits: balance.totalUnits,
      complete: balance.complete,
      sources: balance.sources.map((s) => ({
        providerId: s.providerId,
        decimals: s.decimals,
        availableUnits: s.availableUnits,
        pendingUnits: s.pendingUnits,
        confirmedUnits: s.confirmedUnits,
        unshieldedUnits: s.unshieldedUnits,
        source: s.source,
        verifiedAt: s.verifiedAt,
        counted: s.counted,
        unavailableReason: s.unavailableReason,
        needsUnlock: s.needsUnlock,
      })),
    };
  }

  @Query(() => [SavingsActivityView])
  @RateLimit('savings_read')
  async savingsHistory(
    @Context('req') req: ObibaRequest,
    @Args('limit', { type: () => Int, defaultValue: 25 }) limit: number,
  ): Promise<SavingsActivityView[]> {
    const ctx = this.context(req);
    const capped = Math.max(1, Math.min(limit, 50));
    const entries = await this.providers.registry.readHistory(ctx, capped);
    return entries.map((e) => ({
      id: e.id,
      providerId: e.providerId,
      verb: e.verb,
      amountUnits: e.amountUnits,
      decimals: e.decimals,
      state: e.state,
      txRef: e.txRef,
      explorerUrl: e.explorerUrl,
      occurredAt: e.occurredAt,
      person: e.person,
      requested: e.requested,
    }));
  }

  @Query(() => [SavingsPayoutDecisionView])
  @RateLimit('savings_read')
  async savingsPayoutRoutes(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('employeeIds', { type: () => [ID] }) employeeIds: string[],
  ): Promise<SavingsPayoutDecisionView[]> {
    const ctx = await this.businessContext(req, businessId, ['payroll.prepare', 'treasury.manage']);
    if (employeeIds.length === 0 || employeeIds.length > 200) throw appError('BAD_INPUT', 'employeeIds');
    const asked = [...new Set(employeeIds.map((value) => value.trim()))];
    if (asked.length !== employeeIds.length || asked.some((value) => !UUID.test(value))) {
      throw appError('BAD_INPUT', 'employeeIds');
    }
    const desk = this.balances.service?.desk;
    if (!desk) throw appError('SERVICE_PAUSED', 'savings');
    const targets = await desk
      .confidentialPayoutTargets(
        { uid: ctx.uid, email: ctx.email, emailVerified: ctx.emailVerified, authTime: ctx.authTime },
        ctx.businessId!,
        asked,
      )
      .catch(() => null);
    if (!targets) throw appError('SERVICE_PAUSED', 'savings');
    const named = new Map(targets.map((target) => [target.employeeId, target]));
    const decisions = await this.guard(() =>
      this.providers.registry.resolvePayoutRoutes(
        ctx,
        targets
          .filter((target) => target.payable)
          .map((target) => ({ reference: target.employeeId, uid: target.uid, handle: null })),
      ),
    );
    const resolved = new Map(decisions.map((decision) => [decision.reference, decision]));
    return asked.map((reference) => {
      const target = named.get(reference) ?? null;
      const decision = resolved.get(reference) ?? null;
      if (!target || !target.payable || !decision) {
        return {
          reference,
          displayName: target?.name ?? null,
          ready: false,
          providerId: null,
          unavailableReason: target ? 'not_an_obiba_account' : 'unknown_recipient',
          requiresRecipientSetup: false,
          routes: [],
        };
      }
      return {
        reference,
        displayName: target.name,
        ready: decision.chosen !== null,
        providerId: decision.chosen?.providerId ?? null,
        unavailableReason: decision.chosen
          ? null
          : (decision.routes.find((route) => route.unavailableReason)?.unavailableReason ?? 'no_provider'),
        requiresRecipientSetup: decision.chosen === null && decision.routes.some((route) => route.requiresRecipientSetup),
        routes: decision.routes.map((route) => ({
          providerId: route.providerId,
          reference: route.reference,
          ready: route.ready,
          requiresRecipientSetup: route.requiresRecipientSetup,
          unavailableReason: route.unavailableReason,
        })),
      };
    });
  }

  @Query(() => SavingsDeliveryView)
  @RateLimit('savings_read')
  async savingsDelivery(
    @Context('req') req: ObibaRequest,
    @Args('businessId', { type: () => ID }) businessId: string,
    @Args('limit', { type: () => Int, defaultValue: 25 }) limit: number,
  ): Promise<SavingsDeliveryView> {
    const ctx = await this.businessContext(req, businessId, ['payroll.view', 'treasury.manage']);
    const capped = Math.max(1, Math.min(limit, 100));
    const read = await withUserTx(this.pool, ctx.uid, async (client) => {
      const totals = await client.query<{
        in_flight_count: number;
        in_flight_units: string;
        waiting_count: number;
        failed_count: number;
        delivered_count: number;
        delivered_units: string;
        oldest_in_flight: Date | null;
      }>('select * from ops.business_confidential_payout_totals($1)', [ctx.businessId]);
      const rows = await client.query<{
        payout_id: string;
        run_id: string;
        provider_id: string | null;
        units: string;
        status: string;
        wait_reason: string | null;
        failure: string | null;
        tx_hash: string | null;
        created_at: Date;
        updated_at: Date;
        completed_at: Date | null;
      }>('select * from ops.business_confidential_payouts($1, $2)', [ctx.businessId, capped]);
      return { totals: totals.rows[0] ?? null, rows: rows.rows };
    }).catch(() => null);
    if (!read || !read.totals) throw appError('SERVICE_PAUSED', 'savings');
    const treasury = ctx.businessId
      ? await this.balances.service?.desk.inspectBusinessPrivacy(ctx.businessId).catch(() => null)
      : null;
    const inFlight = BigInt(read.totals.in_flight_units || '0');
    const reserved = treasury ? BigInt(treasury.reservedUnits || '0') : null;
    return {
      decimals: TREASURY_DECIMALS,
      inFlightCount: Number(read.totals.in_flight_count ?? 0),
      inFlightUnits: inFlight.toString(),
      waitingCount: Number(read.totals.waiting_count ?? 0),
      failedCount: Number(read.totals.failed_count ?? 0),
      deliveredCount: Number(read.totals.delivered_count ?? 0),
      deliveredUnits: BigInt(read.totals.delivered_units || '0').toString(),
      oldestInFlight: read.totals.oldest_in_flight?.toISOString() ?? null,
      needsDecision: Number(read.totals.failed_count ?? 0) > 0,
      treasuryAvailableUnits: treasury ? BigInt(treasury.availableUnits || '0').toString() : null,
      treasuryReservedUnits: reserved === null ? null : reserved.toString(),
      reconciled: reserved !== null && reserved >= inFlight,
      reconciliation: reserved === null ? 'unknown' : reserved >= inFlight ? null : 'reserve_short',
      items: read.rows.map((row) => ({
        id: row.payout_id,
        runId: row.run_id,
        providerId: row.provider_id,
        status: row.status,
        amountUnits: BigInt(row.units || '0').toString(),
        decimals: TREASURY_DECIMALS,
        waitReason: row.wait_reason,
        failure: row.failure,
        settled: row.status === 'COMPLETED',
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        completedAt: row.completed_at?.toISOString() ?? null,
      })),
    };
  }

  @Query(() => SavingsRoutesView)
  @RateLimit('lookup')
  async savingsRecipientRoutes(
    @Context('req') req: ObibaRequest,
    @Args('query') query: string,
  ): Promise<SavingsRoutesView> {
    const ctx = this.context(req);
    const resolutions = await this.providers.registry.resolveRecipient(ctx, query);
    const first = resolutions.find((r) => r.ready) ?? resolutions.find((r) => r.handle !== null) ?? null;
    return {
      handle: first?.handle ?? null,
      displayName: first?.displayName ?? null,
      ready: resolutions.some((r) => r.ready),
      routes: resolutions.map((r) => ({ providerId: r.providerId, accountRef: r.accountRef, ready: r.ready })),
    };
  }

  @Query(() => [SavingsCustodyView])
  @RateLimit('savings_read')
  async savingsViewingKeyCustody(@Context('req') req: ObibaRequest): Promise<SavingsCustodyView[]> {
    const ctx = this.context(req);
    const providers = this.providers.registry.list().filter((p) => typeof p.describeViewingKeyCustody === 'function');
    return Promise.all(
      providers.map(async (provider) => {
        const custody = await provider
          .describeViewingKeyCustody!(ctx)
          .catch(() => ({ providerId: provider.id, custodianPublicKey: null, compatible: false, unavailableReason: 'unreachable' }));
        return {
          providerId: custody.providerId,
          custodianPublicKey: custody.custodianPublicKey,
          compatible: custody.compatible,
          unavailableReason: custody.unavailableReason,
        };
      }),
    );
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async submitSavingsViewingKey(
    @Context('req') req: ObibaRequest,
    @Args('input') input: SavingsViewingKeyInput,
  ): Promise<boolean> {
    const ctx = this.context(req);
    if (!UUID.test(input.accountRef)) throw appError('BAD_INPUT', 'accountRef');
    const provider = this.provider(input.providerId);
    if (!provider.submitViewingKey) throw appError('BAD_INPUT', 'providerId');
    return provider.submitViewingKey(ctx, {
      accountRef: input.accountRef,
      payload: { epk: input.epk, iv: input.iv, ct: input.ct },
    });
  }

  @Query(() => [SavingsBackgroundSyncView])
  @RateLimit('savings_read')
  async savingsBackgroundSync(@Context('req') req: ObibaRequest): Promise<SavingsBackgroundSyncView[]> {
    const ctx = this.context(req);
    const providers = this.providers.registry.list().filter((p) => typeof p.readBackgroundSync === 'function');
    return Promise.all(
      providers.map(async (provider) => {
        const read = await provider.readBackgroundSync!(ctx).catch(() => null);
        return read ?? {
          providerId: provider.id, supported: false, enabled: false, decidedAt: null,
          keyStored: false, unavailableReason: 'unreachable',
        };
      }),
    );
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async setSavingsBackgroundSync(
    @Context('req') req: ObibaRequest,
    @Args('enabled') enabled: boolean,
  ): Promise<boolean> {
    const ctx = this.context(req);
    const providers = this.providers.registry.list().filter((p) => typeof p.setBackgroundSync === 'function');
    if (providers.length === 0) throw appError('BAD_INPUT', 'enabled');
    const changed = await Promise.all(
      providers.map((provider) => provider.setBackgroundSync!(ctx, enabled).catch(() => false)),
    );
    if (changed.some(Boolean)) {
      await this.audit.record({
        actor: ctx.uid,
        action: 'savings.background_sync',
        outcome: 'ALLOWED',
        details: { enabled },
      });
    }
    return changed.some(Boolean);
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_read')
  async endSavingsSession(@Context('req') req: ObibaRequest): Promise<boolean> {
    const ctx = this.context(req);
    const providers = this.providers.registry.list().filter((p) => typeof p.endSession === 'function');
    const ended = await Promise.all(providers.map((provider) => provider.endSession!(ctx).catch(() => false)));
    if (ended.some(Boolean)) {
      await this.audit.record({ actor: ctx.uid, action: 'savings.session.end', outcome: 'ALLOWED' });
    }
    return true;
  }

  @Query(() => Boolean)
  @RateLimit('savings_read')
  async savingsAddReady(@Context('req') req: ObibaRequest, @Args('providerId') providerId: string): Promise<boolean> {
    const ctx = this.context(req);
    const provider = this.providers.registry.list().find((entry) => entry.id === providerId);
    return provider?.addReady?.(ctx) ?? false;
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_read')
  async cancelSavingsAdd(@Context('req') req: ObibaRequest, @Args('providerId') providerId: string): Promise<boolean> {
    const ctx = this.context(req);
    const provider = this.providers.registry.list().find((entry) => entry.id === providerId);
    if (!provider?.cancelAdd) throw appError('BAD_INPUT', 'providerId');
    const returned = await provider.cancelAdd(ctx);
    await this.audit.record({ actor: ctx.uid, action: 'savings.add.cancel', target: providerId, outcome: 'ALLOWED', details: { returned } });
    return returned;
  }

  @Mutation(() => SavingsOperationView)
  @RateLimit('money')
  async prepareSavingsOperation(
    @Context('req') req: ObibaRequest,
    @Args('input') input: SavingsOperationInput,
  ): Promise<SavingsOperationView> {
    const ctx = this.context(req);
    const verb = this.verb(input.verb);
    if (!UNITS.test(input.amountUnits) || BigInt(input.amountUnits) <= 0n) throw appError('BAD_INPUT', 'amountUnits');
    if (!UUID.test(input.requestKey)) throw appError('BAD_INPUT', 'requestKey');
    if ((verb === 'SEND') !== Boolean(input.recipientAccountRef)) throw appError('BAD_INPUT', 'recipientAccountRef');
    if (input.recipientAccountRef && !UUID.test(input.recipientAccountRef)) throw appError('BAD_INPUT', 'recipientAccountRef');
    const handle = await this.guard(() =>
      this.providers.registry.prepareOperation(
        ctx,
        {
          verb,
          amountUnits: input.amountUnits,
          decimals: 0,
          requestKey: input.requestKey,
          recipientAccountRef: input.recipientAccountRef,
          destinationAddress: null,
        },
        input.providerId,
      ),
    );
    await this.audit.record({
      actor: ctx.uid,
      action: 'savings.prepare',
      target: handle.operationId,
      outcome: 'ALLOWED',
      details: { providerId: handle.providerId, verb },
    });
    return {
      providerId: handle.providerId,
      operationId: handle.operationId,
      state: handle.state,
      verb: handle.verb,
      amountUnits: handle.amountUnits,
      decimals: handle.decimals,
      requiresDeviceAuthorization: handle.requiresDeviceAuthorization,
      deviceFlow: handle.deviceFlow,
    };
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async executeSavingsOperation(
    @Context('req') req: ObibaRequest,
    @Args('providerId') providerId: string,
    @Args('operationId', { type: () => ID }) operationId: string,
  ): Promise<boolean> {
    const ctx = this.context(req);
    if (!UUID.test(operationId)) throw appError('BAD_INPUT', 'operationId');
    const provider = this.provider(providerId);
    if (!provider.executeOperation) throw appError('BAD_INPUT', 'providerId');
    return this.guard(() => provider.executeOperation!(ctx, operationId));
  }

  @Mutation(() => SavingsEarnWithdrawalPreparedView)
  @KillSwitch('transfers')
  @RateLimit('money')
  async prepareSavingsSend(
    @Context('req') req: ObibaRequest,
    @Args('input') input: PrepareSavingsSendInput,
  ): Promise<SavingsEarnWithdrawalPreparedView> {
    const ctx = this.context(req);
    if (!UNITS.test(input.amountUnits) || BigInt(input.amountUnits) <= 0n) throw appError('BAD_INPUT', 'amountUnits');
    if (!UUID.test(input.requestKey)) throw appError('BAD_INPUT', 'requestKey');
    if (!UUID.test(input.recipientAccountRef)) throw appError('BAD_INPUT', 'recipientAccountRef');
    if (input.moneyRequestId && !isHexId(input.moneyRequestId)) throw appError('BAD_INPUT', 'moneyRequestId');
    if (input.pendingPaymentId && !isHexId(input.pendingPaymentId)) throw appError('BAD_INPUT', 'pendingPaymentId');
    const prepared = await this.guard(() =>
      this.providers.nearEarn.prepareSend(ctx, {
        recipientRef: input.recipientAccountRef,
        amountUnits: input.amountUnits,
        requestKey: input.requestKey,
        moneyRequestId: input.moneyRequestId ?? null,
        pendingPaymentId: input.pendingPaymentId ?? null,
      }),
    );
    await this.audit.record({ actor: ctx.uid, action: 'savings.send.prepare', target: prepared.operationId, outcome: 'ALLOWED' });
    return prepared;
  }

  @Mutation(() => HeldSavingsSendView)
  @KillSwitch('transfers')
  @RateLimit('money')
  async holdSavingsSend(
    @Context('req') req: ObibaRequest,
    @Args('clientId') clientId: string,
    @Args('to') to: string,
    @Args('units') units: string,
    @Args('moneyRequestId', { type: () => ID, nullable: true }) moneyRequestId: string | null,
  ): Promise<HeldSavingsSendView> {
    const ctx = this.context(req);
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(clientId)) throw appError('BAD_INPUT', 'clientId');
    if (!UNITS.test(units) || BigInt(units) <= 0n) throw appError('BAD_INPUT', 'units');
    if (moneyRequestId && !isHexId(moneyRequestId)) throw appError('BAD_INPUT', 'moneyRequestId');
    const asked = classifyRecipient(to);
    if (asked.by !== 'handle') throw appError('BAD_INPUT', 'to');
    const held = await this.guard(() => this.providers.nearEarn.holdSend(ctx, { clientId, to: asked.value, units, moneyRequestId: moneyRequestId ?? null }));
    await this.audit.record({ actor: ctx.uid, action: 'savings.send.hold', target: held.paymentId, outcome: 'ALLOWED' });
    return held;
  }

  @Query(() => SavingsEarnSignerView)
  @RateLimit('savings_read')
  async savingsEarnSigner(@Context('req') req: ObibaRequest): Promise<SavingsEarnSignerView> {
    const ctx = this.context(req);
    const { signer, copies, keys } = await this.guard(() => this.providers.nearEarn.readSignerRecord(ctx));
    return {
      registered: signer !== null,
      publicKey: signer?.publicKey ?? null,
      replaceKey: keys.due,
      keysToEmpty: keys.old.filter((o) => o.emptiedAt === null).map((o) => o.publicKey),
      copies: copies.map((copy) => ({
        copyId: copy.copyId,
        kind: copy.kind,
        refId: copy.refId,
        wrappedKey: copy.wrappedKey,
        wrapIv: copy.wrapIv,
        ephemeralPub: copy.ephemeralPub,
        createdAt: copy.createdAt,
      })),
    };
  }

  @Mutation(() => SavingsEarnChallengeView)
  @RateLimit('money')
  async requestSavingsEarnSignerChallenge(
    @Context('req') req: ObibaRequest,
    @Args('publicKey') publicKey: string,
  ): Promise<SavingsEarnChallengeView> {
    const ctx = this.context(req);
    return this.guard(() => this.providers.nearEarn.issueSignerChallenge(ctx, publicKey.trim()));
  }

  @Mutation(() => SavingsEarnSignerView)
  @RateLimit('money')
  @AddsMoney('EARN')
  async registerSavingsEarnSigner(
    @Context('req') req: ObibaRequest,
    @Args('input') input: RegisterSavingsEarnSignerInput,
  ): Promise<SavingsEarnSignerView> {
    const ctx = this.context(req);
    if (input.passkeyCopy.kind !== 'passkey' || (input.kitCopy && input.kitCopy.kind !== 'kit')) {
      throw appError('BAD_INPUT', 'kind');
    }
    await this.guard(() =>
      this.providers.nearEarn.registerSigner(ctx, {
        publicKey: input.publicKey.trim(),
        challenge: input.challenge,
        signature: input.signature.trim(),
        passkeyCopy: {
          copyId: input.passkeyCopy.copyId,
          kind: 'passkey',
          refId: input.passkeyCopy.refId,
          wrappedKey: input.passkeyCopy.wrappedKey,
          wrapIv: input.passkeyCopy.wrapIv,
          ephemeralPub: null,
        },
        kitCopy: input.kitCopy
          ? {
              copyId: input.kitCopy.copyId,
              kind: 'kit',
              refId: input.kitCopy.refId,
              wrappedKey: input.kitCopy.wrappedKey,
              wrapIv: input.kitCopy.wrapIv,
              ephemeralPub: input.kitCopy.ephemeralPub ?? null,
            }
          : null,
      }),
    );
    await this.audit.record({ actor: ctx.uid, action: 'savings.earn.signer.register', outcome: 'ALLOWED' });
    return this.savingsEarnSigner(req);
  }

  @Mutation(() => SavingsEarnChallengeView)
  @RateLimit('money')
  async requestSavingsEarnKeyCopySave(
    @Context('req') req: ObibaRequest,
    @Args('input') input: SavingsEarnKeyCopyInput,
  ): Promise<SavingsEarnChallengeView> {
    const ctx = this.context(req);
    const copy = this.earnKeyCopy(input);
    return this.guard(() => this.providers.nearEarn.issueKeyCopyChallenge(ctx, { action: 'save', copy }));
  }

  @Mutation(() => SavingsEarnChallengeView)
  @RateLimit('money')
  async requestSavingsEarnKeyCopyDelete(
    @Context('req') req: ObibaRequest,
    @Args('copyId') copyId: string,
  ): Promise<SavingsEarnChallengeView> {
    const ctx = this.context(req);
    return this.guard(() => this.providers.nearEarn.issueKeyCopyChallenge(ctx, { action: 'delete', copyId }));
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async saveSavingsEarnKeyCopy(
    @Context('req') req: ObibaRequest,
    @Args('input') input: SavingsEarnKeyCopyInput,
    @Args('challenge') challenge: string,
    @Args('signature') signature: string,
  ): Promise<boolean> {
    const ctx = this.context(req);
    const copy = this.earnKeyCopy(input);
    const saved = await this.guard(() => this.providers.nearEarn.saveKeyCopy(ctx, copy, { challenge, signature: signature.trim() }));
    await this.audit.record({ actor: ctx.uid, action: 'savings.earn.key_copy.save', outcome: 'ALLOWED', details: { kind: input.kind } });
    return saved;
  }

  @Mutation(() => Boolean)
  @RateLimit('money')
  async deleteSavingsEarnKeyCopy(
    @Context('req') req: ObibaRequest,
    @Args('copyId') copyId: string,
    @Args('challenge') challenge: string,
    @Args('signature') signature: string,
  ): Promise<boolean> {
    const ctx = this.context(req);
    const deleted = await this.guard(() => this.providers.nearEarn.deleteKeyCopy(ctx, copyId, { challenge, signature: signature.trim() }));
    if (deleted) {
      await this.audit.record({ actor: ctx.uid, action: 'savings.earn.key_copy.delete', outcome: 'ALLOWED' });
    }
    return deleted;
  }

  @Mutation(() => SavingsEarnUnlockView)
  @RateLimit('money')
  async unlockSavingsEarn(
    @Context('req') req: ObibaRequest,
    @Args('signedDataJson') signedDataJson: string,
  ): Promise<SavingsEarnUnlockView> {
    const ctx = this.context(req);
    const signedData = this.parseJson(signedDataJson, 'signedDataJson');
    const unlocked = await this.guard(() => this.providers.nearEarn.authenticateSession(ctx, signedData));
    await this.audit.record({ actor: ctx.uid, action: 'savings.earn.unlock', outcome: 'ALLOWED' });
    return unlocked;
  }

  @Mutation(() => SavingsEarnDepositQuoteView)
  @RateLimit('money')
  @AddsMoney('EARN')
  async quoteSavingsEarnDeposit(
    @Context('req') req: ObibaRequest,
    @Args('input') input: SavingsEarnDepositQuoteInput,
  ): Promise<SavingsEarnDepositQuoteView> {
    const ctx = this.context(req);
    if (!UNITS.test(input.amountUnits) || BigInt(input.amountUnits) <= 0n) throw appError('BAD_INPUT', 'amountUnits');
    if (!input.dry && !input.requestKey) throw appError('BAD_INPUT', 'requestKey');
    if (input.requestKey && !UUID.test(input.requestKey)) throw appError('BAD_INPUT', 'requestKey');
    const quote = await this.guard(() =>
      this.providers.nearEarn.quoteEarnDeposit(ctx, {
        originKey: input.originKey.trim(),
        amountUnits: input.amountUnits,
        refundAddress: input.refundAddress.trim(),
        dry: input.dry,
        requestKey: input.requestKey ?? undefined,
        into: this.earnPlace(input.into, 'into'),
      }),
    );
    if (!input.dry && quote.operationId) {
      await this.audit.record({
        actor: ctx.uid,
        action: 'savings.earn.deposit.prepare',
        target: quote.operationId,
        outcome: 'ALLOWED',
      });
    }
    return quote;
  }

  @Mutation(() => SavingsEarnWithdrawalPreparedView)
  @RateLimit('money')
  async prepareSavingsEarnWithdrawal(
    @Context('req') req: ObibaRequest,
    @Args('input') input: PrepareSavingsEarnWithdrawalInput,
  ): Promise<SavingsEarnWithdrawalPreparedView> {
    const ctx = this.context(req);
    if (!UNITS.test(input.shareAmountUnits) || BigInt(input.shareAmountUnits) <= 0n) throw appError('BAD_INPUT', 'shareAmountUnits');
    if (!UUID.test(input.requestKey)) throw appError('BAD_INPUT', 'requestKey');
    const prepared = await this.guard(() =>
      this.providers.nearEarn.prepareEarnWithdrawal(ctx, {
        destinationKey: input.destinationKey.trim(),
        shareAmountUnits: input.shareAmountUnits,
        destinationAddress: input.destinationAddress.trim(),
        requestKey: input.requestKey,
        from: this.earnPlace(input.from, 'from'),
      }),
    );
    await this.audit.record({
      actor: ctx.uid,
      action: 'savings.earn.withdraw.prepare',
      target: prepared.operationId,
      outcome: 'ALLOWED',
    });
    return prepared;
  }

  @Mutation(() => SavingsEarnWithdrawalSubmittedView)
  @RateLimit('money')
  async submitSavingsEarnWithdrawal(
    @Context('req') req: ObibaRequest,
    @Args('operationId', { type: () => ID }) operationId: string,
    @Args('signedDataJson') signedDataJson: string,
  ): Promise<SavingsEarnWithdrawalSubmittedView> {
    const ctx = this.context(req);
    if (!UUID.test(operationId)) throw appError('BAD_INPUT', 'operationId');
    const signedData = this.parseJson(signedDataJson, 'signedDataJson');
    const result = await this.guard(() => this.providers.nearEarn.submitEarnWithdrawal(ctx, operationId, signedData));
    await this.audit.record({
      actor: ctx.uid,
      action: 'savings.earn.withdraw.submit',
      target: result.operationId,
      outcome: 'ALLOWED',
    });
    return result;
  }

  @Mutation(() => SavingsEarnReconciliationView)
  @RateLimit('savings_read')
  async reconcileSavingsEarnOperation(
    @Context('req') req: ObibaRequest,
    @Args('operationId', { type: () => ID }) operationId: string,
  ): Promise<SavingsEarnReconciliationView> {
    const ctx = this.context(req);
    if (!UUID.test(operationId)) throw appError('BAD_INPUT', 'operationId');
    const res = await this.guard(() => this.providers.nearEarn.reconcile(ctx, operationId));
    return res.reconciled
      ? { reconciled: true, operationId: res.operationId, state: res.state, txRef: res.txRef, retryable: false, reason: res.reason ?? null }
      : { reconciled: false, operationId: res.operationId, state: null, txRef: null, retryable: res.retryable, reason: res.reason };
  }

  @Query(() => SavingsEarnPositionView)
  @RateLimit('savings_read')
  async savingsEarnPosition(@Context('req') req: ObibaRequest): Promise<SavingsEarnPositionView> {
    const ctx = this.context(req);
    return this.guard(() => this.providers.nearEarn.readPosition(ctx));
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_read')
  async setSavingsEarn(@Context('req') req: ObibaRequest, @Args('on') on: boolean): Promise<boolean> {
    const ctx = this.context(req);
    const saved = await this.guard(() => this.providers.nearEarn.setEarnOn(ctx, on));
    await this.audit.record({ actor: ctx.uid, action: on ? 'savings.earn.on' : 'savings.earn.off', outcome: 'ALLOWED' });
    return saved;
  }

  @Mutation(() => SavingsEarnWithdrawalPreparedView)
  @RateLimit('money')
  async prepareSavingsEarnSwitch(
    @Context('req') req: ObibaRequest,
    @Args('input') input: PrepareSavingsEarnSwitchInput,
  ): Promise<SavingsEarnWithdrawalPreparedView> {
    const ctx = this.context(req);
    if (!UNITS.test(input.amountUnits) || BigInt(input.amountUnits) <= 0n) throw appError('BAD_INPUT', 'amountUnits');
    if (!UUID.test(input.requestKey)) throw appError('BAD_INPUT', 'requestKey');
    const prepared = await this.guard(() => this.providers.nearEarn.prepareSwitch(ctx, input));
    await this.audit.record({ actor: ctx.uid, action: 'savings.earn.switch.prepare', target: prepared.operationId, outcome: 'ALLOWED' });
    return prepared;
  }

  @Mutation(() => SavingsEarnSignerView)
  @RateLimit('savings_step')
  async replaceSavingsEarnSigner(
    @Context('req') req: ObibaRequest,
    @Args('input') input: ReplaceSavingsEarnSignerInput,
  ): Promise<SavingsEarnSignerView> {
    const ctx = this.context(req);
    await this.guard(() =>
      this.providers.nearEarn.replaceSigner(ctx, {
        publicKey: input.publicKey.trim(),
        challenge: input.challenge,
        signature: input.signature.trim(),
        previousSignature: input.previousSignature.trim(),
        passkeyCopy: this.earnKeyCopy(input.passkeyCopy),
      }),
    );
    await this.audit.record({ actor: ctx.uid, action: 'savings.earn.signer.replace', outcome: 'ALLOWED' });
    return this.savingsEarnSigner(req);
  }

  @Mutation(() => SavingsEarnWithdrawalPreparedView, { nullable: true })
  @RateLimit('savings_step')
  async prepareSavingsEarnMove(
    @Context('req') req: ObibaRequest,
    @Args('input') input: PrepareSavingsEarnMoveInput,
  ): Promise<SavingsEarnWithdrawalPreparedView | null> {
    const ctx = this.context(req);
    if (!UUID.test(input.requestKey)) throw appError('BAD_INPUT', 'requestKey');
    const prepared = await this.guard(() =>
      this.providers.nearEarn.prepareMove(ctx, { fromPublicKey: input.fromPublicKey.trim(), place: this.earnPlace(input.place, 'place'), requestKey: input.requestKey }),
    );
    if (prepared) await this.audit.record({ actor: ctx.uid, action: 'savings.earn.move.prepare', target: prepared.operationId, outcome: 'ALLOWED' });
    return prepared;
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_step')
  async finishSavingsEarnMove(@Context('req') req: ObibaRequest, @Args('fromPublicKey') fromPublicKey: string): Promise<boolean> {
    const ctx = this.context(req);
    return this.guard(() => this.providers.nearEarn.finishMove(ctx, fromPublicKey.trim()));
  }

  private earnPlace(value: string, field: string): 'BALANCE' | 'EARN' {
    if (value !== 'BALANCE' && value !== 'EARN') throw appError('BAD_INPUT', field);
    return value;
  }

  private earnKeyCopy(input: SavingsEarnKeyCopyInput): EarnKeyCopyInput {
    if (input.kind !== 'passkey' && input.kind !== 'kit') throw appError('BAD_INPUT', 'kind');
    return {
      copyId: input.copyId,
      kind: input.kind,
      refId: input.refId,
      wrappedKey: input.wrappedKey,
      wrapIv: input.wrapIv,
      ephemeralPub: input.kind === 'kit' ? (input.ephemeralPub ?? null) : null,
    };
  }

  private parseJson(raw: string, field: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      throw appError('BAD_INPUT', field);
    }
  }

  private verb(raw: string): SavingsVerb {
    if (raw !== 'ADD' && raw !== 'SEND' && raw !== 'WITHDRAW') throw appError('BAD_INPUT', 'verb');
    return raw;
  }

  private provider(providerId: string) {
    try {
      return this.providers.registry.get(providerId);
    } catch {
      throw appError('BAD_INPUT', 'providerId');
    }
  }

  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof OneClickError) {
        if (error.code === 'ONECLICK_UNAVAILABLE' || error.code === 'SESSION_EXPIRED') throw appError('SERVICE_PAUSED', 'savings');
        throw appError('BAD_INPUT', error.code === 'RECIPIENT_INVALID' ? 'address' : 'amount');
      }
      if (error instanceof SavingsError) {
        if (error.code === 'NEEDS_UNLOCK') throw appError('STEP_UP_REQUIRED', 'savings');
        if (error.code === 'OPERATION_IN_PROGRESS') throw appError('CONFLICT', 'savings');
        if (
          error.code === 'NO_PROVIDER_FOR_VERB' ||
          error.code === 'ACCOUNT_NOT_READY' ||
          error.code === 'NO_PROVIDER_FOR_PAYOUT' ||
          error.code === 'PROVIDER_NOT_CONFIGURED' ||
          error.code === 'BALANCE_UNAVAILABLE'
        ) {
          throw appError('SERVICE_PAUSED', 'savings');
        }
        if (error.code === 'SCOPE_UNSUPPORTED' || error.code === 'SCOPE_MISMATCH') throw appError('BAD_INPUT', 'businessId');
        throw appError('BAD_INPUT', 'providerId');
      }
      throw error;
    }
  }
}
