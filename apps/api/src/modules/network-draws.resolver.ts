import { Inject } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type Redis from 'ioredis';
import type { Pool, PoolClient } from 'pg';
import { withUserTx } from '@obiba/db';
import { publishUserEvents, USDC_DECIMALS } from '@obiba/domain';
import {
  DRAW_WINDOW_SECONDS,
  deriveOnchainOpId,
  networkDrawAuthorization,
  networkDrawKey,
  networkDrawPayload,
  savingsWebAuthnSignature,
  starknetNetworkForChainId,
} from '@obiba/starknet-service';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { PG_POOL, REDIS } from '../infra/tokens';
import { RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import { StarknetBackendService } from './starknet.service';
import { requireSavingsSpending } from '../security/savings-hold';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREPARE_WINDOW_SECONDS = 900;

@ObjectType()
export class NetworkFundingView {
  @Field() drawableUnits!: string;
  @Field() pendingUnits!: string;
  @Field() blockedUnits!: string;
  @Field(() => Int) decimals!: number;
  @Field() enabled!: boolean;
  @Field(() => ID, { nullable: true }) accountId!: string | null;
}

@ObjectType()
export class SpendingPlanView {
  @Field() status!: string;
  @Field() ledgerUnits!: string;
  @Field() drawUnits!: string;
  @Field() drawableUnits!: string;
  @Field() pendingUnits!: string;
  @Field(() => Int) decimals!: number;
}

@ObjectType()
export class NetworkDrawChallengeView {
  @Field(() => ID) accountId!: string;
  @Field() credentialId!: string;
  @Field() digest!: string;
  @Field() nonce!: string;
  @Field(() => Int) expires!: number;
  @Field() units!: string;
  @Field() custodyAddress!: string;
}

@ObjectType()
export class NetworkDrawView {
  @Field(() => ID) drawId!: string;
  @Field() state!: string;
  @Field() units!: string;
  @Field() creditUnits!: string;
  @Field() network!: string;
  @Field(() => String, { nullable: true }) txHash!: string | null;
  @Field(() => String, { nullable: true }) businessId!: string | null;
  @Field() createdAt!: string;
  @Field(() => String, { nullable: true }) settledAt!: string | null;
}

@InputType()
export class PrepareNetworkDrawInput {
  @Field(() => String, { nullable: true }) amountUnits!: string | null;
  @Field(() => ID, { nullable: true }) businessId!: string | null;
}

@InputType()
export class AuthorizeNetworkDrawInput {
  @Field(() => ID) accountId!: string;
  @Field() nonce!: string;
  @Field(() => Int) expires!: number;
  @Field() units!: string;
  @Field(() => [String]) signature!: string[];
  @Field(() => ID, { nullable: true }) businessId!: string | null;
  @Field(() => ID, { nullable: true }) depositId!: string | null;
}

interface DrawAccount {
  account_id: string;
  smart_account_address: string;
  free_units: string;
}

@Resolver()
export class NetworkDrawsResolver {
  constructor(
    private readonly starknet: StarknetBackendService,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly audit: AuditService,
  ) {}

  private assetDecimals(): number {
    return this.config.STARKNET_ASSET_DECIMALS ?? USDC_DECIMALS;
  }

  private creditUnits(units: bigint): bigint {
    const decimals = this.assetDecimals();
    if (decimals === USDC_DECIMALS) return units;
    if (USDC_DECIMALS > decimals) return units * 10n ** BigInt(USDC_DECIMALS - decimals);
    return units / 10n ** BigInt(decimals - USDC_DECIMALS);
  }

  private async custodyAddress(c: PoolClient): Promise<string> {
    const row = (
      await c.query<{ account: string }>('select account from ops.starknet_funder_status where id = 1')
    ).rows[0];
    if (!row?.account) throw appError('SERVICE_PAUSED');
    return row.account;
  }

  private async drawAccount(c: PoolClient): Promise<DrawAccount> {
    const row = (
      await c.query<DrawAccount>(
        'select account_id, smart_account_address, free_units from ops.my_network_accounts() limit 1',
      )
    ).rows[0];
    if (!row) throw appError('NOT_FOUND', 'accountId');
    return row;
  }

  private async mainAccountId(c: PoolClient): Promise<string> {
    const row = (
      await c.query<{ id: string }>(
        `select id from identity.personal_accounts
          where uid = ops.current_uid() and account_type = 'PUBLIC' and status = 'ACTIVE'
            and ledger_ref is not null and left(ledger_ref, 7) <> 'wallet:'
          order by slot limit 1`,
      )
    ).rows[0];
    if (!row) throw appError('NOT_FOUND', 'sourceAccountId');
    return row.id;
  }

  @Query(() => NetworkFundingView)
  @RateLimit('spending_read')
  async networkFunding(@Context('req') req: ObibaRequest): Promise<NetworkFundingView> {
    const { uid } = identityOf(req);
    const decimals = this.assetDecimals();
    if (!this.starknet.enabled) {
      return { drawableUnits: '0', pendingUnits: '0', blockedUnits: '0', decimals, enabled: false, accountId: null };
    }
    return withUserTx(this.pool, uid, async (c) => {
      const funds = (
        await c.query<{ drawable_units: string; pending_units: string; blocked_units: string }>(
          'select drawable_units, pending_units, blocked_units from ops.network_funds()',
        )
      ).rows[0];
      const room = (await c.query<{ enabled: boolean }>('select enabled from ops.network_draw_room()')).rows[0];
      const account = (
        await c.query<{ account_id: string }>('select account_id from ops.my_network_accounts() limit 1')
      ).rows[0];
      return {
        drawableUnits: funds?.drawable_units ?? '0',
        pendingUnits: funds?.pending_units ?? '0',
        blockedUnits: funds?.blocked_units ?? '0',
        decimals,
        enabled: room?.enabled === true,
        accountId: account?.account_id ?? null,
      };
    });
  }

  @Query(() => SpendingPlanView)
  @RateLimit('spending_read')
  async spendingPlan(
    @Context('req') req: ObibaRequest,
    @Args('sourceAccountId', { type: () => ID }) sourceAccountId: string,
    @Args('amountUnits') amountUnits: string,
  ): Promise<SpendingPlanView> {
    const { uid } = identityOf(req);
    if (!uuidPattern.test(sourceAccountId)) throw appError('BAD_INPUT', 'sourceAccountId');
    if (!/^[1-9]\d{0,38}$/.test(amountUnits)) throw appError('BAD_INPUT', 'amountUnits');
    const plan = await withUserTx(this.pool, uid, async (c) => readSpendingPlan(c, sourceAccountId, amountUnits));
    return { ...plan, decimals: USDC_DECIMALS };
  }

  @Query(() => [NetworkDrawView])
  @RateLimit('spending_read')
  async networkDraws(
    @Context('req') req: ObibaRequest,
    @Args('first', { type: () => Int, defaultValue: 10 }) first: number,
  ): Promise<NetworkDrawView[]> {
    const { uid } = identityOf(req);
    if (!this.starknet.enabled) return [];
    return withUserTx(this.pool, uid, async (c) => {
      const rows = await c.query<{
        draw_id: string; state: string; units: string; credit_units: string; network: string;
        tx_hash: string | null; business_id: string | null; created_at: Date; settled_at: Date | null;
      }>('select * from ops.my_network_draws($1)', [first]);
      return rows.rows.map((row) => ({
        drawId: row.draw_id,
        state: row.state,
        units: row.units,
        creditUnits: row.credit_units,
        network: row.network,
        txHash: row.tx_hash,
        businessId: row.business_id,
        createdAt: row.created_at.toISOString(),
        settledAt: row.settled_at ? row.settled_at.toISOString() : null,
      }));
    });
  }

  @Mutation(() => NetworkDrawChallengeView)
  @RateLimit('money')
  async prepareNetworkDraw(
    @Context('req') req: ObibaRequest,
    @Args('input') input: PrepareNetworkDrawInput,
  ): Promise<NetworkDrawChallengeView> {
    const { uid } = identityOf(req);
    const s = this.starknet.requireEnabled();
    if (input.amountUnits !== null && input.amountUnits !== undefined && !/^[1-9]\d{0,38}$/.test(input.amountUnits)) {
      throw appError('BAD_INPUT', 'amountUnits');
    }
    const bizId = input.businessId ?? null;
    if (bizId !== null && !/^[0-9a-f]{24}$/.test(bizId)) {
      throw appError('BAD_INPUT', 'businessId');
    }
    const prepared = await withUserTx(this.pool, uid, async (c) => {
      if (bizId !== null) {
        const allowed = (await c.query<{ ok: boolean }>("select ops.business_can($1, $2, 'treasury.manage') as ok", [bizId, uid])).rows[0]?.ok === true;
        if (!allowed) throw appError('FORBIDDEN', 'businessId');
      }
      const room = (await c.query<{ enabled: boolean }>('select enabled from ops.network_draw_room()')).rows[0];
      if (room?.enabled !== true) throw appError('SERVICE_PAUSED');
      const account = await this.drawAccount(c);
      const custody = await this.custodyAddress(c);
      const free = BigInt(account.free_units);
      const requested = input.amountUnits ? BigInt(input.amountUnits) : free;
      if (requested <= 0n || requested > free) throw appError('BAD_INPUT', 'amountUnits');
      const passkey = (
        await c.query<{ credential_id: string }>('select credential_id from starknet.savings_passkey($1)', [account.account_id])
      ).rows[0];
      if (!passkey) throw appError('NOT_FOUND', 'passkey');
      await requireSavingsSpending(c, account.account_id);
      return { account, custody, units: requested, credentialId: passkey.credential_id };
    });
    const expires = Math.floor(Date.now() / 1000) + PREPARE_WINDOW_SECONDS;
    const nonce = '0x' + randomBytes(16).toString('hex');
    const drawScope = bizId ? `business:${bizId}` : null;
    try {
      const authorization = networkDrawAuthorization({
        chainId: s.config.chainId,
        asset: s.config.asset,
        gatewayAddress: s.config.gatewayAddress,
        accountAddress: prepared.account.smart_account_address,
        custodyAddress: prepared.custody,
        opId: deriveOnchainOpId(prepared.account.smart_account_address, networkDrawKey(nonce, drawScope)),
        amountUnits: prepared.units,
        nonce,
        executeBefore: expires,
      });
      return {
        accountId: prepared.account.account_id,
        credentialId: prepared.credentialId,
        digest: authorization.digest,
        nonce: authorization.nonce,
        expires,
        units: prepared.units.toString(),
        custodyAddress: prepared.custody,
      };
    } catch {
      throw appError('BAD_INPUT', 'amountUnits');
    }
  }

  @Mutation(() => NetworkDrawView)
  @RateLimit('money', 'money_daily')
  async authorizeNetworkDraw(
    @Context('req') req: ObibaRequest,
    @Args('input') input: AuthorizeNetworkDrawInput,
  ): Promise<NetworkDrawView> {
    const { uid } = identityOf(req);
    const s = this.starknet.requireEnabled();
    const now = Math.floor(Date.now() / 1000);
    if (!uuidPattern.test(input.accountId)) throw appError('BAD_INPUT', 'accountId');
    if (input.depositId && !uuidPattern.test(input.depositId)) throw appError('BAD_INPUT', 'depositId');
    if (!/^[1-9]\d{0,38}$/.test(input.units)) throw appError('BAD_INPUT', 'units');
    if (!Number.isSafeInteger(input.expires) || input.expires <= now || input.expires > now + DRAW_WINDOW_SECONDS) {
      throw appError('BAD_INPUT', 'expires');
    }
    const bizId = input.businessId ?? null;
    if (bizId !== null && !/^[0-9a-f]{24}$/.test(bizId)) {
      throw appError('BAD_INPUT', 'businessId');
    }
    const units = BigInt(input.units);
    const account = await withUserTx(this.pool, uid, async (c) => {
      if (bizId !== null) {
        const allowed = (await c.query<{ ok: boolean }>("select ops.business_can($1, $2, 'treasury.manage') as ok", [bizId, uid])).rows[0]?.ok === true;
        if (!allowed) throw appError('FORBIDDEN', 'businessId');
      }
      const row = (
        await c.query<{ smart_account_address: string }>(
          'select smart_account_address from ops.my_network_accounts() where account_id = $1',
          [input.accountId],
        )
      ).rows[0];
      if (!row) throw appError('NOT_FOUND', 'accountId');
      await requireSavingsSpending(c, input.accountId);
      const custody = await this.custodyAddress(c);
      return { address: row.smart_account_address, custody };
    });
    const drawScope = bizId ? `business:${bizId}` : null;
    const drawKey = networkDrawKey(input.nonce, drawScope);
    let authorization: ReturnType<typeof networkDrawAuthorization>;
    let signature: string[];
    try {
      authorization = networkDrawAuthorization({
        chainId: s.config.chainId,
        asset: s.config.asset,
        gatewayAddress: s.config.gatewayAddress,
        accountAddress: account.address,
        custodyAddress: account.custody,
        opId: deriveOnchainOpId(account.address, drawKey),
        amountUnits: units,
        nonce: input.nonce,
        executeBefore: input.expires,
      });
      signature = savingsWebAuthnSignature(input.signature);
    } catch {
      throw appError('BAD_INPUT', 'signature');
    }
    const length = '0x' + signature.length.toString(16);
    const valid = await s.chain
      .callContract(account.address, 'is_valid_signature', [authorization.digest, length, ...signature])
      .catch(() => {
        throw appError('SERVICE_PAUSED');
      });
    if (!valid[0] || BigInt(valid[0]) !== BigInt('0x56414c4944')) throw appError('BAD_INPUT', 'signature');

    const drawId = randomUUID();
    const draw = await withUserTx(this.pool, uid, async (c) => {
      const personalAccountId = input.businessId ? null : await this.mainAccountId(c);
      const operation = await s.orchestrator.enqueueOperation(
        {
          accountId: input.accountId,
          idempotencyKey: drawKey,
          operationType: 'PUBLIC_TRANSFER',
          publicAmountUnits: units,
          destinationAddress: account.custody,
          outsideNonce: authorization.nonce,
          callPayload: [networkDrawPayload({
            accountAddress: account.address,
            calldata: authorization.calldata,
            signature,
          })],
        },
        c,
      );
      const opened = (
        await c.query<{ status: string; draw_id: string | null }>(
          'select * from ops.open_network_draw($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
          [
            drawId,
            input.accountId,
            operation.operation.id,
            units.toString(),
            this.creditUnits(units).toString(),
            account.custody,
            starknetNetworkForChainId(s.config.chainId),
            personalAccountId,
            input.businessId ?? null,
            input.depositId ?? null,
          ],
        )
      ).rows[0];
      if (!opened || opened.status !== 'OK' || !opened.draw_id) {
        throw appError(opened?.status === 'INSUFFICIENT_NETWORK_FUNDS' ? 'INSUFFICIENT_FUNDS' : 'SERVICE_PAUSED');
      }
      const row = (
        await c.query<{
          draw_id: string; state: string; units: string; credit_units: string; network: string;
          tx_hash: string | null; business_id: string | null; created_at: Date; settled_at: Date | null;
        }>('select * from ops.my_network_draws(50)')
      ).rows.find((entry) => entry.draw_id === opened.draw_id);
      if (!row) throw appError('SERVICE_PAUSED');
      return row;
    });
    await this.audit.record({
      actor: uid,
      action: 'network_draw.authorize',
      target: draw.draw_id,
      outcome: 'ALLOWED',
      requestId: req.requestId,
      details: { network: draw.network },
    });
    const notifyUids = draw.business_id
      ? (await withUserTx(this.pool, uid, (c) => c.query<{ uid: string }>('select uid from ops.business_member_uids($1)', [draw.business_id])).catch(() => ({ rows: [{ uid }] }))).rows.map((r) => r.uid)
      : [uid];
    await publishUserEvents(
      this.redis,
      [...new Set([uid, ...notifyUids])].map((u) => ({ uid: u, kind: 'balance' as const, id: draw.draw_id, status: draw.state })),
    );
    return {
      drawId: draw.draw_id,
      state: draw.state,
      units: draw.units,
      creditUnits: draw.credit_units,
      network: draw.network,
      txHash: draw.tx_hash,
      businessId: draw.business_id,
      createdAt: draw.created_at.toISOString(),
      settledAt: draw.settled_at ? draw.settled_at.toISOString() : null,
    };
  }
}

export interface SpendingPlan {
  status: string;
  ledgerUnits: string;
  drawUnits: string;
  drawableUnits: string;
  pendingUnits: string;
}

export async function readSpendingPlan(c: PoolClient, sourceAccountId: string, amountUnits: string): Promise<SpendingPlan> {
  const row = (
    await c.query<{
      status: string; ledger_units: string; draw_units: string; drawable_units: string; pending_units: string;
    }>('select * from ops.spend_funding_plan($1, $2)', [sourceAccountId, amountUnits])
  ).rows[0];
  return {
    status: row?.status ?? 'INSUFFICIENT_FUNDS',
    ledgerUnits: row?.ledger_units ?? '0',
    drawUnits: row?.draw_units ?? '0',
    drawableUnits: row?.drawable_units ?? '0',
    pendingUnits: row?.pending_units ?? '0',
  };
}
