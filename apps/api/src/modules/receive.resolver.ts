import { Inject } from '@nestjs/common';
import { Args, Context, Field, ID, Int, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { DepositRouteRegistry, STELLAR_PASSPHRASES, StellarMemoDepositAdapter, type DepositAccountKind } from '@obiba/intents';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { PG_POOL } from '../infra/tokens';
import { RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';

export const DEPOSIT_ROUTES = Symbol('DEPOSIT_ROUTES');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BUSINESS_ID = /^[0-9a-f]{24}$/;
const LIVE_SECONDS = 180;

export function buildDepositRoutes(config: AppConfig): DepositRouteRegistry {
  const registry = new DepositRouteRegistry();
  if (config.STELLAR_DEPOSIT_ROUTES !== 'off' && config.STELLAR_HORIZON_URL && config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS && config.STELLAR_USDC_ISSUER) {
    const network = config.STELLAR_DEPOSIT_ROUTES === 'mainnet' ? 'stellar' : 'stellar-testnet';
    registry.register(
      new StellarMemoDepositAdapter({
        horizonUrl: config.STELLAR_HORIZON_URL,
        network,
        passphrase: STELLAR_PASSPHRASES[network],
        destination: config.STELLAR_SETTLEMENT_CUSTODY_ADDRESS,
        usdcIssuer: config.STELLAR_USDC_ISSUER,
      }),
    );
  }
  return registry;
}

@ObjectType()
export class ObibaReceiveId {
  @Field() handle!: string;
  @Field(() => ID, { nullable: true }) creditsAccountId!: string | null;
  @Field(() => String, { nullable: true }) creditsAccountLabel!: string | null;
}

@ObjectType()
export class ReceiveRoute {
  @Field(() => ID, { nullable: true }) routeId!: string | null;
  @Field() adapter!: string;
  @Field() chain!: string;
  @Field() network!: string;
  @Field() networkName!: string;
  @Field() assetSymbol!: string;
  @Field(() => String, { nullable: true }) assetIssuer!: string | null;
  @Field(() => Int) assetDecimals!: number;
  @Field() attribution!: string;
  @Field(() => String, { nullable: true }) address!: string | null;
  @Field(() => String, { nullable: true }) memo!: string | null;
  @Field(() => String, { nullable: true }) memoType!: string | null;
  @Field() minAmount!: string;
  @Field() available!: boolean;
  @Field(() => String, { nullable: true }) unavailableReason!: string | null;
}

@ObjectType()
export class ReceiveOptions {
  @Field() accountKind!: string;
  @Field(() => ID) accountId!: string;
  @Field() accountLabel!: string;
  @Field() privacy!: string;
  @Field(() => ObibaReceiveId, { nullable: true }) obibaId!: ObibaReceiveId | null;
  @Field(() => [ReceiveRoute]) routes!: ReceiveRoute[];
  @Field() otherNetworks!: boolean;
}

@ObjectType()
export class ReceiveActivity {
  @Field(() => ID) id!: string;
  @Field() state!: string;
  @Field(() => String, { nullable: true }) amount!: string | null;
  @Field() txHash!: string;
  @Field(() => ID, { nullable: true }) depositId!: string | null;
  @Field() detectedAt!: string;
  @Field(() => String, { nullable: true }) creditedAt!: string | null;
}

function decimalUnits(units: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const frac = (units % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${units / base}.${frac}` : (units / base).toString();
}

@Resolver()
export class ReceiveResolver {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DEPOSIT_ROUTES) private readonly routes: DepositRouteRegistry,
  ) {}

  @Query(() => ReceiveOptions)
  @RateLimit('quote')
  async receiveOptions(
    @Context('req') req: ObibaRequest,
    @Args('personalAccountId', { type: () => ID, nullable: true }) personalAccountId: string | null,
    @Args('businessId', { type: () => String, nullable: true }) businessId: string | null,
  ): Promise<ReceiveOptions> {
    const { uid } = identityOf(req);
    if ((personalAccountId == null) === (businessId == null)) throw appError('BAD_INPUT', 'personalAccountId');
    const kind: DepositAccountKind = personalAccountId != null ? 'PERSONAL' : 'BUSINESS';
    const account = (personalAccountId ?? businessId)!;
    if (kind === 'PERSONAL' ? !UUID.test(account) : !BUSINESS_ID.test(account)) throw appError('BAD_INPUT', kind === 'PERSONAL' ? 'personalAccountId' : 'businessId');

    return withUserTx(this.pool, uid, async (c) => {
      const ctx = (
        await c.query<{ account_label: string; privacy: 'public' | 'confidential'; handle: string | null; credits_account_id: string | null; credits_account_label: string | null }>(
          'select * from ops.receive_context($1, $2)',
          [kind, account],
        )
      ).rows[0];
      if (!ctx) throw appError('NOT_FOUND', kind === 'PERSONAL' ? 'personalAccountId' : 'businessId');

      const routes: ReceiveRoute[] = [];
      for (const adapter of this.routes.forAccount(kind, ctx.privacy)) {
        const spec = adapter.spec;
        const base = {
          adapter: spec.adapter,
          chain: spec.chain,
          network: spec.network,
          networkName: spec.networkName,
          assetSymbol: spec.asset.symbol,
          assetIssuer: spec.asset.issuer,
          assetDecimals: spec.asset.decimals,
          attribution: spec.attribution,
          minAmount: decimalUnits(spec.minUnits, spec.asset.decimals),
        };
        const live = (await c.query<{ ok: boolean }>('select ops.deposit_route_live($1, $2) as ok', [spec.scanner, LIVE_SECONDS])).rows[0]?.ok === true;
        if (!live) {
          routes.push({ ...base, routeId: null, address: null, memo: null, memoType: null, available: false, unavailableReason: 'Not available right now.' });
          continue;
        }
        const r = (
          await c.query<{ route_id: string; destination: string; reference: string | null; reference_type: string | null }>(
            'select route_id, destination, reference, reference_type from ops.ensure_deposit_route($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)',
            [
              kind,
              account,
              spec.adapter,
              spec.chain,
              spec.network,
              spec.chainId,
              spec.asset.id,
              spec.asset.symbol,
              spec.asset.issuer,
              spec.asset.decimals,
              spec.destination,
              spec.attribution,
              spec.referenceType,
              spec.minUnits.toString(),
              spec.confirmations,
            ],
          )
        ).rows[0]!;
        routes.push({ ...base, routeId: r.route_id, address: r.destination, memo: r.reference, memoType: r.reference_type, available: true, unavailableReason: null });
      }

      return {
        accountKind: kind,
        accountId: account,
        accountLabel: ctx.account_label,
        privacy: ctx.privacy,
        obibaId: kind === 'PERSONAL' && ctx.handle ? { handle: ctx.handle, creditsAccountId: ctx.credits_account_id, creditsAccountLabel: ctx.credits_account_label } : null,
        routes,
        otherNetworks: ctx.privacy === 'public' && this.config.DEPOSIT_NETWORKS !== 'none',
      };
    });
  }

  @Query(() => [ReceiveActivity])
  async receiveActivity(@Context('req') req: ObibaRequest, @Args('routeId', { type: () => ID }) routeId: string): Promise<ReceiveActivity[]> {
    const { uid } = identityOf(req);
    if (!UUID.test(routeId)) throw appError('BAD_INPUT', 'routeId');
    const rows = await withUserTx(this.pool, uid, (c) =>
      c.query<{ inbound_id: string; state: string; amount: string | null; tx_hash: string; deposit_id: string | null; detected_at: Date; credited_at: Date | null }>(
        'select * from ops.deposit_route_activity($1, 10)',
        [routeId],
      ),
    );
    return rows.rows.map((r) => ({
      id: String(r.inbound_id),
      state: r.state,
      amount: r.amount,
      txHash: r.tx_hash,
      depositId: r.deposit_id,
      detectedAt: new Date(r.detected_at).toISOString(),
      creditedAt: r.credited_at ? new Date(r.credited_at).toISOString() : null,
    }));
  }
}
