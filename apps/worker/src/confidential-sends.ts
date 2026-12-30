import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { publishUserEvents, type EventPublisher } from '@obiba/domain';
import type { OneClickClient } from '@obiba/intents';

const GRACE_MS = 10 * 60_000;
const BATCH = 25;

interface OpenSend {
  id: string;
  uid: string;
  counterparty_uid: string;
  state: string;
  deposit_address: string;
  deposit_memo: string | null;
  quote_deadline: Date;
}

export class ConfidentialSends {
  constructor(
    private readonly pool: Pool,
    private readonly client: Pick<OneClickClient, 'status'>,
    private readonly log: Pick<Logger, 'warn'>,
    private readonly publisher: EventPublisher | null = null,
    private readonly now: () => number = Date.now,
  ) {}

  async run(): Promise<number> {
    await this.pool.query('select ops.expire_confidential_pending($1)', [BATCH]);
    const { rows } = await this.pool.query<OpenSend>('select * from ops.open_confidential_sends($1)', [BATCH]);
    const done = await Promise.all(
      rows.map((send) =>
        this.settle(send).catch((err: Error) => {
          this.log.warn({ id: send.id, err: err.message.slice(0, 120) }, 'confidential send check failed');
          return false;
        }),
      ),
    );
    return done.filter(Boolean).length;
  }

  private outcome(send: OpenSend, status: string): { state: 'SUBMITTED' | 'CONFIRMED' | 'FAILED'; reason: string | null } | null {
    if (status === 'SUCCESS') return { state: 'CONFIRMED', reason: null };
    if (status === 'REFUNDED') return { state: 'FAILED', reason: 'refunded' };
    if (status === 'FAILED') return { state: 'FAILED', reason: 'failed' };
    if (status === 'PENDING_DEPOSIT') return this.now() > send.quote_deadline.getTime() + GRACE_MS ? { state: 'FAILED', reason: 'not_submitted' } : null;
    if ((status === 'PROCESSING' || status === 'KNOWN_DEPOSIT_TX') && send.state !== 'SUBMITTED') return { state: 'SUBMITTED', reason: null };
    return null;
  }

  private async settle(send: OpenSend): Promise<boolean> {
    const next = this.outcome(send, (await this.client.status(send.deposit_address, send.deposit_memo)).status);
    if (!next) return false;
    const { rows } = await this.pool.query<{ ok: boolean }>('select ops.settle_confidential_send($1, $2, $3, $4) as ok', [send.id, send.state, next.state, next.reason]);
    if (!rows[0]?.ok || next.state === 'SUBMITTED') return false;
    if (this.publisher) {
      const people = next.state === 'CONFIRMED' ? [send.uid, send.counterparty_uid] : [send.uid];
      await publishUserEvents(this.publisher, people.map((uid) => ({ uid, kind: 'balance' as const, id: send.id, status: next.state })));
    }
    return true;
  }
}
