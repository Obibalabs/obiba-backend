import { Inject, Logger, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import { Args, Context, Field, ID, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { Pool, PoolClient } from 'pg';
import { withUserTx } from '@obiba/db';
import { WATCH_HOT_KEY, WATCH_HOT_MS } from '@obiba/domain';
import {
  DepositRouteRegistry,
  IncomingDepositRegistry,
  STELLAR_PASSPHRASES,
  StellarMemoDepositAdapter,
  type DepositAccountKind,
  originsFor,
  type IncomingDepositFeed,
} from '@obiba/intents';
import { businessDepositScanner, depositScanner } from '@obiba/starknet-service';
import { APP_CONFIG, type AppConfig } from '../config';
import { appError } from '../errors';
import { PG_POOL, PRIVATE_BALANCES, REDIS } from '../infra/tokens';
import { AddsMoney, RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import { DEPOSIT_WATCH_SECONDS, NearDepositSource, QuotedDepositSource, nearDepositAccount, RouteDepositSource, StarknetDepositSource, StellarWalletDepositSource } from './incoming/sources';
import { personalDepositAccount } from './incoming/starknet-accounts';
import type { PrivateBalances } from './private-balance.resolver';
import { StarknetBackendService } from './starknet.service';

export const DEPOSIT_ROUTES = Symbol('DEPOSIT_ROUTES');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BUSINESS_ID = /^[0-9a-f]{24}$/;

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
  @Field(() => ID, { nullable: true }) creditsAccountId!: string | null;
  @Field(() => String, { nullable: true }) creditsAccountLabel!: string | null;
}

@ObjectType()
export class IncomingDepositView {
  @Field(() => ID) id!: string;
  @Field() chain!: string;
  @Field() network!: string;
  @Field() networkName!: string;
  @Field(() => String, { nullable: true }) assetSymbol!: string | null;
  @Field(() => Int) assetDecimals!: number;
  @Field(() => String, { nullable: true }) amount!: string | null;
  @Field() txHash!: string;
  @Field() creditsTo!: string;
  @Field() phase!: string;
  @Field(() => String, { nullable: true }) reason!: string | null;
  @Field() detectedAt!: string;
  @Field(() => String, { nullable: true }) completedAt!: string | null;
}

@ObjectType()
export class DepositWatch {
  @Field() chain!: string;
  @Field() network!: string;
  @Field() live!: boolean;
}

@ObjectType()
export class IncomingDeposits {
  @Field(() => [DepositWatch]) watching!: DepositWatch[];
  @Field(() => [IncomingDepositView]) deposits!: IncomingDepositView[];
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
    private readonly starknet: StarknetBackendService,
    @Optional() @Inject(PRIVATE_BALANCES) privateBalances?: PrivateBalances | null,
    @Optional() @Inject(REDIS) redis?: Redis | null,
  ) {
    const mainnet = config.NEAR_NETWORK === 'mainnet';
    const wallets = privateBalances?.service;
    const log = new Logger('IncomingDeposits');
    this.starknetNetwork = mainnet ? { network: 'starknet', networkName: 'Starknet' } : { network: 'starknet-sepolia', networkName: 'Starknet Sepolia' };
    this.incoming = new IncomingDepositRegistry((source) => log.warn(`${source} status unavailable`))
      .register(new RouteDepositSource(pool, routes))
      .register(new StarknetDepositSource(pool, starknet, this.starknetNetwork))
      .register(
        new StellarWalletDepositSource(
          wallets ? () => wallets.wallets() : null,
          mainnet ? { network: 'stellar', networkName: 'Stellar' } : { network: 'stellar-testnet', networkName: 'Stellar Testnet' },
        ),
      );
    if (config.DEPOSIT_NETWORKS === 'mainnet') this.incoming.register(new QuotedDepositSource(pool, new Map(originsFor('mainnet').map((o) => [o.key, o]))));
    if (mainnet) {
      this.incoming.register(
        new NearDepositSource(pool, { network: 'near', networkName: 'NEAR', ownSuffix: config.ACCOUNT_SUFFIX.startsWith('.') ? config.ACCOUNT_SUFFIX : `.${config.ACCOUNT_SUFFIX}` }, (uid) => {
          void redis?.zadd(WATCH_HOT_KEY, Date.now() + WATCH_HOT_MS, uid).catch(() => undefined);
        }),
      );
    }
  }

  private async nearRoute(c: PoolClient, personalAccountId: string, label: string): Promise<ReceiveRoute | null> {
    if (this.config.NEAR_NETWORK !== 'mainnet') return null;
    const address = await nearDepositAccount(c, personalAccountId);
    if (!address) return null;
    return {
      routeId: null,
      adapter: 'near_wallet',
      chain: 'near',
      network: 'near',
      networkName: 'NEAR',
      assetSymbol: 'USDC',
      assetIssuer: null,
      assetDecimals: 6,
      attribution: 'DEDICATED_ADDRESS',
      address,
      memo: null,
      memoType: null,
      minAmount: '0',
      available: true,
      unavailableReason: null,
      creditsAccountId: personalAccountId,
      creditsAccountLabel: label,
    };
  }

  private readonly incoming: IncomingDepositRegistry;
  private readonly starknetNetwork: { network: string; networkName: string };

  private accountOf(personalAccountId: string | null, businessId: string | null): { kind: DepositAccountKind; account: string } {
    if ((personalAccountId == null) === (businessId == null)) throw appError('BAD_INPUT', 'personalAccountId');
    const kind: DepositAccountKind = personalAccountId != null ? 'PERSONAL' : 'BUSINESS';
    const account = (personalAccountId ?? businessId)!;
    if (kind === 'PERSONAL' ? !UUID.test(account) : !BUSINESS_ID.test(account)) throw appError('BAD_INPUT', kind === 'PERSONAL' ? 'personalAccountId' : 'businessId');
    return { kind, account };
  }

  private async starknetRoute(c: PoolClient, uid: string): Promise<ReceiveRoute | null> {
    const chain = this.starknet.config;
    if (!this.starknet.enabled || !chain) return null;
    const home = (
      await c.query<{ id: string; label: string }>(
        "select id, label from identity.personal_accounts where uid = $1 and account_type = 'PUBLIC' and slot = 1 and status = 'ACTIVE'",
        [uid],
      )
    ).rows[0];
    if (!home) return null;
    const account = await personalDepositAccount(this.starknet, uid, c);
    const live = (await c.query<{ ok: boolean }>('select ops.deposit_route_live($1, $2) as ok', [depositScanner(chain.chainId), DEPOSIT_WATCH_SECONDS])).rows[0]?.ok === true;
    const available = Boolean(account) && live;
    const savings = account
      ? (await c.query<{ id: string; label: string }>(
          `select id, label from identity.personal_accounts
            where uid = $1 and account_type = 'CONFIDENTIAL' and status = 'ACTIVE' and starknet.receives_into_savings($2)
            order by slot limit 1`,
          [uid, account.id],
        )).rows[0]
      : undefined;
    const credits = savings ?? home;
    return {
      ...this.starknetNetwork,
      routeId: null,
      adapter: 'starknet_account',
      chain: 'starknet',
      assetSymbol: chain.asset.symbol,
      assetIssuer: null,
      assetDecimals: chain.asset.decimals,
      attribution: 'DEDICATED_ADDRESS',
      address: available ? account!.smartAccountAddress : null,
      memo: null,
      memoType: null,
      minAmount: '0',
      available,
      unavailableReason: available ? null : account ? 'Not available right now.' : 'Your address is being prepared.',
      creditsAccountId: credits.id,
      creditsAccountLabel: credits.label,
    };
  }

  private async businessStarknetRoute(c: PoolClient): Promise<ReceiveRoute | null> {
    const chain = this.starknet.config;
    if (!this.starknet.enabled || !chain) return null;
    const custody = this.config.STARKNET_FUNDER_ADDRESS
      ?? (await c.query<{ account: string }>('select account from ops.starknet_funder_status where id = 1').catch(() => ({ rows: [] }))).rows[0]?.account
      ?? null;
    if (!custody) return null;
    const live = (await c.query<{ ok: boolean }>('select ops.deposit_route_live($1, $2) as ok', [businessDepositScanner(chain.chainId), DEPOSIT_WATCH_SECONDS])).rows[0]?.ok === true;
    return {
      ...this.starknetNetwork,
      routeId: null,
      adapter: 'starknet_direct',
      chain: 'starknet',
      assetSymbol: chain.asset.symbol,
      assetIssuer: chain.asset.address,
      assetDecimals: chain.asset.decimals,
      attribution: 'CONTRACT_REFERENCE',
      address: null,
      memo: null,
      memoType: null,
      minAmount: '0.01',
      available: live,
      unavailableReason: live ? null : 'Not available right now.',
      creditsAccountId: null,
      creditsAccountLabel: 'Business Treasury',
    };
  }

  @Query(() => ReceiveOptions)
  @RateLimit('quote')
  @AddsMoney()
  async receiveOptions(
    @Context('req') req: ObibaRequest,
    @Args('personalAccountId', { type: () => ID, nullable: true }) personalAccountId: string | null,
    @Args('businessId', { type: () => String, nullable: true }) businessId: string | null,
  ): Promise<ReceiveOptions> {
    const { uid } = identityOf(req);
    const { kind, account } = this.accountOf(personalAccountId, businessId);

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
          creditsAccountId: kind === 'PERSONAL' ? account : null,
          creditsAccountLabel: kind === 'PERSONAL' ? ctx.account_label : null,
        };
        const live = (await c.query<{ ok: boolean }>('select ops.deposit_route_live($1, $2) as ok', [spec.scanner, DEPOSIT_WATCH_SECONDS])).rows[0]?.ok === true;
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

      if (kind === 'PERSONAL') {
        const near = await this.nearRoute(c, account, ctx.account_label);
        if (near) routes.push(near);
        const starknet = await this.starknetRoute(c, uid);
        if (starknet) routes.push(starknet);
      } else {
        const starknet = await this.businessStarknetRoute(c);
        if (starknet) routes.push(starknet);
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

  @Mutation(() => ReceiveRoute)
  @RateLimit('quote')
  @AddsMoney()
  async chooseReceiveAccount(
    @Context('req') req: ObibaRequest,
    @Args('personalAccountId', { type: () => ID }) personalAccountId: string,
  ): Promise<ReceiveRoute> {
    const { uid } = identityOf(req);
    const { account } = this.accountOf(personalAccountId, null);
    return withUserTx(this.pool, uid, async (c) => {
      const chosen = (
        await c.query<{ account_type: string }>("select account_type from identity.personal_accounts where id = $1 and uid = $2 and status = 'ACTIVE'", [account, uid])
      ).rows[0];
      if (!chosen) throw appError('NOT_FOUND', 'personalAccountId');
      const receiving = await personalDepositAccount(this.starknet, uid, c);
      if (receiving) {
        await c.query(
          `insert into starknet.receive_choices(account_id, owner_uid, destination) values ($1, $2, $3)
           on conflict (account_id) do update set destination = excluded.destination, chosen_at = now()
             where receive_choices.destination <> excluded.destination`,
          [receiving.id, uid, chosen.account_type === 'CONFIDENTIAL' ? 'SAVINGS' : 'PUBLIC'],
        );
      }
      const route = await this.starknetRoute(c, uid);
      if (!route) throw appError('NOT_FOUND', 'personalAccountId');
      return route;
    });
  }

  @Query(() => IncomingDeposits)
  async incomingDeposits(
    @Context('req') req: ObibaRequest,
    @Args('personalAccountId', { type: () => ID, nullable: true }) personalAccountId: string | null,
    @Args('businessId', { type: () => String, nullable: true }) businessId: string | null,
  ): Promise<IncomingDepositFeed> {
    const { uid } = identityOf(req);
    const { kind, account } = this.accountOf(personalAccountId, businessId);
    const ctx = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ privacy: 'public' | 'confidential' }>('select privacy from ops.receive_context($1, $2)', [kind, account])).rows[0],
    );
    if (!ctx) throw appError('NOT_FOUND', kind === 'PERSONAL' ? 'personalAccountId' : 'businessId');
    return this.incoming.read({ uid, kind, account, privacy: ctx.privacy });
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
