import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeToScVal } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import type { Alert, AlertSink, Severity } from './alerts';
import { decode, SECURITY } from './events';
import type { RpcPool } from './rpc';

const FLOW_TOPICS = ['deposit', 'withdraw', 'clawback'].map((name) => nativeToScVal(name, { type: 'symbol' }).toXDR('base64'));
const RECEIPT_TOPIC = nativeToScVal('deposit_rejected', { type: 'symbol' }).toXDR('base64');
const CAP_CODES = [3427, 3428, 3429];
const HEADROOM = [
  { percent: 80, severity: 'warn' as Severity },
  { percent: 95, severity: 'page' as Severity },
];
const HALT_SUMMARY: Record<string, string> = {
  halted: 'The token was halted; withdrawals and payments are stopped',
  halt_expired: 'A halt expired',
  halt_lifted: 'A halt was lifted',
  halt_extended: 'A halt was extended by the timelock',
};

export interface CapRejection {
  code: number;
  count: number;
  window: number;
  source: string;
}

export interface MonitorConfig {
  token: string;
  underlyingAsset: string;
  auditor: string;
  timelocks: string[];
  tokenStream: string;
  relayerAccounts: string[];
  relayerFeeFloor: bigint;
  largeWithdrawal: bigint;
  maxIndexerLag: number;
  stallSeconds: number;
  relayerQueueMaxAgeSeconds: number;
  proofRejectionsPerHour: number;
  keeperBackupDir?: string;
  keeperMaxAgeSeconds: number;
  capRejectionWindowSeconds?: number;
  capRejectionPageCount?: number;
  reserveSurplusTolerance?: bigint;
  drainLedgers?: number;
  drainPercent?: number;
  now: () => number;
}

export interface Metrics {
  latestLedger: number | null;
  indexerCursor: number;
  indexerLag: number | null;
  holdings: string | null;
  expectedHoldings: string;
  solvencyDiff: string | null;
  relayerQueueDepth: number;
  relayerOldestQueuedSeconds: number;
  relayerFeeBalances: (string | null)[];
  proofRejectionsLastHour: number;
  pendingOperations: number;
  keeperBackupAgeSeconds: number | null;
  poolCap: string | null | undefined;
  capRejections: CapRejection[];
}

interface EventState {
  ledger: number;
  id: string;
  pending: string[];
}

export class Monitor {
  constructor(private readonly db: Pool, private readonly rpc: RpcPool, private readonly sink: AlertSink, private readonly cfg: MonitorConfig) {}

  private async getState(key: string): Promise<string | undefined> {
    const { rows } = await this.db.query('SELECT value FROM monitor_state WHERE key = $1', [JSON.stringify([this.cfg.tokenStream, key])]);
    return rows[0]?.value;
  }

  private async setState(key: string, value: string): Promise<void> {
    await this.db.query(
      `INSERT INTO monitor_state (key, value, updated_at) VALUES ($1, $2, to_timestamp($3))
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [JSON.stringify([this.cfg.tokenStream, key]), value, this.cfg.now()],
    );
  }

  private async clearState(key: string): Promise<void> {
    await this.db.query('DELETE FROM monitor_state WHERE key = $1', [JSON.stringify([this.cfg.tokenStream, key])]);
  }

  private alert(rule: string, severity: Severity, summary: string, metrics: Alert['metrics']): Alert {
    return { rule, severity, summary, metrics, at: this.cfg.now() };
  }

  private async condition(active: boolean, alert: Alert, fired: Alert[], name = alert.rule): Promise<void> {
    const key = `active:${name}`;
    const was = (await this.getState(key)) !== undefined;
    if (active && !was) {
      await this.sink.fire(alert);
      fired.push(alert);
      await this.setState(key, String(this.cfg.now()));
    } else if (!active && was) {
      await this.clearState(key);
    }
  }

  private targetKind(target: string): string {
    if (target === this.cfg.token) return 'token';
    if (target === this.cfg.auditor) return 'auditor';
    if (this.cfg.timelocks.includes(target)) return 'timelock';
    return 'other';
  }

  async metrics(): Promise<Metrics> {
    let balance: { amount: bigint; ledger: number } | null = null;
    try {
      balance = await this.rpc.call((r) => r.contractBalance(this.cfg.underlyingAsset, this.cfg.token));
    } catch {
      balance = null;
    }
    let latestLedger: number | null = null;
    try {
      latestLedger = (await this.rpc.call((r) => r.latestLedger())).sequence;
    } catch {
      latestLedger = null;
    }
    let expected = 0n;
    const { rows: flows } = await this.db.query(
      `SELECT c.ledger, e.topics, e.value FROM index_cursor c LEFT JOIN chain_events e
         ON e.stream = c.stream AND e.ledger <= c.ledger AND e.contract = $2 AND e.topics ->> 0 = ANY($3::text[])
       WHERE c.stream = $1`,
      [this.cfg.tokenStream, this.cfg.token, FLOW_TOPICS],
    );
    const indexerCursor = Number(flows[0]?.ledger ?? 0);
    for (const row of flows) {
      if (row.topics === null) continue;
      const d = decode({ id: '', ledger: 0, contract: this.cfg.token, topics: row.topics, value: row.value, txHash: '', closedAt: 0 });
      if (d.kind === 'deposit') expected += d.amount;
      else if (d.kind === 'withdraw') expected -= d.amount;
      else if (d.kind === 'clawback' && d.paidOut) expected -= d.amount;
    }
    const queue = await this.db.query(
      `SELECT count(*)::int AS n, coalesce(extract(epoch FROM to_timestamp($1) - min(created_at)), 0)::bigint AS age
       FROM relay_jobs WHERE state IN ('queued', 'submitted')`,
      [this.cfg.now()],
    );
    const rejected = await this.db.query(
      `SELECT count(*)::int AS n FROM relay_jobs WHERE state = 'failed'
       AND (last_error LIKE '%#3506%' OR last_error LIKE '%InvalidProof%') AND updated_at > to_timestamp($1)`,
      [this.cfg.now() - 3_600],
    );
    const fees: (string | null)[] = [];
    for (const account of this.cfg.relayerAccounts) {
      try {
        fees.push((await this.rpc.call((r) => r.balance(account))).toString());
      } catch {
        fees.push(null);
      }
    }
    const { pending } = await this.eventState();

    let poolCap: string | null | undefined;
    try {
      const read = await this.rpc.call((r) => r.poolCap(this.cfg.token));
      poolCap = read.cap === null ? null : read.cap.toString();
    } catch {
      poolCap = undefined;
    }

    let keeperAge: number | null = null;
    if (this.cfg.keeperBackupDir) {
      try {
        let newest = 0;
        for (const f of readdirSync(this.cfg.keeperBackupDir)) {
          if (!f.endsWith('.json')) continue;
          const data = JSON.parse(readFileSync(join(this.cfg.keeperBackupDir, f), 'utf8')) as { exported_at: string };
          const exportedAt = Date.parse(data.exported_at) / 1000;
          if (Number.isFinite(exportedAt) && exportedAt <= this.cfg.now()) newest = Math.max(newest, exportedAt);
        }
        keeperAge = newest ? this.cfg.now() - newest : null;
      } catch {
        keeperAge = null;
      }
    }

    return {
      latestLedger,
      indexerCursor,
      indexerLag: latestLedger === null || indexerCursor === 0 ? null : latestLedger - indexerCursor,
      holdings: balance?.amount.toString() ?? null,
      expectedHoldings: expected.toString(),
      solvencyDiff: indexerCursor > 0 && balance?.ledger === indexerCursor ? (balance.amount - expected).toString() : null,
      relayerQueueDepth: queue.rows[0].n,
      relayerOldestQueuedSeconds: Number(queue.rows[0].age),
      relayerFeeBalances: fees,
      proofRejectionsLastHour: rejected.rows[0].n,
      pendingOperations: pending.length,
      keeperBackupAgeSeconds: keeperAge,
      poolCap,
      capRejections: (await this.capRejections()).summary,
    };
  }

  async capRejections(): Promise<{ summary: CapRejection[]; keys: Map<string, number> }> {
    const window = this.cfg.capRejectionWindowSeconds ?? 600;
    const since = this.cfg.now() - window;
    const seen = new Map<string, { code: number; sources: Set<string> }>();
    const add = (key: string, code: number, source: string) => {
      const entry = seen.get(key) ?? { code, sources: new Set<string>() };
      entry.sources.add(source);
      seen.set(key, entry);
    };
    const chain = await this.db.query(
      `SELECT tx_hash, code FROM failed_invocations
       WHERE stream = $1 AND fn IN ('deposit', 'deposit_with_receipt') AND code = ANY($2::int[]) AND closed_at > $3`,
      [this.cfg.tokenStream, CAP_CODES, since],
    );
    for (const row of chain.rows) add(`tx:${row.tx_hash}`, Number(row.code), 'chain');
    const receipts = await this.db.query(
      `SELECT id, tx_hash, ledger, contract, topics, value FROM chain_events
       WHERE stream = $1 AND contract = $2 AND topics ->> 0 = $3 AND closed_at > $4`,
      [this.cfg.tokenStream, this.cfg.token, RECEIPT_TOPIC, since],
    );
    for (const row of receipts.rows) {
      const d = decode({ id: row.id, ledger: Number(row.ledger), contract: row.contract, topics: row.topics, value: row.value, txHash: row.tx_hash, closedAt: 0 });
      if (d.kind === 'deposit_rejected' && d.code !== null) add(`tx:${row.tx_hash}`, d.code, 'chain');
    }
    const relayed = await this.db.query(
      `SELECT operation_id, tx_hash, error_code FROM relay_jobs
       WHERE state = 'failed' AND error_code = ANY($1::int[]) AND updated_at > to_timestamp($2)`,
      [CAP_CODES, since],
    );
    for (const row of relayed.rows) add(row.tx_hash ? `tx:${row.tx_hash}` : `op:${row.operation_id}`, Number(row.error_code), 'relayer');
    const byCode = new Map<number, { count: number; sources: Set<string> }>();
    const keys = new Map<string, number>();
    for (const [key, entry] of seen) {
      keys.set(key, entry.code);
      const agg = byCode.get(entry.code) ?? { count: 0, sources: new Set<string>() };
      agg.count += 1;
      for (const s of entry.sources) agg.sources.add(s);
      byCode.set(entry.code, agg);
    }
    const summary = [...byCode.entries()]
      .sort(([a], [b]) => a - b)
      .map(([code, agg]) => ({ code, count: agg.count, window, source: [...agg.sources].sort().join('+') }));
    return { summary, keys };
  }

  private async capRules(m: Metrics, fired: Alert[]): Promise<void> {
    const pageCount = this.cfg.capRejectionPageCount ?? 5;
    const { summary, keys } = await this.capRejections();
    const logged = new Set<string>(JSON.parse((await this.getState('cap:logged')) ?? '[]') as string[]);
    for (const [key, code] of keys) {
      if (logged.has(key)) continue;
      const row = summary.find((s) => s.code === code)!;
      const alert = this.alert('cap_rejected', 'log', 'A deposit was refused by a cap check', { code, count: 1, window: row.window, source: row.source });
      await this.sink.fire(alert);
      fired.push(alert);
    }
    await this.setState('cap:logged', JSON.stringify([...keys.keys()]));
    for (const code of CAP_CODES) {
      const row = summary.find((s) => s.code === code);
      const count = row?.count ?? 0;
      const active = code === 3427 ? count >= 1 : count >= pageCount;
      const summaryText = code === 3427 ? 'Deposits are refused because the pool cap is unset' : 'Deposits are being refused by a cap check';
      await this.condition(
        active,
        this.alert('cap_rejected', 'page', summaryText, { code, count, window: row?.window ?? this.cfg.capRejectionWindowSeconds ?? 600, source: row?.source ?? 'none' }),
        fired,
        `cap_rejected:${code}`,
      );
    }
    if (m.poolCap === null) {
      await this.condition(true, this.alert('cap_unset', 'page', 'The pool cap is unset; every deposit will be refused', {}), fired);
    } else if (m.poolCap !== undefined) {
      await this.condition(false, this.alert('cap_unset', 'page', '', {}), fired);
    }
    if (m.poolCap !== null && m.poolCap !== undefined && m.holdings !== null) {
      const cap = BigInt(m.poolCap);
      const reserve = BigInt(m.holdings);
      for (const level of HEADROOM) {
        const low = cap === 0n ? reserve >= 0n : reserve * 100n >= cap * BigInt(level.percent);
        await this.condition(
          low,
          this.alert('cap_headroom_low', level.severity, 'The pool reserve is close to the cap', { threshold_percent: level.percent }),
          fired,
          `cap_headroom_low:${level.percent}`,
        );
      }
    }
  }

  private async drainRule(m: Metrics, fired: Alert[]): Promise<void> {
    if (m.holdings === null || m.latestLedger === null) return;
    const span = this.cfg.drainLedgers!;
    const limit = this.cfg.drainPercent ?? 20;
    const samples = JSON.parse((await this.getState('reserve:samples')) ?? '[]') as [number, string][];
    const fresh = samples.filter(([ledger]) => ledger >= m.latestLedger! - span && ledger < m.latestLedger!);
    fresh.push([m.latestLedger, m.holdings]);
    await this.setState('reserve:samples', JSON.stringify(fresh));
    const peak = fresh.reduce((max, [, r]) => (BigInt(r) > max ? BigInt(r) : max), 0n);
    const now = BigInt(m.holdings);
    const dropPercent = peak > 0n ? Number(((peak - now) * 100n) / peak) : 0;
    await this.condition(
      dropPercent >= limit,
      this.alert('drain_suspected', 'page', 'The pool reserve is falling faster than the drain threshold', { drop_percent: dropPercent, ledgers: span }),
      fired,
    );
  }

  private async eventState(): Promise<EventState> {
    const stored = await this.getState('events:checkpoint');
    return stored ? JSON.parse(stored) as EventState : { ledger: 0, id: '', pending: [] };
  }

  private async eventRules(fired: Alert[]): Promise<void> {
    const checkpoint = await this.eventState();
    const { rows } = await this.db.query(
      `SELECT id, ledger, contract, topics, value FROM chain_events
       WHERE stream = $1 AND (ledger, id) > ($2, $3) ORDER BY ledger, id LIMIT 1000`,
      [this.cfg.tokenStream, checkpoint.ledger, checkpoint.id],
    );
    const pending = new Set(checkpoint.pending);
    let large = 0;
    for (const row of rows) {
      const ledger = Number(row.ledger);
      const d = decode({ id: row.id, ledger: Number(row.ledger), contract: row.contract, topics: row.topics, value: row.value, txHash: '', closedAt: 0 });
      let alert: Alert | undefined;
      switch (d.kind) {
        case 'operation_scheduled':
          if (!this.cfg.timelocks.includes(row.contract)) break;
          pending.add(`${row.contract}:${d.id}`);
          alert = this.alert('operation_queued', 'page', 'A governance operation was queued in a timelock', { target: this.targetKind(d.target), upgrade: d.fn === 'upgrade', delay_ledgers: d.delay, ledger });
          break;
        case 'operation_executed':
          if (!this.cfg.timelocks.includes(row.contract)) break;
          pending.delete(`${row.contract}:${d.id}`);
          alert = this.alert('operation_executed', 'warn', 'A queued governance operation ran', { target: this.targetKind(d.target), upgrade: d.fn === 'upgrade', ledger });
          break;
        case 'operation_cancelled':
          if (!this.cfg.timelocks.includes(row.contract)) break;
          pending.delete(`${row.contract}:${d.id}`);
          alert = this.alert('operation_cancelled', 'warn', 'A queued governance operation was cancelled', { ledger });
          break;
        case 'governance':
          if (row.contract === this.cfg.token || this.cfg.timelocks.includes(row.contract)) {
            alert = this.alert('governance_changed', 'page', 'Timelock roles, delay or registrar changed', { event: d.name, ledger });
          }
          break;
        case 'auditor_key':
          if (row.contract === this.cfg.auditor) {
            alert = this.alert('auditor_key_changed', 'page', 'An auditor key was registered or rotated', { event: d.name, ledger });
          }
          break;
        case 'security': {
          const rule = SECURITY[d.name]!;
          const expected = rule.source === 'token' ? this.cfg.token : this.cfg.auditor;
          if (row.contract === expected) alert = this.alert(d.name, rule.severity, rule.summary, { event: d.name, ledger });
          break;
        }
        case 'halt':
          if (row.contract === this.cfg.token) {
            const metrics: Alert['metrics'] = { ledger, by: d.index === null ? 'timelock' : `guardian_${d.index}` };
            if (d.expiry !== null) metrics.expiry_ledger = d.expiry;
            alert = this.alert(d.name, 'page', HALT_SUMMARY[d.name] ?? 'Halt state changed', metrics);
          }
          break;
        case 'compliance':
          if (row.contract === this.cfg.token) {
            alert = this.alert('compliance_action', 'page', 'A freeze, pause, cap, guardian or compliance setting changed', { event: d.name, ledger });
          }
          break;
        case 'withdraw':
          if (row.contract === this.cfg.token && d.amount >= this.cfg.largeWithdrawal) large += 1;
          break;
        default:
          break;
      }
      if (alert) {
        await this.sink.fire(alert);
        fired.push(alert);
      }
    }
    if (large > 0) {
      const alert = this.alert('large_withdrawals', 'warn', 'Withdrawals at or above the review threshold', { count: large });
      await this.sink.fire(alert);
      fired.push(alert);
    }
    const newest = rows.at(-1);
    if (newest) await this.setState('events:checkpoint', JSON.stringify({ ledger: Number(newest.ledger), id: newest.id, pending: [...pending] }));
  }

  async evaluate(): Promise<{ metrics: Metrics; fired: Alert[] }> {
    const fired: Alert[] = [];
    await this.eventRules(fired);
    const m = await this.metrics();

    await this.condition(m.latestLedger === null, this.alert('rpc_outage', 'page', 'No RPC provider is answering', {}), fired);
    const downSince = await this.getState('heartbeat:rpc_down_since');
    if (m.latestLedger === null && downSince === undefined) await this.setState('heartbeat:rpc_down_since', String(this.cfg.now()));
    if (m.latestLedger !== null && downSince !== undefined) await this.clearState('heartbeat:rpc_down_since');
    await this.setState('heartbeat', String(this.cfg.now()));

    const lastCursor = await this.getState('stall:cursor');
    const since = Number((await this.getState('stall:since')) ?? this.cfg.now());
    if (lastCursor !== String(m.indexerCursor)) {
      await this.setState('stall:cursor', String(m.indexerCursor));
      await this.setState('stall:since', String(this.cfg.now()));
    }
    const waitingForCursor = m.indexerCursor === 0 && m.latestLedger !== null;
    const elapsed = this.cfg.now() - since;
    const stalled = lastCursor === String(m.indexerCursor) && elapsed >= this.cfg.stallSeconds
      && (waitingForCursor || (m.indexerLag !== null && m.indexerLag > 0));
    const stallAlert = waitingForCursor
      ? this.alert('indexer_stalled', 'page', 'The indexer has not written its first cursor', { stalled_seconds: elapsed })
      : this.alert('indexer_stalled', 'page', 'The indexer cursor has not moved while the chain advanced', { lag_ledgers: m.indexerLag ?? -1, stalled_seconds: elapsed });
    await this.condition(stalled, stallAlert, fired);
    await this.condition(m.indexerLag !== null && m.indexerLag > this.cfg.maxIndexerLag, this.alert('indexer_lag', 'warn', 'The indexer is behind the chain', { lag_ledgers: m.indexerLag ?? -1 }), fired);

    const caughtUp = m.indexerLag !== null && m.indexerLag >= 0 && m.indexerLag <= 1;
    const mismatch = caughtUp && m.solvencyDiff !== null && m.solvencyDiff !== '0';
    if (caughtUp && m.solvencyDiff !== null) {
      await this.condition(mismatch, this.alert('solvency_mismatch', 'page', 'Pool holdings differ from deposits minus withdrawals minus paid-out clawbacks', { ledger: m.indexerCursor }), fired);
    }
    if (caughtUp && m.solvencyDiff !== null && this.cfg.reserveSurplusTolerance !== undefined) {
      const surplus = BigInt(m.solvencyDiff) > this.cfg.reserveSurplusTolerance;
      await this.condition(surplus, this.alert('reserve_surplus', 'page', 'Pool holdings exceed indexed deposits minus withdrawals; a donation may be filling the cap', { ledger: m.indexerCursor, check: 'solvency' }), fired);
    }
    await this.capRules(m, fired);
    if (this.cfg.drainLedgers !== undefined) await this.drainRule(m, fired);

    for (const [index, balance] of m.relayerFeeBalances.entries()) {
      if (balance === null) continue;
      const low = BigInt(balance) < this.cfg.relayerFeeFloor;
      await this.condition(low, this.alert(`relayer_fee_low:${index + 1}`, 'page', 'A relayer fee balance is below the floor', { balance_stroops: balance, floor_stroops: this.cfg.relayerFeeFloor.toString() }), fired);
    }
    await this.condition(m.relayerOldestQueuedSeconds > this.cfg.relayerQueueMaxAgeSeconds, this.alert('relayer_stuck', 'page', 'Relay jobs are waiting longer than allowed', { queue_depth: m.relayerQueueDepth, oldest_seconds: m.relayerOldestQueuedSeconds }), fired);
    await this.condition(m.proofRejectionsLastHour >= this.cfg.proofRejectionsPerHour, this.alert('proof_rejections', 'warn', 'Proof rejections in the last hour reached the threshold', { count: m.proofRejectionsLastHour }), fired);
    if (this.cfg.keeperBackupDir) {
      const stale = m.keeperBackupAgeSeconds === null || m.keeperBackupAgeSeconds > this.cfg.keeperMaxAgeSeconds;
      await this.condition(stale, this.alert('keeper_stale', 'warn', 'The auditor key keeper has not backed up recently', { age_seconds: m.keeperBackupAgeSeconds ?? -1 }), fired);
    }
    return { metrics: m, fired };
  }
}
