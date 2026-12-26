import type { Logger } from 'pino';
import type { Pool } from 'pg';
import { publishUserEvents, type EventPublisher } from '@obiba/domain';
import type { DepositRouteAdapter, DepositRouteRegistry } from '@obiba/intents';

export interface DepositRouteRunnerOptions {
  paused: () => Promise<boolean>;
  publisher?: EventPublisher;
  pagesPerRun?: number;
  pageSize?: number;
  batch?: number;
}

type DueRow = { id: string; tx_hash: string; destination: string; state: 'DETECTED' | 'CREDIT_FAILED' | 'UNATTRIBUTED'; attempts: number };

const SAFE_ERROR = /^[a-z_]{3,60}$/;

function errorCode(err: unknown): string {
  const msg = err instanceof Error ? err.message : '';
  return SAFE_ERROR.test(msg) ? msg : 'credit_failed';
}

export class DepositRouteRunner {
  constructor(
    private readonly pool: Pool,
    private readonly registry: DepositRouteRegistry,
    private readonly log: Logger,
    private readonly opts: DepositRouteRunnerOptions,
  ) {}

  async run(): Promise<void> {
    if (await this.opts.paused()) return;
    for (const adapter of this.registry.list()) {
      if (!(await this.reachable(adapter))) continue;
      await this.settle(adapter);
      await this.scan(adapter);
    }
  }

  private async touch(scanner: string, cursor: string | null, error: string | null): Promise<void> {
    await this.pool.query('select ops.touch_scan_cursor($1, $2, $3)', [scanner, cursor, error]);
  }

  private async reachable(adapter: DepositRouteAdapter): Promise<boolean> {
    if (await adapter.checkNetwork()) return true;
    const { scanner } = adapter.spec;
    await this.touch(scanner, null, 'wrong_network');
    this.log.error({ scanner }, 'deposit route network mismatch');
    return false;
  }

  async scan(adapter: DepositRouteAdapter): Promise<boolean> {
    const { scanner } = adapter.spec;
    let cursor = (await this.pool.query<{ c: string | null }>('select ops.scan_cursor($1) as c', [scanner])).rows[0]?.c ?? null;
    try {
      for (let page = 0; page < (this.opts.pagesPerRun ?? 5); page += 1) {
        const res = await adapter.scan(cursor, this.opts.pageSize ?? 100);
        for (const item of res.items) {
          const seen = await this.pool.query<{ inbound_id: string; uid: string | null }>(
            'select inbound_id::text, uid from ops.observe_route_inbound($1, $2, $3, $4, $5, $6, $7, $8, $9::numeric)',
            [
              adapter.spec.adapter,
              adapter.spec.chain,
              adapter.spec.network,
              item.txHash,
              item.logIndex,
              adapter.spec.destination,
              item.reference ?? null,
              item.referenceType ?? null,
              item.amount?.toString() ?? null,
            ],
          );
          const inbound = seen.rows[0];
          if (inbound?.uid) await this.publish(inbound.uid, inbound.inbound_id, 'DETECTED');
        }
        const moved = res.cursor !== cursor;
        cursor = res.cursor;
        await this.touch(scanner, cursor, null);
        if (!moved) break;
      }
      return true;
    } catch (err) {
      await this.touch(scanner, null, errorCode(err) === 'credit_failed' ? 'scan_failed' : errorCode(err)).catch(() => undefined);
      this.log.warn({ scanner, err: errorCode(err) }, 'deposit route scan failed');
      return false;
    }
  }

  async settle(adapter: DepositRouteAdapter): Promise<void> {
    const due = await this.pool.query<DueRow>('select * from ops.route_inbound_due($1, $2)', [adapter.spec.adapter, this.opts.batch ?? 25]);
    for (const row of due.rows) {
      const v = await adapter.verify(row.tx_hash);
      if (!v.ok) {
        const state = v.final ? 'REJECTED' : row.state;
        await this.pool.query('select ops.reject_route_inbound($1, $2, $3, $4)', [row.id, state, v.reason, !v.final]);
        if (v.final) await this.announceStatus(row.id);
        continue;
      }
      try {
        const out = await this.pool.query<{ s: string }>('select ops.settle_route_inbound($1, $2::numeric, $3, $4, $5, $6, $7, $8) as s', [
          row.id,
          v.amount.toString(),
          v.assetId,
          v.issuer,
          v.reference,
          v.referenceType,
          v.ledger.toString(),
          v.source,
        ]);
        if (out.rows[0]?.s === 'CREDITED') await this.announce(row.id);
        else await this.announceStatus(row.id);
      } catch (err) {
        const code = errorCode(err);
        await this.pool.query("select ops.reject_route_inbound($1, 'CREDIT_FAILED', $2, true)", [row.id, code]);
        await this.announceStatus(row.id);
        this.log.error({ inbound: row.id, err: code }, 'deposit route credit failed');
      }
    }
  }

  private async publish(uid: string, id: string, status: string): Promise<void> {
    if (!this.opts.publisher) return;
    await publishUserEvents(this.opts.publisher, [{ uid, kind: 'deposit', id, status }]);
  }

  private async announceStatus(id: string): Promise<void> {
    const row = (await this.pool.query<{ uid: string; state: string }>('select uid, state from ops.route_inbound_status($1)', [id])).rows[0];
    if (row) await this.publish(row.uid, id, row.state);
  }

  private async announce(id: string): Promise<void> {
    if (!this.opts.publisher) return;
    const owner = (await this.pool.query<{ uid: string; deposit_id: string }>('select * from ops.route_inbound_owner($1)', [id])).rows[0];
    if (!owner) return;
    const dep = (await this.pool.query<{ business_id: string | null }>('select business_id from ops.deposits where id = $1', [owner.deposit_id]).catch(() => ({ rows: [] }))).rows[0];
    const uids = dep?.business_id
      ? (await this.pool.query<{ uid: string }>('select uid from ops.worker_business_member_uids($1)', [dep.business_id]).catch(() => ({ rows: [{ uid: owner.uid }] }))).rows.map((r) => r.uid)
      : [owner.uid];
    const targets = [...new Set([owner.uid, ...uids])];
    await publishUserEvents(
      this.opts.publisher,
      targets.flatMap((u) => [
        { uid: u, kind: 'deposit' as const, id: owner.deposit_id, status: 'CREDITED' },
        { uid: u, kind: 'balance' as const, id: owner.deposit_id, status: 'CREDITED' },
      ]),
    );
  }
}
