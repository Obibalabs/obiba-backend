import { Field, Int, ObjectType } from '@nestjs/graphql';
import { chargedBps, obibaFeeUnits } from '@obiba/domain';
import { computeExchangeRate, formatTokenUnits } from '@obiba/intents';

export const QUOTE_SOURCE = 'NEAR Intents 1Click';

@ObjectType()
export class QuoteFees {
  @Field() source!: string;
  @Field(() => String, { nullable: true }) amountInUsd!: string | null;
  @Field(() => String, { nullable: true }) amountOutUsd!: string | null;
  @Field(() => String, { nullable: true }) providerSpreadUsd!: string | null;
  @Field(() => Int) appFeeBps!: number;
  @Field() obibaFee!: string;
}

@ObjectType()
export class QuoteView {
  @Field() asset!: string;
  @Field() amountIn!: string;
  @Field() minAmountIn!: string;
  @Field() amountOut!: string;
  @Field() minAmountOut!: string;
  @Field() totalDebit!: string;
  @Field() deadline!: string;
  @Field(() => Int, { nullable: true }) timeEstimateSeconds!: number | null;
  @Field(() => String, { nullable: true }) exchangeRate!: string | null;
  @Field(() => String, { nullable: true }) sourceSymbol!: string | null;
  @Field(() => Int, { nullable: true }) sourceDecimals!: number | null;
  @Field(() => String, { nullable: true }) destinationSymbol!: string | null;
  @Field(() => Int, { nullable: true }) destinationDecimals!: number | null;
  @Field(() => String, { nullable: true }) amountInFormatted!: string | null;
  @Field(() => String, { nullable: true }) amountOutFormatted!: string | null;
  @Field(() => QuoteFees) fees!: QuoteFees;
}

const USD = /^\d{1,15}(\.\d{1,8})?$/;

function usdCents(v: unknown): bigint | null {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v : '';
  if (!USD.test(s)) return null;
  const [w, f = ''] = s.split('.');
  return BigInt(w!) * 100_000_000n + BigInt(f.padEnd(8, '0'));
}

function fmt(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const w = a / 100_000_000n;
  const f = (a % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${w}${f ? `.${f}` : ''}`;
}

export interface PricedQuote {
  quote?: Record<string, unknown>;
  quoteRequest?: unknown;
}

export function feesOf(res: PricedQuote | null | undefined, amountIn?: string): QuoteFees {
  const quote = res?.quote;
  const appFeeBps = chargedBps(res?.quoteRequest);
  const units = String(quote?.amountIn ?? amountIn ?? '');
  const inUsd = usdCents(quote?.amountInUsd);
  const outUsd = usdCents(quote?.amountOutUsd);
  const ours = inUsd === null ? 0n : obibaFeeUnits(inUsd, appFeeBps);
  const spread = inUsd === null || outUsd === null ? null : inUsd - outUsd - ours;
  return {
    source: QUOTE_SOURCE,
    amountInUsd: inUsd === null ? null : fmt(inUsd),
    amountOutUsd: outUsd === null ? null : fmt(outUsd),
    providerSpreadUsd: spread === null ? null : fmt(spread < 0n && appFeeBps > 0 ? 0n : spread),
    appFeeBps,
    obibaFee: /^\d{1,39}$/.test(units) ? obibaFeeUnits(BigInt(units), appFeeBps).toString() : '0',
  };
}

export interface QuoteMeta {
  sourceSymbol?: string | null;
  sourceDecimals?: number | null;
  destinationSymbol?: string | null;
  destinationDecimals?: number | null;
}

export function quoteView(
  asset: string,
  res: PricedQuote,
  fallbackAmount: string,
  meta: QuoteMeta = {},
): QuoteView {
  const q = res.quote ?? {};
  const amountIn = String(q.amountIn ?? fallbackAmount);
  const amountOut = String(q.amountOut ?? '');
  const sourceDecimals = meta.sourceDecimals ?? null;
  const destinationDecimals = meta.destinationDecimals ?? null;
  const exchangeRate =
    sourceDecimals !== null && destinationDecimals !== null
      ? computeExchangeRate(amountIn, sourceDecimals, amountOut, destinationDecimals)
      : null;
  const amountInFormatted =
    typeof q.amountInFormatted === 'string'
      ? q.amountInFormatted
      : sourceDecimals !== null
        ? formatTokenUnits(amountIn, sourceDecimals)
        : null;
  const amountOutFormatted =
    typeof q.amountOutFormatted === 'string'
      ? q.amountOutFormatted
      : destinationDecimals !== null && amountOut
        ? formatTokenUnits(amountOut, destinationDecimals)
        : null;
  return {
    asset,
    amountIn,
    minAmountIn: String(q.minAmountIn ?? amountIn),
    amountOut,
    minAmountOut: String(q.minAmountOut ?? q.amountOut ?? ''),
    totalDebit: amountIn,
    deadline: String(q.deadline ?? ''),
    timeEstimateSeconds: typeof q.timeEstimate === 'number' ? q.timeEstimate : null,
    exchangeRate,
    sourceSymbol: meta.sourceSymbol ?? null,
    sourceDecimals,
    destinationSymbol: meta.destinationSymbol ?? null,
    destinationDecimals,
    amountInFormatted,
    amountOutFormatted,
    fees: feesOf(res, fallbackAmount),
  };
}
