import { Inject } from '@nestjs/common';
import { Args, Context, Field, ID, InputType, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { emailJob, enqueueEmail, getCountryConfig, parseDecimal, resolveCountryConfig } from '@obiba/domain';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { FxRates } from '../infra/fx';
import { PG_POOL } from '../infra/tokens';
import { RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';

const SIMULATION_DISCLOSURE =
  'Simulation only. No real funds are debited from your USDC balance and no real bank or mobile money payout occurs.';
const MAX_SIM_USDC = 100_000_000_000n;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

@ObjectType()
export class OffRampSimulationQuoteView {
  @Field() countryCode!: string;
  @Field() countryName!: string;
  @Field() localCurrency!: string;
  @Field() currencySymbol!: string;
  @Field(() => Int) currencyDecimals!: number;
  @Field() usdcAmount!: string;
  @Field(() => String, { nullable: true }) localAmount!: string | null;
  @Field(() => String, { nullable: true }) exchangeRate!: string | null;
  @Field(() => String, { nullable: true }) rateSource!: string | null;
  @Field(() => String, { nullable: true }) rateAsOf!: string | null;
  @Field(() => [String]) payoutMethods!: string[];
  @Field() status!: string;
  @Field() isSimulation!: boolean;
  @Field() disclosure!: string;
}

@ObjectType()
export class SimulatedOffRampView {
  @Field(() => ID) id!: string;
  @Field() countryCode!: string;
  @Field() localCurrency!: string;
  @Field() usdcAmount!: string;
  @Field(() => String, { nullable: true }) localAmount!: string | null;
  @Field(() => String, { nullable: true }) exchangeRate!: string | null;
  @Field(() => String, { nullable: true }) rateSource!: string | null;
  @Field(() => String, { nullable: true }) rateAsOf!: string | null;
  @Field() payoutMethod!: string;
  @Field() destinationLabel!: string;
  @Field() status!: string;
  @Field() isSimulation!: boolean;
  @Field() disclosure!: string;
  @Field() createdAt!: string;
}

@InputType()
export class SimulateOffRampInput {
  @Field() usdcAmount!: string;
  @Field(() => String, { nullable: true }) countryCode?: string | null;
  @Field() payoutMethod!: string;
  @Field() destinationLabel!: string;
}

interface SimRow {
  id: string;
  country_code: string;
  local_currency: string;
  usdc_amount: string;
  local_amount: string | null;
  exchange_rate: string | null;
  rate_source: string | null;
  rate_as_of: Date | null;
  payout_method: string;
  destination_label: string;
  status: string;
  disclosure: string;
  created_at: Date;
}

function toView(r: SimRow): SimulatedOffRampView {
  return {
    id: r.id,
    countryCode: r.country_code,
    localCurrency: r.local_currency,
    usdcAmount: r.usdc_amount,
    localAmount: r.local_amount,
    exchangeRate: r.exchange_rate,
    rateSource: r.rate_source,
    rateAsOf: r.rate_as_of ? new Date(r.rate_as_of).toISOString() : null,
    payoutMethod: r.payout_method,
    destinationLabel: r.destination_label,
    status: r.status,
    isSimulation: true,
    disclosure: r.disclosure,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

function formatScaled(units: bigint, rateStr: string, outDecimals: number): string {
  const [w = '0', f = ''] = rateStr.split('.');
  const rateMicro = BigInt(w) * 1_000_000n + BigInt(f.slice(0, 6).padEnd(6, '0'));
  const scale = 10n ** BigInt(outDecimals);
  const minor = (units * rateMicro * scale) / 1_000_000_000_000n;
  if (outDecimals === 0) return minor.toString();
  const whole = minor / scale;
  const frac = (minor % scale).toString().padStart(outDecimals, '0');
  return `${whole}.${frac}`;
}

@Resolver()
export class OffRampSimulationResolver {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly fx: FxRates,
    private readonly audit: AuditService,
  ) {}

  private async resolveTargetCountry(uid: string, countryCode?: string | null) {
    if (countryCode && countryCode.trim()) {
      const explicit = getCountryConfig(countryCode);
      if (!explicit) throw appError('BAD_INPUT', 'countryCode');
      return explicit;
    }
    const stored = await withUserTx(this.pool, uid, async (c) => {
      const r = await c.query<{ country_code: string }>('select country_code from identity.users where uid = $1', [uid]);
      return r.rows[0]?.country_code ?? null;
    });
    return resolveCountryConfig(stored);
  }

  private async rateForCurrency(currency: string): Promise<{ rate: string; source: string; asOf: string | null } | null> {
    if (currency === 'USD') {
      return { rate: '1', source: 'reference', asOf: new Date().toISOString() };
    }
    const live = await this.fx.usdRate(currency);
    if (!live) return null;
    return { rate: live.rate, source: live.source, asOf: live.asOf };
  }

  private parseUsdc(raw: string): bigint {
    let units: bigint;
    try {
      units = parseDecimal(raw.trim(), 6);
    } catch {
      throw appError('BAD_INPUT', 'usdcAmount');
    }
    if (units <= 0n || units > MAX_SIM_USDC) throw appError('BAD_INPUT', 'usdcAmount');
    return units;
  }

  @Query(() => OffRampSimulationQuoteView)
  @RateLimit('sandbox')
  async offRampSimulationQuote(
    @Context('req') req: ObibaRequest,
    @Args('usdcAmount') usdcAmount: string,
    @Args('countryCode', { type: () => String, nullable: true }) countryCode: string | null,
  ): Promise<OffRampSimulationQuoteView> {
    const { uid } = identityOf(req);
    const units = this.parseUsdc(usdcAmount);
    const cfg = await this.resolveTargetCountry(uid, countryCode);
    if (!cfg.features.offRampSimulation) throw appError('FORBIDDEN', 'offRampSimulation');
    const fx = await this.rateForCurrency(cfg.currency);
    const localAmount = fx ? formatScaled(units, fx.rate, cfg.currencyDecimals) : null;
    return {
      countryCode: cfg.countryCode,
      countryName: cfg.countryName,
      localCurrency: cfg.currency,
      currencySymbol: cfg.currencySymbol,
      currencyDecimals: cfg.currencyDecimals,
      usdcAmount: units.toString(),
      localAmount,
      exchangeRate: fx?.rate ?? null,
      rateSource: fx?.source ?? null,
      rateAsOf: fx?.asOf ?? null,
      payoutMethods: cfg.offRampMethods,
      status: 'SIMULATION_ONLY',
      isSimulation: true,
      disclosure: SIMULATION_DISCLOSURE,
    };
  }

  @Mutation(() => SimulatedOffRampView)
  @RateLimit('sandbox')
  async simulateOffRamp(
    @Context('req') req: ObibaRequest,
    @Args('input') input: SimulateOffRampInput,
  ): Promise<SimulatedOffRampView> {
    const { uid } = identityOf(req);
    const units = this.parseUsdc(input.usdcAmount);
    const cfg = await this.resolveTargetCountry(uid, input.countryCode ?? null);
    if (!cfg.features.offRampSimulation) throw appError('FORBIDDEN', 'offRampSimulation');
    const method = input.payoutMethod.trim();
    if (!cfg.offRampMethods.includes(method)) throw appError('BAD_INPUT', 'payoutMethod');
    const destination = input.destinationLabel.trim().replace(/\s+/g, ' ');
    if (destination.length < 2 || destination.length > 120 || CONTROL.test(destination)) {
      throw appError('BAD_INPUT', 'destinationLabel');
    }
    const fx = await this.rateForCurrency(cfg.currency);
    const localAmount = fx ? formatScaled(units, fx.rate, cfg.currencyDecimals) : null;
    return withUserTx(this.pool, uid, async (c) => {
      const inserted = (
        await c.query<SimRow>(
          `insert into ops.simulated_offramps(
             uid, country_code, local_currency, usdc_amount, local_amount,
             exchange_rate, rate_source, rate_as_of, payout_method, destination_label, status, disclosure
           ) values ($1, $2, $3, $4::numeric, $5, $6, $7, $8::timestamptz, $9, $10, 'SIMULATION_ONLY', $11)
           returning *`,
          [
            uid,
            cfg.countryCode,
            cfg.currency,
            units.toString(),
            localAmount,
            fx?.rate ?? null,
            fx?.source ?? null,
            fx?.asOf ?? null,
            method,
            destination,
            SIMULATION_DISCLOSURE,
          ],
        )
      ).rows[0]!;
      await this.audit.record(
        {
          actor: uid,
          action: 'offramp.simulated',
          target: inserted.id,
          outcome: 'ALLOWED',
          requestId: req.requestId,
          details: { countryCode: cfg.countryCode, currency: cfg.currency, status: 'SIMULATION_ONLY' },
        },
        c,
      );
      await enqueueEmail(
        c,
        emailJob('OFFRAMP_SIMULATED', { uid }, `offramp:sim:${inserted.id}`, {
          simulationId: inserted.id,
          usdcUnits: units.toString(),
          localCurrency: cfg.currency,
          localAmount,
          payoutMethod: method.slice(0, 80),
          countryName: cfg.countryName.slice(0, 80),
          at: new Date(inserted.created_at).toISOString(),
        }),
      );
      return toView(inserted);
    });
  }

  @Query(() => [SimulatedOffRampView])
  async simulatedOffRamps(
    @Context('req') req: ObibaRequest,
    @Args('first', { type: () => Int, defaultValue: 10 }) first: number,
  ): Promise<SimulatedOffRampView[]> {
    const { uid } = identityOf(req);
    const limit = Math.max(1, Math.min(Math.trunc(first || 10), 50));
    return withUserTx(this.pool, uid, async (c) => {
      const rows = (
        await c.query<SimRow>(
          'select * from ops.simulated_offramps where uid = $1 order by created_at desc limit $2',
          [uid, limit],
        )
      ).rows;
      return rows.map(toView);
    });
  }
}
