import { randomUUID } from 'node:crypto';
import { Inject } from '@nestjs/common';
import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type Redis from 'ioredis';
import type { Pool, PoolClient } from 'pg';
import { withUserTx } from '@obiba/db';
import { publishUserEvents } from '@obiba/domain';
import { isStellarAccount } from '@obiba/confidential';
import { normalizeStarknetAddress } from '@obiba/intents';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { PaymentApproval } from '../graphql/types';
import { AuditService } from '../infra/audit';
import { formatUsdUnits, notifyUser } from '../infra/notify';
import { PG_POOL, REDIS } from '../infra/tokens';
import { Approvals } from '../security/approvals';
import { RateLimit } from '../security/decorators';
import { KillSwitch } from '../security/kill-switch';
import { identityOf, type ObibaRequest } from '../security/request';
import { readSpendingPlan } from './network-draws.resolver';
import { classifyRecipient } from './recipients';

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNITS = /^[1-9]\d{0,15}$/;
const CLIENT_REF = /^[A-Za-z0-9_-]{16,64}$/;
const REQUEST_ID = /^[0-9a-f]{32}$/;

@InputType()
export class PersonalPaymentInput {
  @Field(() => ID) sourceAccountId!: string;
  @Field() amount!: string;
  @Field() clientRef!: string;
  @Field(() => String, { nullable: true }) toAccount?: string | null;
  @Field(() => String, { nullable: true }) toHandle?: string | null;
  @Field(() => String, { nullable: true }) requestId?: string | null;
}

@ObjectType()
export class PersonalPaymentResult {
  @Field() status!: string;
  @Field(() => ID, { nullable: true }) paymentId!: string | null;
  @Field() amount!: string;
  @Field(() => String, { nullable: true }) recipientName!: string | null;
  @Field(() => String, { nullable: true }) recipientHandle!: string | null;
}

@InputType()
export class PersonalWithdrawalInput {
  @Field(() => ID) sourceAccountId!: string;
  @Field() amount!: string;
  @Field() clientRef!: string;
  @Field() destination!: string;
  @Field(() => String, { nullable: true }) memo?: string | null;
}

@ObjectType()
export class PersonalWithdrawalView {
  @Field(() => ID) withdrawalId!: string;
  @Field(() => ID) sourceAccountId!: string;
  @Field() destination!: string;
  @Field(() => String, { nullable: true }) memo!: string | null;
  @Field() amount!: string;
  @Field() network!: string;
  @Field() state!: string;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field(() => String, { nullable: true }) failure!: string | null;
  @Field() createdAt!: string;
  @Field(() => String, { nullable: true }) completedAt!: string | null;
  @Field() route!: string;
  @Field(() => String, { nullable: true }) targetSymbol!: string | null;
  @Field(() => String, { nullable: true }) targetNetworkName!: string | null;
  @Field(() => String, { nullable: true }) targetRecipient!: string | null;
  @Field(() => String, { nullable: true }) targetAmountOut!: string | null;
  @Field(() => Int, { nullable: true }) targetDecimals!: number | null;
  @Field(() => String, { nullable: true }) destinationTx!: string | null;
  @Field(() => String, { nullable: true }) received!: string | null;
}

@ObjectType()
export class PersonalWithdrawalResult {
  @Field() status!: string;
  @Field(() => PersonalWithdrawalView, { nullable: true }) withdrawal!: PersonalWithdrawalView | null;
}

@ObjectType()
export class PersonalWithdrawalOptions {
  @Field() enabled!: boolean;
  @Field() network!: string;
  @Field() networkName!: string;
  @Field() asset!: string;
  @Field(() => String, { nullable: true }) assetIssuer!: string | null;
  @Field() decimals!: number;
  @Field() minUnits!: string;
  @Field() maxUnits!: string;
  @Field() roomUnits!: string;
  @Field() feeUnits!: string;
  @Field() routeEnabled!: boolean;
  @Field() routeRoomUnits!: string;
  @Field() starknetEnabled!: boolean;
  @Field() starknetNetwork!: string;
  @Field() starknetNetworkName!: string;
  @Field() starknetRoomUnits!: string;
  @Field() starknetOwnRoomUnits!: string;
  @Field(() => ID, { nullable: true }) starknetOwnAccountId!: string | null;
  @Field(() => String, { nullable: true }) starknetUsdcContract!: string | null;
}

@InputType()
export class PersonalStarknetWithdrawalInput {
  @Field(() => ID) sourceAccountId!: string;
  @Field() amount!: string;
  @Field() clientRef!: string;
  @Field() destination!: string;
}

interface Payee {
  uid: string;
  name: string | null;
  handle: string | null;
}

export interface WithdrawalJson {
  withdrawalId: string;
  route: string;
  target: { symbol: string; networkName: string; recipient: string; amountOut: string; decimals: number } | null;
  destinationTx: string | null;
  received: string | null;
  sourceAccountId: string;
  destination: string;
  memo: string | null;
  amount: string;
  network: string;
  state: string;
  txHash: string | null;
  failure: string | null;
  createdAt: string;
  completedAt: string | null;
}

export function toWithdrawal(w: WithdrawalJson): PersonalWithdrawalView {
  return {
    withdrawalId: w.withdrawalId,
    sourceAccountId: w.sourceAccountId,
    destination: w.destination,
    memo: w.memo,
    amount: w.amount,
    network: w.network,
    state: w.state,
    txHash: w.txHash,
    failure: w.failure,
    createdAt: new Date(w.createdAt).toISOString(),
    completedAt: w.completedAt ? new Date(w.completedAt).toISOString() : null,
    route: w.route,
    targetSymbol: w.target?.symbol ?? null,
    targetNetworkName: w.target?.networkName ?? null,
    targetRecipient: w.target?.recipient ?? null,
    targetAmountOut: w.target?.amountOut ?? null,
    targetDecimals: w.target?.decimals ?? null,
    destinationTx: w.destinationTx,
    received: w.received,
  };
}

const PAYMENT_STATUS = new Set(['OK', 'INSUFFICIENT_FUNDS', 'SOURCE_NOT_FOUND', 'SOURCE_UNSUPPORTED', 'SOURCE_INACTIVE', 'ASSET_UNSUPPORTED', 'RECIPIENT_UNAVAILABLE', 'SELF',
  'REQUEST_NOT_FOUND', 'REQUEST_ALREADY_PAID', 'REQUEST_CLOSED', 'REQUEST_IN_PROGRESS', 'REQUEST_MISMATCH', 'CONFLICT', 'INVALID']);

export function withdrawalRoom(input: { dailyLeft: string; liquidity: string; ledger: string; drawable: string }): string {
  const daily = BigInt(input.dailyLeft);
  const liquidity = BigInt(input.liquidity);
  const ledger = BigInt(input.ledger);
  const own = ledger + BigInt(input.drawable);
  const reachable = liquidity >= ledger && own > liquidity ? own : liquidity;
  return (daily < reachable ? daily : reachable).toString();
}

@Resolver()
export class PersonalMoneyResolver {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
    private readonly approvals: Approvals,
  ) {}

  private network(): { key: 'stellar-testnet' | 'stellar-mainnet'; name: string } {
    return this.config.NEAR_NETWORK === 'mainnet' ? { key: 'stellar-mainnet', name: 'Stellar' } : { key: 'stellar-testnet', name: 'Stellar Testnet' };
  }

  private starknetNetwork(): { key: 'starknet-sepolia' | 'starknet'; name: string } {
    return this.config.NEAR_NETWORK === 'mainnet' ? { key: 'starknet', name: 'Starknet' } : { key: 'starknet-sepolia', name: 'Starknet Sepolia' };
  }

  private checkPayment(input: PersonalPaymentInput): void {
    if (!ACCOUNT_ID.test(input.sourceAccountId)) throw appError('BAD_INPUT', 'sourceAccountId');
    if (!UNITS.test(input.amount)) throw appError('BAD_INPUT', 'amount');
    if (!CLIENT_REF.test(input.clientRef)) throw appError('BAD_INPUT', 'clientRef');
    if (input.requestId != null && !REQUEST_ID.test(input.requestId)) throw appError('BAD_INPUT', 'requestId');
    if (input.requestId == null && (input.toAccount == null) === (input.toHandle == null)) throw appError('BAD_INPUT', 'recipient');
  }

  private async payee(c: PoolClient, uid: string, input: PersonalPaymentInput): Promise<Payee> {
    if (input.requestId != null) {
      const r = await c.query<{ requester_uid: string; requester_account: string; amount: string; privacy: string | null }>(
        'select requester_uid, requester_account, amount::text, privacy from ops.money_requests where request_id = $1 and payer_uid = $2',
        [input.requestId, uid],
      );
      const row = r.rows[0];
      if (!row) throw appError('NOT_FOUND', 'requestId');
      if (row.privacy === 'CONFIDENTIAL') throw appError('CONFLICT', 'privacy');
      if (row.amount !== input.amount) throw appError('BAD_INPUT', 'amount');
      const p = await c.query<{ display_name: string; handle: string | null }>('select display_name, handle from ops.resolve_recipient_by_account($1)', [row.requester_account]);
      return { uid: row.requester_uid, name: p.rows[0]?.display_name ?? null, handle: p.rows[0]?.handle ?? null };
    }
    let account: string | null = null;
    if (input.toHandle != null) {
      const q = classifyRecipient(`@${input.toHandle.replace(/^@/, '')}`);
      if (q.by !== 'handle') throw appError('BAD_INPUT', 'toHandle');
      account = (await c.query<{ account_id: string | null }>('select account_id from ops.resolve_recipient($1)', [q.value])).rows[0]?.account_id ?? null;
    } else {
      const q = classifyRecipient(String(input.toAccount));
      if (q.by !== 'account') throw appError('BAD_INPUT', 'toAccount');
      account = q.value;
    }
    if (!account) throw appError('NOT_FOUND', 'recipient');
    const owner = (await c.query<{ uid: string | null }>('select ops.obiba_account_owner($1) as uid', [account])).rows[0]?.uid ?? null;
    if (!owner) throw appError('NOT_FOUND', 'recipient');
    const p = await c.query<{ display_name: string; handle: string | null }>('select display_name, handle from ops.resolve_recipient_by_account($1)', [account]);
    return { uid: owner, name: p.rows[0]?.display_name ?? null, handle: p.rows[0]?.handle ?? null };
  }

  private paymentBinding(input: PersonalPaymentInput, payee: Payee): string {
    return `personal_payment:${input.sourceAccountId}:${payee.uid}:${input.amount}:${input.requestId ?? ''}:${input.clientRef}`;
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginPersonalPaymentApproval(@Context('req') req: ObibaRequest, @Args('input') input: PersonalPaymentInput): Promise<PaymentApproval> {
    const { uid } = identityOf(req);
    this.checkPayment(input);
    const payee = await withUserTx(this.pool, uid, (c) => this.payee(c, uid, input));
    return { optionsJson: await this.approvals.paymentOptions(req, this.paymentBinding(input, payee)) };
  }

  @Mutation(() => PersonalPaymentResult)
  @RateLimit('money', 'money_daily')
  @KillSwitch('transfers')
  async sendFromPersonalAccount(
    @Context('req') req: ObibaRequest,
    @Args('input') input: PersonalPaymentInput,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<PersonalPaymentResult> {
    const { uid } = identityOf(req);
    this.checkPayment(input);
    const payee = await withUserTx(this.pool, uid, (c) => this.payee(c, uid, input));
    if (await this.drawRequired(uid, input.sourceAccountId, input.amount)) {
      return { status: 'DRAW_REQUIRED', paymentId: null, amount: input.amount, recipientName: payee.name, recipientHandle: payee.handle };
    }
    await this.approvals.requirePayment(req, this.paymentBinding(input, payee), approvalJson ?? null, 'personal_payment.approve');
    const out = await withUserTx(this.pool, uid, async (c) => {
      const r = await c.query<{ status: string; payment_id: string | null; created: boolean }>(
        'select * from ops.pay_from_personal_account($1, $2, $3, $4, $5, $6)',
        [randomUUID(), input.clientRef, input.sourceAccountId, payee.uid, input.amount, input.requestId ?? null],
      );
      const row = r.rows[0]!;
      await this.audit.record(
        { actor: uid, action: input.requestId ? 'personal_payment.request' : 'personal_payment.send', target: row.payment_id ?? undefined, outcome: row.status === 'OK' ? 'ALLOWED' : 'DENIED', requestId: req.requestId, details: { status: row.status } },
        c,
      );
      if (row.status === 'OK' && row.payment_id) {
        const sender = (await c.query<{ display_name: string }>('select display_name from identity.users where uid = $1', [uid])).rows[0]?.display_name ?? 'Someone';
        const usd = formatUsdUnits(input.amount, 6);
        const toLabel = payee.name ?? (payee.handle ? `@${payee.handle}` : 'recipient');
        await notifyUser(c, uid, 'PAYMENT_SENT', row.payment_id, false, {
          title: `Sent ${usd} to ${toLabel}`,
          body: 'Payment completed from your personal account.',
          href: '/activity',
          category: 'payment',
          scope: 'personal',
        });
        if (!input.requestId) {
          await notifyUser(c, payee.uid, 'PAYMENT_RECEIVED', row.payment_id, false, {
            title: `Received ${usd} from ${sender}`,
            body: 'Added to your personal balance.',
            href: '/activity',
            category: 'payment',
            scope: 'personal',
          });
        }
      }
      return row;
    });
    const status = PAYMENT_STATUS.has(out.status) ? out.status : 'INVALID';
    if (status === 'OK' && out.payment_id) {
      await publishUserEvents(this.redis, [
        { uid, kind: 'balance', id: out.payment_id, status: 'SENT' },
        { uid, kind: 'notification', id: out.payment_id, status: 'PAYMENT_SENT' },
        { uid: payee.uid, kind: 'balance', id: out.payment_id, status: 'RECEIVED' },
        { uid: payee.uid, kind: 'notification', id: out.payment_id, status: input.requestId ? 'MONEY_REQUEST_PAID' : 'PAYMENT_RECEIVED' },
      ]);
    }
    return { status, paymentId: out.payment_id, amount: input.amount, recipientName: payee.name, recipientHandle: payee.handle };
  }

  @Query(() => PersonalWithdrawalOptions)
  async personalWithdrawalOptions(@Context('req') req: ObibaRequest): Promise<PersonalWithdrawalOptions> {
    const { uid } = identityOf(req);
    const net = this.network();
    return withUserTx(this.pool, uid, async (c) => {
      type Room = { enabled: boolean; min_units: string; max_units: string; daily_left: string; liquidity_left: string };
      const room = (await c.query<Room>("select * from ops.stellar_withdrawal_room('direct')")).rows[0]!;
      const routed = (await c.query<Room>("select * from ops.stellar_withdrawal_room('intents')")).rows[0]!;
      const snRoom = (await c.query<Room>('select * from ops.starknet_withdrawal_room()').catch(() => ({ rows: [] as Room[] }))).rows[0] ?? null;
      const funder = (await c.query<{ asset: string; route_asset: string | null }>('select asset, route_asset from ops.stellar_funder_status where id = 1')).rows[0] ?? null;
      const snFunder = (await c.query<{ usdc_contract: string }>('select usdc_contract from ops.starknet_funder_status where id = 1').catch(() => ({ rows: [] as Array<{ usdc_contract: string }> }))).rows[0] ?? null;
      const asset = funder?.asset ?? null;
      const least = (r: Room) => (BigInt(r.daily_left) < BigInt(r.liquidity_left) ? r.daily_left : r.liquidity_left);
      const roomUnits = least(room);
      const routeRoomUnits = least(routed);
      const own = (await c.query<{ id: string; ledger: string; drawable: string }>(
        `select p.id, b.available::text as ledger, f.drawable_units as drawable
           from identity.personal_accounts p
           join ledger.personal_account_balances_for_user() b on b.personal_account_id = p.id
          cross join ops.network_funds() f
          where p.uid = ops.current_uid() and p.account_type = 'PUBLIC' and p.slot = 1 and p.status = 'ACTIVE'`,
      )).rows[0] ?? null;
      const starknetRoomUnits = snRoom ? least(snRoom) : '0';
      const starknetOwnRoomUnits = snRoom && own
        ? withdrawalRoom({ dailyLeft: snRoom.daily_left, liquidity: snRoom.liquidity_left, ledger: own.ledger, drawable: own.drawable })
        : starknetRoomUnits;
      const snNet = this.starknetNetwork();
      const paused = await this.paused();
      return {
        enabled: room.enabled && !paused && asset !== null && BigInt(roomUnits) >= BigInt(room.min_units),
        network: net.key,
        networkName: net.name,
        asset: 'USDC',
        assetIssuer: asset?.split(':')[1] ?? null,
        decimals: 6,
        minUnits: room.min_units,
        maxUnits: room.max_units,
        roomUnits,
        feeUnits: '0',
        routeEnabled: routed.enabled && !paused && !!funder?.route_asset && !!this.config.STELLAR_ROUTING_USDC_ASSET && BigInt(routeRoomUnits) >= BigInt(routed.min_units),
        routeRoomUnits,
        starknetEnabled: Boolean(snRoom?.enabled && !paused && snFunder?.usdc_contract && BigInt(starknetOwnRoomUnits) >= BigInt(snRoom.min_units)),
        starknetNetwork: snNet.key,
        starknetNetworkName: snNet.name,
        starknetRoomUnits,
        starknetOwnRoomUnits,
        starknetOwnAccountId: own?.id ?? null,
        starknetUsdcContract: snFunder?.usdc_contract ?? this.config.STARKNET_USDC_CONTRACT ?? null,
      };
    });
  }

  private async paused(): Promise<boolean> {
    try {
      return (await this.redis.exists('ks:stellar_withdrawals', 'ks:withdrawals')) > 0;
    } catch {
      return true;
    }
  }

  private async drawRequired(uid: string, sourceAccountId: string, amount: string): Promise<boolean> {
    const plan = await withUserTx(this.pool, uid, (c) => readSpendingPlan(c, sourceAccountId, amount));
    return plan.status === 'DRAW_REQUIRED';
  }

  private checkWithdrawal(input: PersonalWithdrawalInput): void {
    if (!ACCOUNT_ID.test(input.sourceAccountId)) throw appError('BAD_INPUT', 'sourceAccountId');
    if (!UNITS.test(input.amount)) throw appError('BAD_INPUT', 'amount');
    if (!CLIENT_REF.test(input.clientRef)) throw appError('BAD_INPUT', 'clientRef');
    if (!isStellarAccount(input.destination) || input.destination === this.config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS) throw appError('BAD_INPUT', 'destination');
    if (input.memo != null && (Buffer.byteLength(input.memo, 'utf8') < 1 || Buffer.byteLength(input.memo, 'utf8') > 28 || /[\r\n]/.test(input.memo))) {
      throw appError('BAD_INPUT', 'memo');
    }
  }

  private withdrawalBinding(input: PersonalWithdrawalInput): string {
    return `personal_withdrawal:${input.sourceAccountId}:${input.destination}:${input.memo ?? ''}:${input.amount}:${input.clientRef}`;
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginPersonalWithdrawalApproval(@Context('req') req: ObibaRequest, @Args('input') input: PersonalWithdrawalInput): Promise<PaymentApproval> {
    this.checkWithdrawal(input);
    return { optionsJson: await this.approvals.paymentOptions(req, this.withdrawalBinding(input)) };
  }

  @Mutation(() => PersonalWithdrawalResult)
  @RateLimit('money', 'money_daily')
  @KillSwitch('withdrawals', 'stellar_withdrawals')
  async requestPersonalWithdrawal(
    @Context('req') req: ObibaRequest,
    @Args('input') input: PersonalWithdrawalInput,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<PersonalWithdrawalResult> {
    const { uid } = identityOf(req);
    this.checkWithdrawal(input);
    if (await this.drawRequired(uid, input.sourceAccountId, input.amount)) {
      return { status: 'DRAW_REQUIRED', withdrawal: null };
    }
    await this.approvals.requirePayment(req, this.withdrawalBinding(input), approvalJson ?? null, 'personal_withdrawal.approve');
    const out = await withUserTx(this.pool, uid, async (c) => {
      const r = await c.query<{ status: string; withdrawal: WithdrawalJson | null }>(
        'select * from ops.request_personal_withdrawal($1, $2, $3, $4, $5, $6, $7)',
        [randomUUID(), input.clientRef, input.sourceAccountId, input.destination, input.memo ?? null, input.amount, this.network().key],
      );
      const row = r.rows[0]!;
      await this.audit.record(
        { actor: uid, action: 'personal_withdrawal.request', target: row.withdrawal?.withdrawalId, outcome: row.status === 'OK' ? 'ALLOWED' : 'DENIED', requestId: req.requestId, details: { status: row.status } },
        c,
      );
      return row;
    });
    if (out.status === 'OK' && out.withdrawal) {
      await publishUserEvents(this.redis, [{ uid, kind: 'withdrawal', id: out.withdrawal.withdrawalId, status: out.withdrawal.state }]);
    }
    return { status: out.status, withdrawal: out.withdrawal ? toWithdrawal(out.withdrawal) : null };
  }

  private checkStarknetWithdrawal(input: PersonalStarknetWithdrawalInput): string {
    if (!ACCOUNT_ID.test(input.sourceAccountId)) throw appError('BAD_INPUT', 'sourceAccountId');
    if (!UNITS.test(input.amount)) throw appError('BAD_INPUT', 'amount');
    if (!CLIENT_REF.test(input.clientRef)) throw appError('BAD_INPUT', 'clientRef');
    if (/^0x[0-9a-fA-F]{40}$/.test(input.destination.trim())) throw appError('BAD_INPUT', 'destination');
    const normalized = normalizeStarknetAddress(input.destination);
    if (!normalized) throw appError('BAD_INPUT', 'destination');
    return normalized;
  }

  private starknetWithdrawalBinding(input: PersonalStarknetWithdrawalInput, normalizedDest: string): string {
    return `personal_starknet_withdrawal:${input.sourceAccountId}:${normalizedDest}:${input.amount}:${input.clientRef}`;
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginPersonalStarknetWithdrawalApproval(
    @Context('req') req: ObibaRequest,
    @Args('input') input: PersonalStarknetWithdrawalInput,
  ): Promise<PaymentApproval> {
    const dest = this.checkStarknetWithdrawal(input);
    return { optionsJson: await this.approvals.paymentOptions(req, this.starknetWithdrawalBinding(input, dest)) };
  }

  @Mutation(() => PersonalWithdrawalResult)
  @RateLimit('money', 'money_daily')
  @KillSwitch('withdrawals')
  async requestPersonalStarknetWithdrawal(
    @Context('req') req: ObibaRequest,
    @Args('input') input: PersonalStarknetWithdrawalInput,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<PersonalWithdrawalResult> {
    const { uid } = identityOf(req);
    const dest = this.checkStarknetWithdrawal(input);
    if (await this.drawRequired(uid, input.sourceAccountId, input.amount)) {
      return { status: 'DRAW_REQUIRED', withdrawal: null };
    }
    await this.approvals.requirePayment(req, this.starknetWithdrawalBinding(input, dest), approvalJson ?? null, 'personal_starknet_withdrawal.approve');
    const out = await withUserTx(this.pool, uid, async (c) => {
      const r = await c.query<{ status: string; withdrawal: WithdrawalJson | null }>(
        'select * from ops.request_personal_starknet_withdrawal($1, $2, $3, $4, $5, $6)',
        [randomUUID(), input.clientRef, input.sourceAccountId, dest, input.amount, this.starknetNetwork().key],
      );
      const row = r.rows[0]!;
      await this.audit.record(
        { actor: uid, action: 'personal_starknet_withdrawal.request', target: row.withdrawal?.withdrawalId, outcome: row.status === 'OK' ? 'ALLOWED' : 'DENIED', requestId: req.requestId, details: { status: row.status } },
        c,
      );
      return row;
    });
    if (out.status === 'OK' && out.withdrawal) {
      await publishUserEvents(this.redis, [{ uid, kind: 'withdrawal', id: out.withdrawal.withdrawalId, status: out.withdrawal.state }]);
    }
    return { status: out.status, withdrawal: out.withdrawal ? toWithdrawal(out.withdrawal) : null };
  }

  @Query(() => [PersonalWithdrawalView])
  async personalWithdrawals(@Context('req') req: ObibaRequest): Promise<PersonalWithdrawalView[]> {
    const { uid } = identityOf(req);
    const r = await withUserTx(this.pool, uid, (c) => c.query<{ w: WithdrawalJson }>('select w from ops.my_personal_withdrawals(20) as w'));
    return r.rows.map((x) => toWithdrawal(x.w));
  }
}
