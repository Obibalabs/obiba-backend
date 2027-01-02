import type { Pool } from 'pg';
import type { Logger } from 'pino';

export type SendText = (to: string, message: string, key: string) => Promise<void>;

export function sasuSyncText(baseUrl: string, apiKey: string, sender: string, http: typeof fetch = fetch): SendText {
  return async (to, message, key) => {
    const res = await http(`${baseUrl}/api/v1/send`, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ sender, recipients: [to.replace('+', '')], message }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => null)) as { success?: unknown } | null;
    if (!res.ok || body?.success !== true) throw new Error(`sms refused with status ${res.status}`);
  };
}

export class AlertTexts {
  constructor(
    private readonly pool: Pool,
    private readonly phones: readonly string[],
    private readonly sendText: SendText | null,
    private readonly log: Logger,
  ) {}

  async text(limit = 5): Promise<number> {
    if (!this.sendText || this.phones.length === 0) return 0;
    const { rows } = await this.pool.query<{ dedupe_key: string; incident_id: string; title: string }>('select * from ops.security_texts_due($1)', [limit]);
    let done = 0;
    for (const a of rows) {
      const sent = await Promise.allSettled(this.phones.map((to, i) => this.sendText!(to, `Obiba alert: ${a.title}. Open the console now.`, `obiba-alert-${a.incident_id}-${i}`)));
      const failed = sent.filter((s) => s.status === 'rejected').length;
      if (failed) {
        this.log.error({ failed, of: sent.length }, 'an alert text was not accepted');
        continue;
      }
      await this.pool.query('update ops.security_alerts set texted_at = now() where dedupe_key = $1', [a.dedupe_key]);
      done += 1;
    }
    return done;
  }
}
