import { Address, xdr } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';

export const BATCH_TOPIC = xdr.ScVal.scvSymbol('batch_transfer').toXDR('base64');

export function batchRecipients(value: string): string[] {
  try {
    const map = xdr.ScVal.fromXDR(value, 'base64');
    if (map.type !== 'scvMap') return [];
    const to = (map.map ?? []).find((e) => e.key.type === 'scvSymbol' && e.key.sym.toString() === 'to')?.val;
    if (!to || to.type !== 'scvVec') return [];
    return [...new Set((to.vec ?? []).filter((v) => v.type === 'scvAddress').map((v) => Address.fromScVal(v).toString()))];
  } catch {
    return [];
  }
}

export class BatchParties {
  constructor(private readonly db: Pool) {}

  async catchUp(limit = 50): Promise<number> {
    const { rows } = await this.db.query(
      `SELECT e.id, e.value FROM chain_events e
        WHERE e.topics->>0 = $1 AND NOT EXISTS (SELECT 1 FROM chain_event_parties_done d WHERE d.event_id = e.id)
        ORDER BY e.ledger, e.id LIMIT $2`,
      [BATCH_TOPIC, limit],
    );
    for (const row of rows) {
      const client = await this.db.connect();
      try {
        await client.query('BEGIN');
        for (const account of batchRecipients(row.value)) {
          await client.query('INSERT INTO chain_event_parties (account, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [account, row.id]);
        }
        await client.query('INSERT INTO chain_event_parties_done (event_id) VALUES ($1) ON CONFLICT DO NOTHING', [row.id]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
    return rows.length;
  }
}
