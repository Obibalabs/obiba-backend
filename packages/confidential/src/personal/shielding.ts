import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { Keypair } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import type { RelaySubmitter } from '../business/payroll';
import type { CustodyOperation, KeyHandle } from '../custody/custody';
import { IDENTITY, SHIELD_SUBJECT, fieldOf } from '../custody/testnet-keystore';
import type { InvocationRequest } from '../soroban';
import type { PersonalChain } from './chain';

export const SHIELD_SCHEMA = `
CREATE TABLE IF NOT EXISTS shield_batches (
  id TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{24}$'),
  state TEXT NOT NULL CHECK (state IN ('proving', 'submitted', 'confirmed', 'failed')),
  lines JSONB NOT NULL,
  real_lines INTEGER NOT NULL CHECK (real_lines BETWEEN 1 AND 8),
  operation_id TEXT UNIQUE,
  tx_hash TEXT,
  failure TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  done_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS shield_credits (
  deposit_id UUID PRIMARY KEY,
  uid TEXT NOT NULL,
  account TEXT NOT NULL,
  units NUMERIC(39, 0) NOT NULL CHECK (units > 0),
  state TEXT NOT NULL CHECK (state IN ('queued', 'batched', 'confirmed')),
  batch_id TEXT REFERENCES shield_batches (id),
  queued_at TIMESTAMPTZ NOT NULL,
  done_at TIMESTAMPTZ,
  CHECK ((state = 'queued') = (batch_id IS NULL))
);
CREATE INDEX IF NOT EXISTS shield_credits_queued ON shield_credits (queued_at) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS shield_credits_batch ON shield_credits (batch_id) WHERE batch_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS shield_topups (
  hash TEXT PRIMARY KEY CHECK (hash ~ '^[0-9a-f]{64}$'),
  envelope TEXT NOT NULL,
  units NUMERIC(39, 0) NOT NULL CHECK (units > 0),
  state TEXT NOT NULL CHECK (state IN ('sending', 'sent', 'failed')),
  created_at TIMESTAMPTZ NOT NULL,
  done_at TIMESTAMPTZ
);
`;

const K = 8;
const ACCOUNT = /^G[A-Z2-7]{55}$/;
const MAX_UNITS = 10n ** 15n;

export interface ShieldCustody {
  generate(purpose: 'business_prover', subject: string): Promise<KeyHandle>;
  handle(subject: string): Promise<KeyHandle | null>;
  authorize(keyRef: string, op: CustodyOperation): Promise<InvocationRequest>;
  afterMerge(keyRef: string): Promise<void>;
  balance(keyRef: string): Promise<{ spendable: bigint; receiving: bigint }>;
}

export interface ShieldChain extends PersonalChain {
  prepareDeposit(source: Keypair, account: string, units: bigint): Promise<{ envelope: string; hash: string }>;
  settleDeposit(envelope: string): Promise<'sent' | 'failed' | 'sending'>;
}

export interface ShieldAccounts {
  view(caller: { uid: string; email: string | null; emailVerified: boolean; authTime: number }): Promise<{ state: string; account: string } | null>;
}

export interface ShieldOptions {
  groupId: number;
  allowanceLedgers: number;
  windowSeconds: number;
  jitterSeconds: number;
  minBatch: number;
  topUpUnits: bigint;
  lowWaterUnits: bigint;
  topUpCooldownSeconds: number;
  notReadyRetrySeconds: number;
  submitGraceSeconds: number;
  mergeTimeoutMs: number;
  pollMs: number;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const SHIELD_DEFAULTS: Omit<ShieldOptions, 'groupId' | 'allowanceLedgers' | 'now'> = {
  windowSeconds: 120,
  jitterSeconds: 120,
  minBatch: 4,
  topUpUnits: 2_000_000_000n,
  lowWaterUnits: 500_000_000n,
  topUpCooldownSeconds: 600,
  notReadyRetrySeconds: 60,
  submitGraceSeconds: 180,
  mergeTimeoutMs: 180_000,
  pollMs: 2_000,
};

interface Queued {
  deposit_id: string;
  account: string;
  units: string;
  queued_at: Date;
}

interface Line {
  account: string;
  viewingKey: string;
  auditorKey: string;
  units: bigint;
}

export interface ShieldTick {
  queued: number;
  submitted: boolean;
  confirmed: number;
}

export class DepositShielding {
  constructor(
    private readonly db: Pool,
    private readonly live: Pool,
    private readonly accounts: ShieldAccounts,
    private readonly chain: ShieldChain,
    private readonly custody: ShieldCustody,
    private readonly relayer: RelaySubmitter,
    private readonly funder: Keypair | null,
    private readonly opts: ShieldOptions,
  ) {}

  async run(): Promise<ShieldTick> {
    const tick: ShieldTick = { queued: 0, submitted: false, confirmed: 0 };
    const handle = await this.ensureAccount();
    tick.confirmed = await this.settle();
    tick.queued = await this.intake();
    if (!handle) return tick;
    await this.topUp(handle);
    if (await this.inFlight()) return tick;
    tick.submitted = await this.flush(handle);
    return tick;
  }

  async ensureAccount(): Promise<KeyHandle | null> {
    const handle = await this.custody.generate('business_prover', SHIELD_SUBJECT);
    const subject = `${SHIELD_SUBJECT}:omnibus`;
    if (await this.chain.confidentialAccount(handle.account)) return handle;
    await this.db.query(
      `UPDATE auditor_key_pool SET uid = $1, assigned_at = to_timestamp($2)
        WHERE auditor_id = (SELECT auditor_id FROM auditor_key_pool WHERE uid IS NULL ORDER BY auditor_id FOR UPDATE SKIP LOCKED LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM auditor_key_pool WHERE uid = $1)`,
      [subject, this.opts.now()],
    );
    const pool = await this.db.query('SELECT auditor_id, point FROM auditor_key_pool WHERE uid = $1', [subject]);
    if (!pool.rows[0]) return null;
    const auditorId = Number(pool.rows[0].auditor_id);
    if (!(await this.chain.accountExists(handle.account))) await this.chain.createAccount(handle.account);
    const bound = await this.chain.auditorAccount(auditorId);
    if (bound === null) await this.chain.bindAuditorKey(auditorId, pool.rows[0].point, handle.account);
    else if (bound !== handle.account) return null;
    if (!(await this.chain.membershipPending(handle.account))) {
      await this.chain.allowRegistration(handle.account, auditorId, this.opts.groupId, (await this.chain.latestLedger()) + this.opts.allowanceLedgers, randomBytes(32));
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const operationId = `shield-register-${attempt}`;
      const job = await this.relayer.job(operationId);
      if (job && job.state !== 'failed') return null;
      if (job) continue;
      const request = await this.custody.authorize(handle.keyRef, { kind: 'register', auditorId, latestLedger: await this.chain.latestLedger() });
      await this.relayer.submit(operationId, request, { kind: 'business', id: SHIELD_SUBJECT, account: handle.account });
      return null;
    }
    return null;
  }

  async intake(limit = 20): Promise<number> {
    const { rows } = await this.live.query<{ deposit_id: string; uid: string; settled_units: string }>('select * from bridge.due_shield_deposits($1)', [limit]);
    let queued = 0;
    for (const row of rows) {
      if (!/^\d{1,16}$/.test(row.settled_units) || BigInt(row.settled_units) <= 0n || BigInt(row.settled_units) > MAX_UNITS) {
        await this.live.query('select bridge.fail_shield_deposit($1, $2)', [row.deposit_id, 'amount_invalid']);
        continue;
      }
      const view = await this.accounts.view({ uid: row.uid, email: null, emailVerified: true, authTime: this.opts.now() }).catch(() => null);
      const ready = view && view.state === 'active' && ACCOUNT.test(view.account) ? await this.chain.confidentialAccount(view.account).catch(() => null) : null;
      if (!view || !ready) {
        await this.live.query('select bridge.defer_shield_deposit($1, $2, $3)', [row.deposit_id, 'account_not_ready', this.opts.notReadyRetrySeconds]);
        continue;
      }
      await this.db.query(
        "INSERT INTO shield_credits (deposit_id, uid, account, units, state, queued_at) VALUES ($1, $2, $3, $4, 'queued', to_timestamp($5)) ON CONFLICT (deposit_id) DO NOTHING",
        [row.deposit_id, row.uid, view.account, row.settled_units, this.opts.now()],
      );
      const { rows: claim } = await this.live.query<{ s: string }>('select bridge.claim_shield_deposit($1) as s', [row.deposit_id]);
      if (claim[0]?.s === 'OK') queued++;
      else await this.db.query("DELETE FROM shield_credits WHERE deposit_id = $1 AND state = 'queued'", [row.deposit_id]);
    }
    return queued;
  }

  async settle(): Promise<number> {
    const { rows } = await this.db.query("SELECT id, state, operation_id, extract(epoch FROM created_at)::bigint AS created FROM shield_batches WHERE state IN ('proving', 'submitted')");
    for (const b of rows) {
      const age = this.opts.now() - Number(b.created);
      if (b.state === 'proving') {
        if (age > this.opts.submitGraceSeconds) await this.failBatch(b.id, 'interrupted');
        continue;
      }
      const job = await this.relayer.job(b.operation_id);
      if (job?.state === 'confirmed' && job.txHash) {
        await this.db.query("UPDATE shield_batches SET state = 'confirmed', tx_hash = $2, done_at = to_timestamp($3) WHERE id = $1 AND state = 'submitted'", [b.id, job.txHash, this.opts.now()]);
      } else if (job?.state === 'failed' || (!job && age > this.opts.submitGraceSeconds)) {
        await this.failBatch(b.id, 'relay_failed');
      }
    }
    return this.completeCredits();
  }

  private async completeCredits(): Promise<number> {
    const { rows } = await this.db.query(
      "SELECT c.deposit_id, b.id AS batch_id, b.tx_hash FROM shield_credits c JOIN shield_batches b ON b.id = c.batch_id WHERE c.state = 'batched' AND b.state = 'confirmed'",
    );
    let done = 0;
    for (const r of rows) {
      const { rows: out } = await this.live.query<{ s: string }>('select bridge.complete_shield_deposit($1, $2, $3) as s', [r.deposit_id, r.batch_id, r.tx_hash]);
      if (out[0]?.s !== 'OK') continue;
      await this.db.query("UPDATE shield_credits SET state = 'confirmed', done_at = to_timestamp($2) WHERE deposit_id = $1", [r.deposit_id, this.opts.now()]);
      done++;
    }
    return done;
  }

  private async failBatch(id: string, reason: string): Promise<void> {
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      const updated = await c.query("UPDATE shield_batches SET state = 'failed', failure = $2, done_at = to_timestamp($3) WHERE id = $1 AND state IN ('proving', 'submitted')", [id, reason, this.opts.now()]);
      if (updated.rowCount) await c.query("UPDATE shield_credits SET state = 'queued', batch_id = NULL WHERE batch_id = $1 AND state = 'batched'", [id]);
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }

  private async inFlight(): Promise<boolean> {
    const { rows } = await this.db.query("SELECT 1 FROM shield_batches WHERE state IN ('proving', 'submitted') LIMIT 1");
    return rows.length > 0;
  }

  async topUp(handle: KeyHandle): Promise<void> {
    if (!this.funder) return;
    const { rows: sending } = await this.db.query("SELECT hash, envelope FROM shield_topups WHERE state = 'sending'");
    for (const t of sending) {
      const state = await this.chain.settleDeposit(t.envelope).catch(() => 'sending' as const);
      if (state !== 'sending') await this.db.query('UPDATE shield_topups SET state = $2, done_at = to_timestamp($3) WHERE hash = $1', [t.hash, state, this.opts.now()]);
    }
    if (sending.length > 0) return;
    const recent = await this.db.query("SELECT 1 FROM shield_topups WHERE state = 'sent' AND done_at > to_timestamp($1) LIMIT 1", [this.opts.now() - this.opts.topUpCooldownSeconds]);
    if (recent.rows.length > 0) return;
    const balance = await this.custody.balance(handle.keyRef);
    const waiting = BigInt((await this.db.query("SELECT coalesce(sum(units), 0)::text AS s FROM shield_credits WHERE state IN ('queued', 'batched')")).rows[0].s);
    const have = balance.spendable + balance.receiving;
    if (have >= this.opts.lowWaterUnits + waiting) return;
    const shortfall = this.opts.lowWaterUnits + waiting - have;
    const units = ((shortfall + this.opts.topUpUnits - 1n) / this.opts.topUpUnits) * this.opts.topUpUnits;
    const prepared = await this.chain.prepareDeposit(this.funder, handle.account, units);
    await this.db.query("INSERT INTO shield_topups (hash, envelope, units, state, created_at) VALUES ($1, $2, $3, 'sending', to_timestamp($4)) ON CONFLICT DO NOTHING", [
      prepared.hash,
      prepared.envelope,
      units.toString(),
      this.opts.now(),
    ]);
    await this.chain.settleDeposit(prepared.envelope).catch(() => 'sending' as const);
  }

  async flush(handle: KeyHandle): Promise<boolean> {
    const { rows: queued } = await this.db.query<Queued>("SELECT deposit_id, account, units::text AS units, queued_at FROM shield_credits WHERE state = 'queued' ORDER BY queued_at, deposit_id LIMIT $1", [K]);
    if (queued.length === 0) return false;
    const oldest = queued[0]!;
    const age = this.opts.now() - Math.floor(new Date(oldest.queued_at).getTime() / 1000);
    if (queued.length < this.opts.minBatch && age < this.opts.windowSeconds + jitter(oldest.deposit_id, this.opts.jitterSeconds)) return false;

    const own = await this.chain.confidentialAccount(handle.account);
    const ownAuditor = own ? await this.chain.auditorKey(own.auditorId) : null;
    if (!own || !ownAuditor) return false;
    if (own.receiving !== IDENTITY) {
      if (!(await this.merge(handle))) return false;
    }
    const { spendable } = await this.custody.balance(handle.keyRef);

    const real: Array<Queued & { line: Line }> = [];
    let total = 0n;
    for (const q of queued) {
      const units = BigInt(q.units);
      if (total + units > spendable) continue;
      const recipient = await this.chain.confidentialAccount(q.account);
      const auditorKey = recipient ? await this.chain.auditorKey(recipient.auditorId) : null;
      if (!recipient || !auditorKey) continue;
      real.push({ ...q, line: { account: q.account, viewingKey: recipient.viewingKey, auditorKey, units } });
      total += units;
    }
    if (real.length === 0) return false;

    const lines: Line[] = real.map((r) => r.line);
    const taken = new Set(lines.map((l) => l.account));
    taken.add(handle.account);
    const { rows: candidates } = await this.db.query<{ account: string }>(
      "SELECT account FROM personal_accounts WHERE state = 'active' AND account <> ALL($1::text[]) ORDER BY random() LIMIT $2",
      [[...taken], (K - lines.length) * 2],
    );
    for (const c of candidates) {
      if (lines.length >= K) break;
      if (!ACCOUNT.test(c.account) || taken.has(c.account)) continue;
      const decoy = await this.chain.confidentialAccount(c.account).catch(() => null);
      const auditorKey = decoy ? await this.chain.auditorKey(decoy.auditorId) : null;
      if (!decoy || !auditorKey) continue;
      lines.push({ account: c.account, viewingKey: decoy.viewingKey, auditorKey, units: 0n });
      taken.add(c.account);
    }
    while (lines.length < K) lines.push({ account: handle.account, viewingKey: handle.viewingKey, auditorKey: ownAuditor, units: 0n });
    shuffle(lines);

    const batchId = randomBytes(12).toString('hex');
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      await c.query("INSERT INTO shield_batches (id, state, lines, real_lines, created_at) VALUES ($1, 'proving', $2, $3, to_timestamp($4))", [
        batchId,
        JSON.stringify(lines.map((l) => ({ account: l.account, units: l.units.toString() }))),
        real.length,
        this.opts.now(),
      ]);
      const claimed = await c.query("UPDATE shield_credits SET state = 'batched', batch_id = $1 WHERE deposit_id = ANY($2::uuid[]) AND state = 'queued'", [batchId, real.map((r) => r.deposit_id)]);
      if (claimed.rowCount !== real.length) throw new Error('shield credits changed while batching');
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }

    let request: InvocationRequest;
    try {
      request = await this.custody.authorize(handle.keyRef, {
        kind: 'shield_batch',
        batchId,
        statement: fieldOf(`shield:${batchId}`),
        lines: lines.map((l, i) => ({ ...l, data: fieldOf(`shield:${batchId}:${i}`) })),
        senderAuditorKey: ownAuditor,
        latestLedger: await this.chain.latestLedger(),
      });
    } catch {
      await this.failBatch(batchId, 'proving_failed');
      return false;
    }
    const operationId = `shield-${batchId}`;
    await this.db.query("UPDATE shield_batches SET state = 'submitted', operation_id = $2 WHERE id = $1 AND state = 'proving'", [batchId, operationId]);
    try {
      await this.relayer.submit(operationId, request, { kind: 'business', id: SHIELD_SUBJECT, account: handle.account });
    } catch {
      await this.failBatch(batchId, 'relay_refused');
      return false;
    }
    return true;
  }

  private async merge(handle: KeyHandle): Promise<boolean> {
    const request = await this.custody.authorize(handle.keyRef, { kind: 'merge', latestLedger: await this.chain.latestLedger() });
    const operationId = `shield-merge-${randomBytes(12).toString('hex')}`;
    await this.relayer.submit(operationId, request, { kind: 'business', id: SHIELD_SUBJECT, account: handle.account });
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = Date.now() + this.opts.mergeTimeoutMs;
    for (;;) {
      const job = await this.relayer.job(operationId);
      if (job?.state === 'confirmed') break;
      if (job?.state === 'failed' || Date.now() > deadline) return false;
      await sleep(this.opts.pollMs);
    }
    await this.custody.afterMerge(handle.keyRef);
    return true;
  }
}

function jitter(seed: string, max: number): number {
  if (max <= 0) return 0;
  return createHash('sha256').update(`shield-window:${seed}`).digest().readUInt32BE(0) % (max + 1);
}

function shuffle<T>(items: T[]): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
}
