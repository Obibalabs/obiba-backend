import { randomBytes } from 'node:crypto';
import { Address, xdr } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import type { RelaySubmitter } from '../business/payroll';
import type { PersonalChain } from '../personal/chain';
import type { TestnetKeyStore } from './testnet-keystore';

export class TreasuryUnavailable extends Error {}

export interface TreasurySetupOptions {
  groupId: number;
  allowanceLedgers: number;
  maxAttempts: number;
  now: () => number;
}

const DEPOSIT_TOPIC = xdr.ScVal.scvSymbol('deposit').toXDR('base64');

export function depositUnits(value: string): bigint | null {
  try {
    const map = xdr.ScVal.fromXDR(value, 'base64');
    if (map.type !== 'scvMap') return null;
    const amount = (map.map ?? []).find((e) => e.key.type === 'scvSymbol' && e.key.sym.toString() === 'amount')?.val;
    if (!amount || amount.type !== 'scvI128') return null;
    const units = (BigInt(amount.i128.hi) << 64n) + BigInt.asUintN(64, BigInt(amount.i128.lo));
    return units > 0n ? units : null;
  } catch {
    return null;
  }
}

export class TreasurySetup {
  constructor(
    private readonly db: Pool,
    private readonly store: TestnetKeyStore,
    private readonly chain: PersonalChain,
    private readonly relayer: RelaySubmitter,
    private readonly opts: TreasurySetupOptions,
  ) {}

  async provision(limit = 5): Promise<number> {
    const { rows } = await this.db.query('SELECT id FROM businesses WHERE treasury_account IS NULL ORDER BY created_at LIMIT $1', [limit]);
    let ready = 0;
    for (const row of rows) {
      try {
        if (await this.ensure(row.id)) ready++;
      } catch (error) {
        if (!(error instanceof TreasuryUnavailable)) throw error;
      }
    }
    return ready;
  }

  async ensure(businessId: string): Promise<string | null> {
    const handle = await this.store.generate('business_prover', businessId);
    const subject = `business:${businessId}`;
    await this.db.query(
      `UPDATE auditor_key_pool SET uid = $1, assigned_at = to_timestamp($2)
        WHERE auditor_id = (SELECT auditor_id FROM auditor_key_pool WHERE uid IS NULL ORDER BY auditor_id FOR UPDATE SKIP LOCKED LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM auditor_key_pool WHERE uid = $1)`,
      [subject, this.opts.now()],
    );
    const pool = await this.db.query('SELECT auditor_id, point FROM auditor_key_pool WHERE uid = $1', [subject]);
    if (!pool.rows[0]) throw new TreasuryUnavailable('The auditor key pool is empty');
    const auditorId = Number(pool.rows[0].auditor_id);
    if (!(await this.chain.accountExists(handle.account))) await this.chain.createAccount(handle.account);
    const bound = await this.chain.auditorAccount(auditorId);
    if (bound === null) await this.chain.bindAuditorKey(auditorId, pool.rows[0].point, handle.account);
    else if (bound !== handle.account) throw new TreasuryUnavailable('The auditor key is bound to another account');
    if (await this.chain.confidentialAccount(handle.account)) {
      await this.db.query('UPDATE businesses SET treasury_account = $2 WHERE id = $1 AND treasury_account IS NULL', [businessId, handle.account]);
      return handle.account;
    }
    if (!(await this.chain.membershipPending(handle.account))) {
      await this.chain.allowRegistration(handle.account, auditorId, this.opts.groupId, (await this.chain.latestLedger()) + this.opts.allowanceLedgers, randomBytes(32));
    }
    for (let attempt = 0; attempt < this.opts.maxAttempts; attempt++) {
      const operationId = `treasury-register-${businessId}-${attempt}`;
      const job = await this.relayer.job(operationId);
      if (job && job.state !== 'failed') return null;
      if (job) continue;
      const request = await this.store.authorize(handle.keyRef, { kind: 'register', auditorId, latestLedger: await this.chain.latestLedger() });
      await this.relayer.submit(operationId, request, { kind: 'business', id: businessId, account: handle.account });
      return null;
    }
    throw new TreasuryUnavailable('Treasury registration keeps failing');
  }

  async recordDeposits(limit = 50): Promise<number> {
    const keys = await this.db.query('SELECT key_ref, account FROM testnet_custody_keys WHERE revoked_at IS NULL');
    let recorded = 0;
    for (const key of keys.rows) {
      const { rows } = await this.db.query(
        `SELECT e.id, e.value FROM chain_events e
          WHERE e.topics->>0 = $1 AND e.topics->>2 = $2 AND NOT EXISTS (SELECT 1 FROM custody_deposits d WHERE d.event_id = e.id)
          ORDER BY e.ledger, e.id LIMIT $3`,
        [DEPOSIT_TOPIC, accountTopic(key.account), limit],
      );
      const deposits = rows.map((r) => ({ id: r.id as string, units: depositUnits(r.value) })).filter((d): d is { id: string; units: bigint } => d.units !== null);
      if (deposits.length === 0) continue;
      await this.store.recordDeposits(key.key_ref, deposits);
      recorded += deposits.length;
    }
    return recorded;
  }
}

export function accountTopic(account: string): string {
  return new Address(account).toScVal().toXDR('base64');
}
