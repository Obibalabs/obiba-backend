import type { Logger } from 'pino';
import type { Pool } from 'pg';
import { publishUserEvents, type EventPublisher } from '@obiba/domain';
import { SettlementError, slippageForMinimum, type OneClickRoutingProvider } from '@obiba/intents';
import { verifyStarknetTransfer, type RpcStarknetClient } from '@obiba/starknet-service';

type ReceiptReader = Pick<RpcStarknetClient, 'getTransactionReceipt'>;

interface SourceRow {
  order_id: string;
  uid: string;
  execution: string;
  source_network: string;
  amount: string;
  payer: string | null;
  recipient: string;
  status: 'PENDING' | 'CONFIRMED' | 'FAILED' | 'REVIEW';
  tx_hash: string | null;
  error_code: string | null;
}

interface QuoteRow {
  withdrawal_id: string;
  order_id: string;
  uid: string;
  amount: string;
  network: string;
  recipient: string;
  target: Record<string, unknown> & { assetId?: string | null };
  min_out: string;
}

export interface WithdrawalOrderOptions {
  starknetReaders: ReceiptReader[];
  starknetToken: string;
  poolAddress: string | null;
  router: Pick<OneClickRoutingProvider, 'quoteRoute'> | null;
  originAsset: string | null;
  paused: () => Promise<boolean>;
  publisher?: EventPublisher;
  now?: () => number;
}

export class WithdrawalOrderWorker {
  constructor(
    private readonly pool: Pool,
    private readonly log: Logger,
    private readonly opts: WithdrawalOrderOptions,
  ) {}

  async run(): Promise<{ settled: number; quoted: number }> {
    await this.pool.query('select ops.expire_withdrawal_orders()');
    const settled = await this.settleSources();
    const quoted = await this.attachQuotes();
    return { settled, quoted };
  }

  private async settleSources(): Promise<number> {
    const { rows } = await this.pool.query<SourceRow>('select * from ops.withdrawal_sources_due(20)');
    let moved = 0;
    for (const row of rows) {
      try {
        if (await this.settleSource(row)) moved += 1;
      } catch (err) {
        this.log.warn({ orderId: row.order_id, err: (err as Error).message.slice(0, 120) }, 'withdrawal source check deferred');
      }
    }
    return moved;
  }

  private async settleSource(row: SourceRow): Promise<boolean> {
    if (row.status === 'FAILED' || row.status === 'REVIEW') return this.failSource(row, row.status === 'REVIEW');
    const early = row.status === 'PENDING' && row.execution !== 'ACCOUNT_TRANSFER' && row.tx_hash !== null;
    if ((row.status !== 'CONFIRMED' && !early) || !row.tx_hash) return this.touch(row);
    const payer = row.execution === 'ACCOUNT_TRANSFER' ? row.payer : this.opts.poolAddress;
    if (!payer) return this.touch(row);
    const evidence = await verifyStarknetTransfer(this.opts.starknetReaders, {
      txHash: row.tx_hash, token: this.opts.starknetToken, recipient: row.recipient, amountUnits: BigInt(row.amount), payer,
    });
    if (evidence.state === 'pending' || (early && evidence.state === 'mismatch')) return this.touch(row);
    if (evidence.state === 'mismatch') {
      this.log.error({ orderId: row.order_id, reason: evidence.reason }, 'withdrawal source does not match its order');
      return this.failSource(row, evidence.reason !== 'reverted');
    }
    const { rows } = await this.pool.query<{ s: string }>('select ops.confirm_withdrawal_source($1, $2) as s', [row.order_id, row.tx_hash.toLowerCase()]);
    const state = rows[0]?.s ?? 'UNKNOWN';
    if (state !== 'COMPLETED' && state !== 'PAYING_OUT' && state !== 'RETURNED' && state !== 'COLLECTED') {
      this.log.error({ orderId: row.order_id, state }, 'withdrawal source confirmation rejected');
      return false;
    }
    await this.publish(row.uid, row.order_id, state);
    return true;
  }

  private async touch(row: SourceRow): Promise<false> {
    await this.pool.query('select ops.touch_withdrawal_order($1, $2)', [row.order_id, row.tx_hash?.toLowerCase() ?? null]);
    return false;
  }

  private async failSource(row: SourceRow, review: boolean): Promise<boolean> {
    const { rows } = await this.pool.query<{ s: string }>('select ops.fail_withdrawal_source($1, $2, $3) as s', [
      row.order_id, review ? 'outcome_unknown' : 'source_failed', review,
    ]);
    if (rows[0]?.s !== 'OK') return false;
    await this.publish(row.uid, row.order_id, review ? 'REVIEW' : 'FAILED');
    return true;
  }

  private async attachQuotes(): Promise<number> {
    const { router, originAsset } = this.opts;
    if (!router || !originAsset || (await this.opts.paused())) return 0;
    const { rows } = await this.pool.query<QuoteRow>('select * from ops.withdrawal_order_quotes_due(10)');
    if (rows.length === 0) return 0;
    const funder = (await this.pool.query<{ account: string; route_asset: string | null }>(
      'select account, route_asset from ops.stellar_funder_status where id = 1')).rows[0];
    if (!funder?.route_asset) return 0;
    let quoted = 0;
    for (const row of rows) {
      try {
        if (await this.attachQuote(row, funder.account)) quoted += 1;
      } catch (err) {
        if (err instanceof SettlementError && err.code !== 'QUOTE_UNAVAILABLE') {
          await this.failPayout(row, err.code === 'INVALID_ADDRESS' ? 'invalid_destination' : 'route_unavailable');
          continue;
        }
        this.log.warn({ orderId: row.order_id, err: (err as Error).message.slice(0, 120) }, 'withdrawal quote deferred');
      }
    }
    return quoted;
  }

  private async attachQuote(row: QuoteRow, funder: string): Promise<boolean> {
    const assetId = row.target.assetId;
    if (!assetId) return this.failPayout(row, 'route_unavailable');
    const minimum = BigInt(row.min_out);
    const base = {
      originAssetId: this.opts.originAsset!, destinationAssetId: assetId, amount: (BigInt(row.amount) * 10n).toString(),
      refundAddress: funder, recipientAddress: row.recipient, depositMode: 'MEMO' as const,
      deadlineIso: new Date((this.opts.now ?? Date.now)() + 3_600_000).toISOString(),
    };
    const indication = await this.opts.router!.quoteRoute({ ...base, dry: true, slippageBps: 100 });
    const slippageBps = slippageForMinimum(BigInt(indication.amountOut), minimum, 100);
    if (slippageBps === null) return this.failPayout(row, 'price_moved');
    const quote = await this.opts.router!.quoteRoute({ ...base, dry: false, slippageBps });
    const target = { ...row.target, recipient: row.recipient, amountOut: quote.amountOut, minAmountOut: quote.minAmountOut, deadline: quote.deadline };
    const { rows } = await this.pool.query<{ s: string }>('select ops.attach_withdrawal_order_quote($1, $2, $3, $4::jsonb) as s', [
      row.withdrawal_id, quote.depositAddress, quote.depositMemo, JSON.stringify(target),
    ]);
    const status = rows[0]?.s;
    if (status === 'OK') return true;
    if (status === 'CONFLICT') return false;
    return this.failPayout(row, status === 'PRICE_MOVED' ? 'price_moved' : 'route_unavailable');
  }

  private async failPayout(row: QuoteRow, reason: string): Promise<false> {
    await this.pool.query('select ops.fail_stellar_withdrawal($1, $2)', [row.withdrawal_id, reason]);
    await this.publish(row.uid, row.order_id, 'RETURNED');
    return false;
  }

  private async publish(uid: string, id: string, status: string): Promise<void> {
    if (!this.opts.publisher) return;
    await publishUserEvents(this.opts.publisher, [
      { uid, kind: 'withdrawal', id, status },
      ...(status === 'PAYING_OUT' ? [] : [{ uid, kind: 'balance' as const, id, status }]),
    ]);
  }
}
