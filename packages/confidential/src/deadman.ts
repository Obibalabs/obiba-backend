import type { Pool } from 'pg';
import type { Alert, AlertSink } from './alerts';

export interface DeadManOptions {
  tokenStream: string;
  maxHeartbeatAgeSeconds: number;
  maxRpcDownSeconds: number;
  now: () => number;
}

export class DeadMan {
  private active = new Set<string>();
  private startedAt: number | undefined;

  constructor(private readonly db: Pool, private readonly sink: AlertSink, private readonly opts: DeadManOptions) {}

  private async raise(rule: string, on: boolean, summary: string, metrics: Alert['metrics'], fired: Alert[]): Promise<void> {
    if (on && !this.active.has(rule)) {
      const alert: Alert = { rule, severity: 'page', summary, metrics, at: this.opts.now() };
      await this.sink.fire(alert);
      fired.push(alert);
      this.active.add(rule);
    } else if (!on) {
      this.active.delete(rule);
    }
  }

  async check(): Promise<Alert[]> {
    const fired: Alert[] = [];
    this.startedAt ??= this.opts.now();
    let beat: number | undefined;
    let down: number | undefined;
    try {
      const { rows } = await this.db.query(
        'SELECT key, value FROM monitor_state WHERE key = ANY($1::text[])',
        [[JSON.stringify([this.opts.tokenStream, 'heartbeat']), JSON.stringify([this.opts.tokenStream, 'heartbeat:rpc_down_since'])]],
      );
      for (const row of rows) {
        const name = (JSON.parse(row.key) as string[])[1];
        if (name === 'heartbeat') beat = Number(row.value);
        else down = Number(row.value);
      }
      await this.raise('monitor_db_unreachable', false, '', {}, fired);
    } catch {
      await this.raise('monitor_db_unreachable', true, 'The dead-man check cannot read the monitor heartbeat', {}, fired);
      return fired;
    }
    const age = this.opts.now() - (beat ?? this.startedAt);
    await this.raise('monitor_dead', age > this.opts.maxHeartbeatAgeSeconds, 'The monitor has stopped reporting', { age_seconds: age, heartbeat_seen: beat !== undefined }, fired);
    const downFor = down === undefined ? 0 : this.opts.now() - down;
    await this.raise('rpc_source_down', downFor > this.opts.maxRpcDownSeconds, 'The monitor has had no RPC source for too long', { down_seconds: downFor }, fired);
    return fired;
  }
}
