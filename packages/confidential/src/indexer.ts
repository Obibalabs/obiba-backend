import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { AlertSink } from './alerts';
import type { ChainEvent, EventPage, RpcProvider } from './rpc';

export interface IndexerOptions {
  stream: string;
  contracts: string[];
  startLedger: number;
  batchLedgers: number;
  safetyLag: number;
  now: () => number;
}

export type StepOutcome =
  | { kind: 'indexed'; from: number; to: number; events: number; source: string }
  | { kind: 'idle' }
  | { kind: 'blocked'; reason: string };

export function eventDigest(e: ChainEvent): string {
  return createHash('sha256')
    .update(JSON.stringify([e.id, e.ledger, e.contract, e.topics, e.value, e.txHash, e.closedAt]))
    .digest('hex');
}

export class Indexer {
  constructor(
    private readonly db: Pool,
    private readonly primary: RpcProvider,
    private readonly secondary: RpcProvider,
    private readonly alerts: AlertSink,
    private readonly opts: IndexerOptions,
  ) {}

  async cursor(): Promise<number> {
    const { rows } = await this.db.query('SELECT ledger FROM index_cursor WHERE stream = $1', [this.opts.stream]);
    return rows[0] ? Number(rows[0].ledger) : this.opts.startLedger - 1;
  }

  private async fetch(source: RpcProvider, from: number, to: number): Promise<EventPage | undefined> {
    try {
      const page = await source.events(this.opts.contracts, from, to);
      if (page.oldestLedger > from) return undefined;
      return page;
    } catch {
      return undefined;
    }
  }

  async step(): Promise<StepOutcome> {
    const cursor = await this.cursor();
    const from = cursor + 1;
    let latest: number;
    let primaryHealthy = true;
    try {
      latest = (await this.primary.latestLedger()).sequence;
    } catch {
      primaryHealthy = false;
      latest = (await this.secondary.latestLedger()).sequence;
    }
    if (latest < cursor) {
      await this.alerts.fire({ rule: 'indexer_stale_source', severity: 'warn', summary: 'The primary RPC is behind the indexer cursor', metrics: { source_ledger: latest, cursor }, at: this.opts.now() });
      primaryHealthy = false;
      latest = (await this.secondary.latestLedger()).sequence;
    }
    const to = Math.min(latest - this.opts.safetyLag, from + this.opts.batchLedgers - 1);
    if (to < from) return { kind: 'idle' };

    let page = primaryHealthy ? await this.fetch(this.primary, from, to) : undefined;
    let source = this.primary.name;
    if (!page) {
      page = await this.fetch(this.secondary, from, to);
      source = this.secondary.name;
    }
    if (!page) {
      await this.alerts.fire({ rule: 'indexer_gap', severity: 'page', summary: 'Neither source can supply a ledger range; the indexer is stopped at its cursor', metrics: { from, to }, at: this.opts.now() });
      return { kind: 'blocked', reason: `no source covers ledgers ${from}-${to}` };
    }
    const end = Math.min(to, page.latestLedger - this.opts.safetyLag);
    if (end < from) return { kind: 'idle' };

    const byId = new Map<string, ChainEvent>();
    for (const e of page.events) {
      if (e.ledger < from || e.ledger > end) continue;
      if (!this.opts.contracts.includes(e.contract)) continue;
      const prior = byId.get(e.id);
      if (prior && eventDigest(prior) !== eventDigest(e)) {
        await this.alerts.fire({ rule: 'indexer_conflict', severity: 'page', summary: 'A source returned two different events with one id', metrics: { ledger: e.ledger }, at: this.opts.now() });
        return { kind: 'blocked', reason: `conflicting copies of event ${e.id}` };
      }
      byId.set(e.id, e);
    }
    const events = [...byId.values()].sort((a, b) => a.ledger - b.ledger || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT ledger FROM index_cursor WHERE stream = $1 FOR UPDATE', [this.opts.stream]);
      const current = rows[0] ? Number(rows[0].ledger) : this.opts.startLedger - 1;
      if (current !== cursor) {
        await client.query('ROLLBACK');
        return { kind: 'blocked', reason: 'another indexer advanced the cursor' };
      }
      for (const e of events) {
        const existing = await client.query('SELECT ledger, contract, topics, value, tx_hash, closed_at FROM chain_events WHERE id = $1', [e.id]);
        const row = existing.rows[0];
        if (row) {
          const same = eventDigest({ id: e.id, ledger: Number(row.ledger), contract: row.contract, topics: row.topics, value: row.value, txHash: row.tx_hash, closedAt: Number(row.closed_at) }) === eventDigest(e);
          if (!same) {
            await client.query('ROLLBACK');
            await this.alerts.fire({ rule: 'indexer_conflict', severity: 'page', summary: 'A source disagrees with an archived event', metrics: { ledger: e.ledger }, at: this.opts.now() });
            return { kind: 'blocked', reason: `archived event ${e.id} differs from ${source}` };
          }
          continue;
        }
        await client.query(
          `INSERT INTO chain_events (id, stream, ledger, contract, topics, value, tx_hash, closed_at, source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [e.id, this.opts.stream, e.ledger, e.contract, JSON.stringify(e.topics), e.value, e.txHash, e.closedAt, source],
        );
      }
      await client.query(
        `INSERT INTO index_cursor (stream, ledger) VALUES ($1, $2)
         ON CONFLICT (stream) DO UPDATE SET ledger = EXCLUDED.ledger`,
        [this.opts.stream, end],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return { kind: 'indexed', from, to: end, events: events.length, source };
  }

  async catchUp(maxSteps = 1000): Promise<StepOutcome[]> {
    const out: StepOutcome[] = [];
    for (let i = 0; i < maxSteps; i++) {
      const r = await this.step();
      out.push(r);
      if (r.kind !== 'indexed') break;
    }
    return out;
  }
}
