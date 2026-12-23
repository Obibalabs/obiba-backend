import type { IndexCursor, IndexStore, IndexedBlock, IndexedEvent } from './types';

export interface IndexQueryResult<T> {
  rows: T[];
  rowCount: number | null;
}

export interface IndexDb {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<IndexQueryResult<T>>;
}

export interface IndexDbClient extends IndexDb {
  release(): void;
}

export interface IndexDbPool extends IndexDb {
  connect(): Promise<IndexDbClient>;
}

const HEX = /^0x[0-9a-f]{1,64}$/;

function normalize(value: string): string {
  const cleaned = value.trim().toLowerCase();
  if (!HEX.test(cleaned)) throw new Error('invalid hex');
  return '0x' + BigInt(cleaned).toString(16);
}

export class PgIndexStore implements IndexStore {
  constructor(private readonly db: IndexDb | IndexDbPool) {}

  async readCursor(providerId: string, stream: string): Promise<IndexCursor | null> {
    const { rows } = await this.db.query<{
      block_number: string;
      block_hash: string;
      head_block_number: string;
      reorgs: string;
      updated_at: Date;
    }>(
      `select block_number::text, block_hash, head_block_number::text, reorgs::text, updated_at
       from indexing.cursors where provider_id = $1 and stream = $2`,
      [providerId, stream],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      providerId,
      stream,
      blockNumber: Number(row.block_number),
      blockHash: row.block_hash,
      headBlockNumber: Number(row.head_block_number),
      reorgs: Number(row.reorgs),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  async commit(input: {
    providerId: string;
    stream: string;
    events: readonly IndexedEvent[];
    cursor: IndexedBlock;
    headBlockNumber: number;
  }): Promise<number> {
    const rows = input.events.map((event) => ({
      ...event,
      blockHash: normalize(event.blockHash),
      txHash: normalize(event.txHash),
      eventId: normalize(event.eventId),
      eventKey: normalize(event.eventKey),
    }));
    for (const row of rows) {
      if (!Number.isSafeInteger(row.blockNumber) || row.blockNumber < 0 || row.blockNumber > input.cursor.blockNumber) {
        throw new Error('event outside the committed range');
      }
    }
    return this.transaction(async (client) => {
      let written = 0;
      for (const row of rows) {
        const { rowCount } = await client.query(
          `insert into indexing.events(provider_id, stream, event_id, block_number, block_hash, tx_hash, event_key, payload)
           values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (provider_id, stream, event_id) do nothing`,
          [input.providerId, input.stream, row.eventId, row.blockNumber, row.blockHash, row.txHash, row.eventKey, row.payload],
        );
        written += rowCount ?? 0;
      }
      await client.query(
        `insert into indexing.cursors(provider_id, stream, block_number, block_hash, head_block_number, updated_at)
         values ($1,$2,$3,$4,$5, now())
         on conflict (provider_id, stream) do update
           set block_number = excluded.block_number, block_hash = excluded.block_hash,
               head_block_number = greatest(indexing.cursors.head_block_number, excluded.head_block_number),
               updated_at = now()
           where excluded.block_number >= indexing.cursors.block_number`,
        [input.providerId, input.stream, input.cursor.blockNumber, normalize(input.cursor.blockHash), input.headBlockNumber],
      );
      return written;
    });
  }

  async rewind(input: { providerId: string; stream: string; toBlock: number; blockHash: string }): Promise<number> {
    return this.transaction(async (client) => {
      const removed = await client.query(
        'delete from indexing.events where provider_id = $1 and stream = $2 and block_number > $3',
        [input.providerId, input.stream, input.toBlock],
      );
      await client.query(
        `insert into indexing.cursors(provider_id, stream, block_number, block_hash, reorgs, updated_at)
         values ($1,$2,$3,$4,1, now())
         on conflict (provider_id, stream) do update
           set block_number = excluded.block_number, block_hash = excluded.block_hash,
               reorgs = indexing.cursors.reorgs + 1, updated_at = now()`,
        [input.providerId, input.stream, Math.max(0, input.toBlock), input.blockHash === '' ? '' : normalize(input.blockHash)],
      );
      return removed.rowCount ?? 0;
    });
  }

  async countEvents(providerId: string, stream: string): Promise<number> {
    const { rows } = await this.db.query<{ count: string }>(
      'select count(*)::text as count from indexing.events where provider_id = $1 and stream = $2',
      [providerId, stream],
    );
    return Number(rows[0]?.count ?? '0');
  }

  async findEvent(providerId: string, stream: string, eventId: string): Promise<IndexedEvent | null> {
    const { rows } = await this.db.query<{
      event_id: string;
      block_number: string;
      block_hash: string;
      tx_hash: string;
      event_key: string;
      payload: string[];
    }>(
      `select event_id, block_number::text, block_hash, tx_hash, event_key, payload
       from indexing.events where provider_id = $1 and stream = $2 and event_id = $3`,
      [providerId, stream, normalize(eventId)],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      eventId: row.event_id,
      blockNumber: Number(row.block_number),
      blockHash: row.block_hash,
      txHash: row.tx_hash,
      eventKey: row.event_key,
      payload: row.payload,
    };
  }

  private async transaction<T>(run: (client: IndexDb) => Promise<T>): Promise<T> {
    const pool = this.db as IndexDbPool;
    if (typeof pool.connect !== 'function') {
      await this.db.query('begin');
      try {
        const result = await run(this.db);
        await this.db.query('commit');
        return result;
      } catch (error) {
        await this.db.query('rollback');
        throw error;
      }
    }
    const client = await pool.connect();
    try {
      await client.query('begin');
      const result = await run(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
