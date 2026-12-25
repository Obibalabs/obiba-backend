import { Inject } from '@nestjs/common';
import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { BusinessError, RelayRejected, parseInvocation } from '@obiba/confidential';
import { withUserTx } from '@obiba/db';
import { publishUserEvents } from '@obiba/domain';
import type { SavingsContext } from '@obiba/intents';
import { networkDrawPayload, savingsWebAuthnSignature } from '@obiba/starknet-service';
import { appError } from '../errors';
import { InvocationInput } from '../graphql/types';
import { AuditService } from '../infra/audit';
import { PG_POOL, PRIVATE_BALANCES, REDIS } from '../infra/tokens';
import { Approvals } from '../security/approvals';
import { RateLimit } from '../security/decorators';
import { KillSwitch } from '../security/kill-switch';
import { identityOf, type ObibaRequest } from '../security/request';
import { readSpendingPlan } from './network-draws.resolver';
import type { PrivateBalances } from './private-balance.resolver';
import { SavingsOperationView, SavingsProviders } from './savings.resolver';
import { STELLAR_SAVINGS_PROVIDER_ID } from './savings/stellar.provider';
import { StarknetBackendService } from './starknet.service';
import { WithdrawalOrders, approvedByPasskey, type OrderJson, type StoredPlan } from './withdrawal-orders.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PLAN_ID = /^[0-9a-f]{32}$/;
const UNITS = /^[1-9]\d{0,17}$/;
const VALID = '0x56414c4944';

@ObjectType()
export class WithdrawalAssetView {
  @Field() key!: string;
  @Field() symbol!: string;
  @Field(() => Int) decimals!: number;
  @Field() native!: boolean;
}

@ObjectType()
export class WithdrawalNetworkView {
  @Field() key!: string;
  @Field() name!: string;
  @Field() chain!: string;
  @Field(() => [WithdrawalAssetView]) assets!: WithdrawalAssetView[];
}

@ObjectType()
export class WithdrawalReachView {
  @Field() assetKey!: string;
  @Field() sameAsset!: boolean;
  @Field() minUnits!: string;
  @Field(() => String, { nullable: true }) maxUnits!: string | null;
  @Field(() => String, { nullable: true }) combinedMinUnits!: string | null;
  @Field(() => String, { nullable: true }) combinedMaxUnits!: string | null;
}

@ObjectType()
export class WithdrawalSourceView {
  @Field(() => ID) id!: string;
  @Field() kind!: string;
  @Field(() => String, { nullable: true }) providerId!: string | null;
  @Field() network!: string;
  @Field(() => [WithdrawalReachView]) assets!: WithdrawalReachView[];
}

@ObjectType()
export class WithdrawalCatalogView {
  @Field(() => [WithdrawalNetworkView]) networks!: WithdrawalNetworkView[];
  @Field(() => [WithdrawalSourceView]) sources!: WithdrawalSourceView[];
}

@InputType()
export class WithdrawalPartInput {
  @Field() providerId!: string;
  @Field() amount!: string;
}

@InputType()
export class PlanWithdrawalInput {
  @Field() sourceKind!: string;
  @Field(() => ID, { nullable: true }) sourceAccountId!: string | null;
  @Field(() => String, { nullable: true }) providerId!: string | null;
  @Field(() => [WithdrawalPartInput], { nullable: true }) parts!: WithdrawalPartInput[] | null;
  @Field() assetKey!: string;
  @Field() recipient!: string;
  @Field(() => String, { nullable: true }) memo!: string | null;
  @Field() amount!: string;
}

@ObjectType()
export class WithdrawalPlanView {
  @Field() status!: string;
  @Field(() => ID, { nullable: true }) planId!: string | null;
  @Field(() => String, { nullable: true }) execution!: string | null;
  @Field() sameAsset!: boolean;
  @Field(() => String, { nullable: true }) recipient!: string | null;
  @Field(() => String, { nullable: true }) expectedOut!: string | null;
  @Field(() => String, { nullable: true }) minOut!: string | null;
  @Field(() => Int, { nullable: true }) decimals!: number | null;
  @Field(() => String, { nullable: true }) rate!: string | null;
  @Field(() => String, { nullable: true }) providerFeeUsd!: string | null;
  @Field() networkFee!: string;
  @Field(() => Int, { nullable: true }) etaSeconds!: number | null;
  @Field(() => String, { nullable: true }) movedUnits!: string | null;
  @Field(() => String, { nullable: true }) expiresAt!: string | null;
  @Field(() => String, { nullable: true }) minUnits!: string | null;
  @Field(() => String, { nullable: true }) maxUnits!: string | null;
}

@ObjectType()
export class WithdrawalTransferChallenge {
  @Field(() => ID) accountId!: string;
  @Field() credentialId!: string;
  @Field() accountAddress!: string;
  @Field() gatewayAddress!: string;
  @Field() chainId!: string;
  @Field() token!: string;
  @Field() digest!: string;
  @Field() operationId!: string;
  @Field() nonce!: string;
  @Field(() => Int) expires!: number;
}

@ObjectType()
export class WithdrawalAuthorizationView {
  @Field() status!: string;
  @Field(() => String, { nullable: true }) optionsJson!: string | null;
  @Field(() => WithdrawalTransferChallenge, { nullable: true }) transfer!: WithdrawalTransferChallenge | null;
}

@InputType()
export class ConfirmWithdrawalInput {
  @Field(() => ID) planId!: string;
  @Field(() => String, { nullable: true }) approvalJson!: string | null;
  @Field(() => [String], { nullable: true }) signature!: string[] | null;
}

@ObjectType()
export class WithdrawalMoveView {
  @Field() units!: string;
  @Field() fromNetwork!: string;
  @Field() toNetwork!: string;
  @Field() state!: string;
  @Field(() => String, { nullable: true }) sentTx!: string | null;
  @Field(() => String, { nullable: true }) arrivedTx!: string | null;
}

@ObjectType()
export class WithdrawalOrderView {
  @Field(() => ID) id!: string;
  @Field() sourceKind!: string;
  @Field(() => ID) sourceAccountId!: string;
  @Field(() => String, { nullable: true }) providerId!: string | null;
  @Field() execution!: string;
  @Field() sourceNetwork!: string;
  @Field() amount!: string;
  @Field() network!: string;
  @Field() networkName!: string;
  @Field() assetKey!: string;
  @Field() symbol!: string;
  @Field(() => Int) decimals!: number;
  @Field() recipient!: string;
  @Field(() => String, { nullable: true }) memo!: string | null;
  @Field() expectedOut!: string;
  @Field() minOut!: string;
  @Field(() => String, { nullable: true }) payTo!: string | null;
  @Field() state!: string;
  @Field(() => String, { nullable: true }) sourceTx!: string | null;
  @Field(() => String, { nullable: true }) destinationTx!: string | null;
  @Field(() => String, { nullable: true }) received!: string | null;
  @Field(() => String, { nullable: true }) failure!: string | null;
  @Field() createdAt!: string;
  @Field(() => String, { nullable: true }) sourceConfirmedAt!: string | null;
  @Field(() => String, { nullable: true }) completedAt!: string | null;
  @Field(() => WithdrawalMoveView, { nullable: true }) move!: WithdrawalMoveView | null;
  @Field(() => [WithdrawalOrderView]) sources!: WithdrawalOrderView[];
}

@ObjectType()
export class WithdrawalOrderResult {
  @Field() status!: string;
  @Field(() => WithdrawalOrderView, { nullable: true }) withdrawal!: WithdrawalOrderView | null;
}

const iso = (value: string | null) => (value ? new Date(value).toISOString() : null);

export function toOrderView(o: OrderJson): WithdrawalOrderView {
  return {
    id: o.orderId, sourceKind: o.sourceKind, sourceAccountId: o.sourceAccountId, providerId: o.providerId, execution: o.execution,
    sourceNetwork: o.sourceNetwork, amount: o.amount, network: o.network, networkName: o.networkName, assetKey: o.assetKey, symbol: o.symbol,
    decimals: o.decimals, recipient: o.recipient, memo: o.memo, expectedOut: o.expectedOut, minOut: o.minOut,
    payTo: o.sourceKind === 'SAVINGS' && o.execution !== 'COMBINED' ? (o.custodyAddress ?? o.recipient) : null, state: o.state, sourceTx: o.sourceTx,
    destinationTx: o.destinationTx, received: o.received, failure: o.failure, createdAt: iso(o.createdAt)!,
    sourceConfirmedAt: iso(o.sourceConfirmedAt), completedAt: iso(o.completedAt),
    move: o.move ?? null, sources: (o.sources ?? []).map(toOrderView),
  };
}

@Resolver()
export class WithdrawalOrdersResolver {
  constructor(
    private readonly orders: WithdrawalOrders,
    private readonly approvals: Approvals,
    private readonly audit: AuditService,
    private readonly starknet: StarknetBackendService,
    private readonly savings: SavingsProviders,
    @Inject(PRIVATE_BALANCES) private readonly balances: PrivateBalances,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  private context(req: ObibaRequest): SavingsContext {
    const identity = identityOf(req);
    return { uid: identity.uid, scope: 'PERSONAL', businessId: null, businessActions: [], email: identity.email,
      emailVerified: identity.emailVerified, authTime: identity.authTime };
  }

  @Query(() => WithdrawalCatalogView)
  @RateLimit('savings_read')
  withdrawalCatalog(@Context('req') req: ObibaRequest): Promise<WithdrawalCatalogView> {
    return this.orders.describe(this.context(req));
  }

  @Query(() => [WithdrawalSourceView])
  @RateLimit('savings_step')
  withdrawalLimits(@Context('req') req: ObibaRequest, @Args('assetKey') assetKey: string): Promise<WithdrawalSourceView[]> {
    if (!/^[A-Z0-9_]{2,40}$/.test(assetKey)) throw appError('BAD_INPUT', 'assetKey');
    return this.orders.limits(this.context(req), assetKey);
  }

  @Mutation(() => WithdrawalPlanView)
  @RateLimit('savings_step')
  async planWithdrawal(@Context('req') req: ObibaRequest, @Args('input') input: PlanWithdrawalInput): Promise<WithdrawalPlanView> {
    const kind = input.sourceKind;
    if (kind !== 'PUBLIC' && kind !== 'SAVINGS') throw appError('BAD_INPUT', 'sourceKind');
    if (!UNITS.test(input.amount)) throw appError('BAD_INPUT', 'amount');
    if (!/^[A-Z0-9_]{2,40}$/.test(input.assetKey)) throw appError('BAD_INPUT', 'assetKey');
    if (input.recipient.length > 220) throw appError('BAD_INPUT', 'recipient');
    if (input.sourceAccountId && !UUID.test(input.sourceAccountId)) throw appError('BAD_INPUT', 'sourceAccountId');
    const parts = input.parts?.length ? input.parts : null;
    if (parts && (kind !== 'SAVINGS' || input.providerId || parts.length < 2 || parts.length > 6 ||
        parts.some((p) => !UNITS.test(p.amount) || !/^[a-z0-9-]{2,40}$/.test(p.providerId)))) throw appError('BAD_INPUT', 'parts');
    if (!parts && (kind === 'SAVINGS') !== Boolean(input.providerId)) throw appError('BAD_INPUT', 'providerId');
    const memo = input.memo?.trim() || null;
    if (memo && (Buffer.byteLength(memo) > 28 || /[\r\n]/.test(memo))) throw appError('BAD_INPUT', 'memo');
    const plan = await this.orders.plan(this.context(req), {
      sourceKind: kind, sourceAccountId: input.sourceAccountId ?? null, providerId: input.providerId ?? null, parts,
      assetKey: input.assetKey, recipient: input.recipient, memo, amount: input.amount,
    });
    const s = plan.stored;
    return {
      status: plan.problem ?? 'OK', planId: s?.planId ?? null, execution: s?.execution ?? null, sameAsset: plan.sameAsset, recipient: s?.recipient ?? null,
      expectedOut: s?.expectedOut ?? null, minOut: s?.minOut ?? null, decimals: s?.asset.decimals ?? null, rate: plan.rate,
      providerFeeUsd: plan.providerFeeUsd, networkFee: 'COVERED', etaSeconds: plan.etaSeconds, movedUnits: plan.movedUnits, expiresAt: s?.expiresAt ?? null,
      minUnits: plan.minUnits, maxUnits: plan.maxUnits,
    };
  }

  private async plan(uid: string, planId: string): Promise<StoredPlan | null> {
    if (!PLAN_ID.test(planId)) throw appError('BAD_INPUT', 'planId');
    return this.orders.load(uid, planId);
  }

  @Mutation(() => WithdrawalAuthorizationView)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  @KillSwitch('withdrawals')
  async beginWithdrawal(@Context('req') req: ObibaRequest, @Args('planId', { type: () => ID }) planId: string): Promise<WithdrawalAuthorizationView> {
    const { uid } = identityOf(req);
    const plan = await this.plan(uid, planId);
    if (!plan) return { status: 'EXPIRED', optionsJson: null, transfer: null };
    await this.orders.holdForApproval(plan);
    if (approvedByPasskey(plan)) {
      return { status: 'OK', optionsJson: await this.approvals.paymentOptions(req, this.orders.binding(plan)), transfer: null };
    }
    if (plan.execution !== 'ACCOUNT_TRANSFER') return { status: 'OK', optionsJson: null, transfer: null };
    const signed = this.orders.transferAuthorization(plan);
    const t = plan.transfer!;
    return { status: 'OK', optionsJson: null, transfer: {
      accountId: t.accountId, credentialId: t.credentialId, accountAddress: t.accountAddress, gatewayAddress: signed.gatewayAddress,
      chainId: signed.chainId, token: signed.token, digest: signed.digest, operationId: signed.opId, nonce: signed.nonce, expires: t.expires,
    } };
  }

  @Mutation(() => WithdrawalOrderResult)
  @RateLimit('money', 'money_daily')
  @KillSwitch('withdrawals')
  async confirmWithdrawal(@Context('req') req: ObibaRequest, @Args('input') input: ConfirmWithdrawalInput): Promise<WithdrawalOrderResult> {
    const { uid } = identityOf(req);
    if (!PLAN_ID.test(input.planId)) throw appError('BAD_INPUT', 'planId');
    const prior = await this.orders.byPlan(uid, input.planId);
    if (prior) return { status: 'OK', withdrawal: toOrderView(prior) };
    const plan = await this.plan(uid, input.planId);
    if (!plan) return { status: 'EXPIRED', withdrawal: null };

    if (plan.execution === 'LEDGER_PAYOUT') {
      const funding = await withUserTx(this.pool, uid, (c) => readSpendingPlan(c, plan.sourceAccountId, plan.amount));
      if (funding.status === 'DRAW_REQUIRED') return { status: 'DRAW_REQUIRED', withdrawal: null };
    }
    if (approvedByPasskey(plan)) {
      await this.approvals.requirePayment(req, this.orders.binding(plan), input.approvalJson ?? null, 'withdrawal.approve');
    }
    const signature = plan.execution === 'ACCOUNT_TRANSFER' ? await this.transferSignature(plan, input.signature) : null;

    const opened = await withUserTx(this.pool, uid, async (c) => {
      let operationId: string | null = null;
      if (signature) {
        const signed = this.orders.transferAuthorization(plan);
        const { operation } = await this.starknet.requireEnabled().orchestrator.enqueueOperation({
          accountId: plan.transfer!.accountId, idempotencyKey: signed.idempotencyKey, operationType: 'PUBLIC_TRANSFER',
          publicAmountUnits: BigInt(plan.amount), destinationAddress: plan.recipient, outsideNonce: signed.nonce,
          callPayload: [networkDrawPayload({ accountAddress: plan.transfer!.accountAddress, calldata: signed.calldata, signature })],
        }, c);
        operationId = operation.id;
      }
      const row = await this.orders.open(c, plan, operationId);
      if (row.status !== 'OK' && operationId) throw appError(row.status === 'INSUFFICIENT_FUNDS' ? 'INSUFFICIENT_FUNDS' : 'CONFLICT');
      await this.audit.record({
        actor: uid, action: 'withdrawal.request', target: row.withdrawal?.orderId, outcome: row.status === 'OK' ? 'ALLOWED' : 'DENIED', requestId: req.requestId,
        details: { status: row.status, execution: plan.execution, network: plan.asset.network, asset: plan.asset.key },
      }, c);
      return row;
    });
    if (opened.status === 'OK' && opened.withdrawal) {
      await publishUserEvents(this.redis, [{ uid, kind: 'withdrawal', id: opened.withdrawal.orderId, status: opened.withdrawal.state }]);
    }
    return { status: opened.status, withdrawal: opened.withdrawal ? toOrderView(opened.withdrawal) : null };
  }

  private async transferSignature(plan: StoredPlan, raw: string[] | null): Promise<string[]> {
    const signed = this.orders.transferAuthorization(plan);
    let signature: string[];
    try {
      signature = savingsWebAuthnSignature(raw ?? []);
    } catch {
      throw appError('BAD_INPUT', 'signature');
    }
    const valid = await this.starknet.requireEnabled().chain
      .callContract(plan.transfer!.accountAddress, 'is_valid_signature', [signed.digest, '0x' + signature.length.toString(16), ...signature])
      .catch(() => { throw appError('SERVICE_PAUSED'); });
    if (!valid[0] || BigInt(valid[0]) !== BigInt(VALID)) throw appError('PASSKEY_REJECTED');
    return signature;
  }

  private async mine(uid: string, id: string): Promise<OrderJson> {
    if (!UUID.test(id)) throw appError('BAD_INPUT', 'id');
    const [order] = await this.orders.list(uid, 1, id);
    if (!order) throw appError('NOT_FOUND', 'id');
    return order;
  }

  @Mutation(() => SavingsOperationView)
  @RateLimit('savings_step')
  @KillSwitch('withdrawals')
  async prepareSavingsWithdrawal(@Context('req') req: ObibaRequest, @Args('id', { type: () => ID }) id: string): Promise<SavingsOperationView> {
    const ctx = this.context(req);
    const order = await this.mine(ctx.uid, id);
    if (order.sourceKind !== 'SAVINGS' || !order.providerId || (order.state !== 'AWAITING_AUTHORIZATION' && order.state !== 'SOURCE_PENDING')) throw appError('CONFLICT');
    const provider = this.savings.registry.get(order.providerId!);
    const handle = await this.savings.registry.prepareOperation(ctx, {
      verb: 'WITHDRAW', amountUnits: order.amount, decimals: 6, requestKey: order.orderId, recipientAccountRef: null,
      destinationAddress: order.custodyAddress ?? order.recipient,
    }, provider.id).catch(() => { throw appError('SERVICE_PAUSED'); });
    if (provider.id !== STELLAR_SAVINGS_PROVIDER_ID) {
      const bound = await withUserTx(this.pool, ctx.uid, (c) =>
        c.query<{ s: string }>('select ops.bind_withdrawal_savings_operation($1, $2) as s', [order.orderId, handle.operationId]));
      if (bound.rows[0]?.s !== 'OK') throw appError('CONFLICT');
    }
    return { providerId: handle.providerId, operationId: handle.operationId, state: handle.state, verb: handle.verb, amountUnits: handle.amountUnits,
      decimals: handle.decimals, requiresDeviceAuthorization: handle.requiresDeviceAuthorization, deviceFlow: handle.deviceFlow };
  }

  @Mutation(() => WithdrawalOrderResult)
  @RateLimit('money', 'money_daily')
  @KillSwitch('withdrawals', 'stellar_withdrawals')
  async submitSavingsWithdrawal(
    @Context('req') req: ObibaRequest,
    @Args('id', { type: () => ID }) id: string,
    @Args('invocation', { type: () => InvocationInput }) raw: InvocationInput,
  ): Promise<WithdrawalOrderResult> {
    const { uid, email, emailVerified, authTime } = identityOf(req);
    const order = await this.mine(uid, id);
    if (order.providerId !== STELLAR_SAVINGS_PROVIDER_ID) throw appError('CONFLICT');
    if (order.state === 'EXPIRED') return { status: 'EXPIRED', withdrawal: toOrderView(order) };
    const personal = this.balances.service?.personal;
    if (!personal) throw appError('SERVICE_PAUSED');
    let invocation: ReturnType<typeof parseInvocation>;
    try {
      invocation = parseInvocation({ contract: raw.contract, fn: raw.fn, args: raw.args, auth: raw.auth });
    } catch {
      throw appError('BAD_INPUT', 'invocation');
    }
    const caller = { uid, email, emailVerified, authTime };
    const payTo = order.custodyAddress ?? order.recipient;
    const units = BigInt(order.amount) * 10n;
    const relayId = personal.withdrawalOperationId(uid, order.orderId);
    try {
      await personal.validateWithdrawal(caller, payTo, units, invocation);
      const bound = await withUserTx(this.pool, uid, (c) => c.query<{ s: string }>('select ops.bind_withdrawal_relay($1, $2) as s', [order.orderId, relayId]));
      if (bound.rows[0]?.s !== 'OK') throw appError('CONFLICT');
      await personal.submitWithdrawal(caller, order.orderId, payTo, units, invocation);
    } catch (error) {
      if (!(error instanceof BusinessError) && !(error instanceof RelayRejected)) throw error;
      if (!(await personal.hasRelayJob(relayId))) await personal.failWithdrawal(order.orderId, 'relay_rejected').catch(() => undefined);
      throw appError('CONFLICT');
    }
    await this.audit.record({ actor: uid, action: 'withdrawal.source', target: order.orderId, outcome: 'ALLOWED', requestId: req.requestId });
    return { status: 'OK', withdrawal: toOrderView(await this.mine(uid, id)) };
  }

  @Mutation(() => Boolean)
  @RateLimit('savings_step')
  async cancelWithdrawal(@Context('req') req: ObibaRequest, @Args('id', { type: () => ID }) id: string): Promise<boolean> {
    const { uid } = identityOf(req);
    if (!UUID.test(id)) throw appError('BAD_INPUT', 'id');
    const { rows } = await withUserTx(this.pool, uid, (c) => c.query<{ s: string }>('select ops.cancel_withdrawal_order($1) as s', [id]));
    return rows[0]?.s === 'OK';
  }

  @Query(() => WithdrawalOrderView, { nullable: true })
  @RateLimit('savings_read')
  async withdrawalOrder(@Context('req') req: ObibaRequest, @Args('id', { type: () => ID }) id: string): Promise<WithdrawalOrderView | null> {
    const { uid } = identityOf(req);
    if (!UUID.test(id)) throw appError('BAD_INPUT', 'id');
    const [order] = await this.orders.list(uid, 1, id);
    return order ? toOrderView(order) : null;
  }

  @Query(() => [WithdrawalOrderView])
  @RateLimit('savings_read')
  async withdrawalOrders(@Context('req') req: ObibaRequest, @Args('first', { type: () => Int, defaultValue: 10 }) first: number): Promise<WithdrawalOrderView[]> {
    const { uid } = identityOf(req);
    if (!Number.isInteger(first) || first < 1 || first > 50) throw appError('BAD_INPUT', 'first');
    return (await this.orders.list(uid, first)).map(toOrderView);
  }
}
