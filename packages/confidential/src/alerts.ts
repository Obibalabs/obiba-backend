export type Severity = 'page' | 'warn' | 'log';

export interface Alert {
  rule: string;
  severity: Severity;
  summary: string;
  metrics: Record<string, number | string | boolean>;
  at: number;
}

export interface AlertSink {
  fire(alert: Alert): Promise<void>;
}

export class MemorySink implements AlertSink {
  readonly fired: Alert[] = [];

  async fire(alert: Alert): Promise<void> {
    this.fired.push(alert);
  }

  rules(): string[] {
    return this.fired.map((a) => a.rule);
  }
}

export class WebhookSink implements AlertSink {
  constructor(private readonly url: string, private readonly token: string) {}

  async fire(alert: Alert): Promise<void> {
    if (alert.severity === 'log') return;
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify(alert),
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`alert webhook returned ${res.status}`);
  }
}

export class EmailSink implements AlertSink {
  constructor(
    private readonly key: string,
    private readonly from: string,
    private readonly to: string[],
  ) {
    if (to.length === 0) throw new Error('alert emails need an address');
  }

  async fire(alert: Alert): Promise<void> {
    if (alert.severity === 'log') return;
    const text = [alert.summary, ...Object.entries(alert.metrics).map(([k, v]) => `${k}: ${String(v)}`)].join('\n');
    for (const to of this.to) {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.key}` },
        body: JSON.stringify({ from: this.from, to: [to], subject: `Obiba payroll alert: ${alert.rule}`, text }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`alert email returned ${res.status}`);
    }
  }
}

export class NtfySink implements AlertSink {
  private readonly url: string;

  constructor(base: string, topic: string, private readonly token?: string) {
    if (!/^[A-Za-z0-9_-]{32,64}$/.test(topic)) throw new Error('ntfy topic must be 32 to 64 letters, digits, dashes or underscores');
    const url = new URL(base);
    if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('ntfy base must use HTTPS');
    this.url = `${url.origin}/${topic}`;
  }

  async fire(alert: Alert): Promise<void> {
    if (alert.severity === 'log') return;
    const lines = Object.entries(alert.metrics).map(([k, v]) => `${k}: ${String(v)}`);
    const headers: Record<string, string> = {
      'content-type': 'text/plain; charset=utf-8',
      title: `${alert.severity === 'page' ? 'PAGE' : 'WARN'} ${alert.rule}`,
      priority: alert.severity === 'page' ? '5' : '3',
      tags: alert.severity === 'page' ? 'rotating_light' : 'warning',
    };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const res = await fetch(this.url, {
      method: 'POST',
      headers,
      body: [alert.summary, ...lines, `at: ${new Date(alert.at * 1000).toISOString()}`].join('\n'),
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`ntfy returned ${res.status}`);
  }
}

export class FanoutSink implements AlertSink {
  constructor(private readonly sinks: AlertSink[]) {}

  async fire(alert: Alert): Promise<void> {
    const results = await Promise.allSettled(this.sinks.map((s) => s.fire(alert)));
    if (results.every((r) => r.status === 'rejected')) throw new Error('every alert sink failed');
  }
}
