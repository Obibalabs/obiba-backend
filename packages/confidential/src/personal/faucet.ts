import type { Keypair } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';

export const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
export const TEST_MONEY_UNITS = 250_000_000n;

export const FAUCET_SCHEMA = `
CREATE TABLE IF NOT EXISTS test_money_requests (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  account TEXT NOT NULL CHECK (account ~ '^G[A-Z2-7]{55}$'),
  units NUMERIC(39, 0) NOT NULL CHECK (units > 0),
  day DATE NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'sent', 'failed')),
  tx_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  sent_at TIMESTAMPTZ,
  envelope TEXT,
  UNIQUE (uid, day)
);
ALTER TABLE test_money_requests ADD COLUMN IF NOT EXISTS envelope TEXT;
`;

export interface FaucetChain {
  prepareDeposit(source: Keypair, account: string, units: bigint): Promise<{ envelope: string; hash: string }>;
  settleDeposit(envelope: string): Promise<'sent' | 'failed' | 'sending'>;
}

export class FaucetRefused extends Error {}

export class TestFaucet {
  constructor(
    private readonly db: Pool,
    private readonly chain: FaucetChain,
    private readonly key: Keypair,
    passphrase: string,
    private readonly now: () => number,
  ) {
    if (passphrase !== TESTNET_PASSPHRASE) throw new FaucetRefused('Test money is only available on Stellar testnet');
  }

  async drain(limit = 5): Promise<number> {
    const client = await this.db.connect();
    let locked = false;
    try {
      locked = (await client.query("SELECT pg_try_advisory_lock(482901735) AS locked")).rows[0].locked;
      if (!locked) return 0;
      const { rows } = await client.query(
        `SELECT id, account, units, state, envelope FROM test_money_requests
         WHERE state IN ('queued', 'sending') ORDER BY created_at LIMIT $1`,
        [limit],
      );
      for (const row of rows) {
        if (row.state === 'sending' && !row.envelope) continue;
        if (!row.envelope) {
          let prepared;
          try {
            prepared = await this.chain.prepareDeposit(this.key, row.account, BigInt(row.units));
          } catch {
            await client.query("UPDATE test_money_requests SET state = 'failed' WHERE id = $1", [row.id]);
            continue;
          }
          await client.query("UPDATE test_money_requests SET state = 'sending', envelope = $2, tx_hash = $3 WHERE id = $1", [row.id, prepared.envelope, prepared.hash]);
          row.envelope = prepared.envelope;
        }
        let state;
        try {
          state = await this.chain.settleDeposit(row.envelope);
        } catch {
          break;
        }
        if (state === 'sending') break;
        await client.query("UPDATE test_money_requests SET state = $2, sent_at = CASE WHEN $2 = 'sent' THEN to_timestamp($3) ELSE NULL END WHERE id = $1 AND state = 'sending' AND envelope = $4", [row.id, state, this.now(), row.envelope]);
      }
      return rows.length;
    } finally {
      try {
        if (locked) await client.query('SELECT pg_advisory_unlock(482901735)');
      } catch (error) {
        client.release(true);
        throw error;
      }
      client.release();
    }
  }
}
