import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { Keypair } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import type { RelaySubmitter } from '../business/payroll';
import type { CustodyOperation, KeyHandle } from '../custody/custody';
import { IDENTITY, SHIELD_SUBJECT, fieldOf } from '../custody/testnet-keystore';
import type { InvocationRequest } from '../soroban';
import type { PersonalChain } from './chain';

export const SHIELD_SCHEMA = `
DO $$
BEGIN
  IF to_regclass('shield_topups') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM shield_topups) THEN RAISE EXCEPTION 'shield_topups still holds float top-ups'; END IF;
    DROP TABLE shield_topups;
  END IF;
  IF to_regclass('shield_credits') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'shield_credits' AND column_name = 'funding') THEN
    IF EXISTS (SELECT 1 FROM shield_credits) OR EXISTS (SELECT 1 FROM shield_batches) THEN RAISE EXCEPTION 'shield tables still hold float-funded credits'; END IF;
    DROP TABLE shield_credits;
    DROP TABLE shield_batches;
  END IF;
END $$;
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
CREATE TABLE IF NOT EXISTS shield_fundings (
  hash TEXT PRIMARY KEY CHECK (hash ~ '^[0-9a-f]{64}$'),
  envelope TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source ~ '^G[A-Z2-7]{55}$'),
  omnibus TEXT NOT NULL CHECK (omnibus ~ '^G[A-Z2-7]{55}$'),
  units NUMERIC(39, 0) NOT NULL CHECK (units > 0),
  credits INTEGER NOT NULL CHECK (credits > 0),
  state TEXT NOT NULL CHECK (state IN ('sending', 'sent', 'failed')),
  created_at TIMESTAMPTZ NOT NULL,
  done_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS shield_fundings_one_sending ON shield_fundings ((true)) WHERE state = 'sending';
CREATE TABLE IF NOT EXISTS shield_credits (
  deposit_id UUID PRIMARY KEY,
  uid TEXT NOT NULL,
  account TEXT NOT NULL,
  units NUMERIC(39, 0) NOT NULL CHECK (units > 0),
  asset TEXT NOT NULL,
  settlement_tx TEXT NOT NULL CHECK (settlement_tx ~ '^[0-9a-f]{64}$'),
  state TEXT NOT NULL CHECK (state IN ('queued', 'batched', 'confirmed')),
  funding TEXT REFERENCES shield_fundings (hash),
  batch_id TEXT REFERENCES shield_batches (id),
  queued_at TIMESTAMPTZ NOT NULL,
  done_at TIMESTAMPTZ,
  CHECK ((state = 'queued') = (batch_id IS NULL)),
  CHECK (state = 'queued' OR funding IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS shield_credits_settlement ON shield_credits (settlement_tx, deposit_id);
CREATE INDEX IF NOT EXISTS shield_credits_queued ON shield_credits (queued_at) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS shield_credits_unfunded ON shield_credits (queued_at) WHERE funding IS NULL;
CREATE INDEX IF NOT EXISTS shield_credits_batch ON shield_credits (batch_id) WHERE batch_id IS NOT NULL;
ALTER TABLE shield_credits ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'deposit';
ALTER TABLE shield_credits ADD COLUMN IF NOT EXISTS releasing BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE shield_credits ALTER COLUMN settlement_tx DROP NOT NULL;
ALTER TABLE shield_credits DROP CONSTRAINT IF EXISTS shield_credits_kind_check;
ALTER TABLE shield_credits ADD CONSTRAINT shield_credits_kind_check CHECK (kind IN ('deposit', 'move', 'payroll') AND (kind = 'deposit') = (settlement_tx IS NOT NULL));
`;

const K = 8;
const ACCOUNT = /^G[A-Z2-7]{55}$/;
const ASSET = /^USDC:G[A-Z2-7]{55}$/;
const TX = /^[0-9a-f]{64}$/;
const MAX_UNITS = 10n ** 15n;
const LOCK = 7_301_455_118;
const LEDGER_ASSET = 'USDC';
const STELLAR_DECIMALS = 7;
const COMPLETE: Record<string, string> = {
  deposit: 'select bridge.complete_shield_deposit($1, $2, $3) as s',
  move: 'select bridge.complete_private_move($1, $2, $3) as s',
  payroll: 'select bridge.complete_payroll_shield($1, $2, $3) as s',
};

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
  asset: string;
  unlabeledAsset: string | null;
  windowSeconds: number;
  jitterSeconds: number;
  minBatch: number;
  fundRetrySeconds: number;
  notReadyRetrySeconds: number;
  submitGraceSeconds: number;
  mergeTimeoutMs: number;
  pollMs: number;
  moveExpirySeconds: number;
  shortExpirySeconds: number;
  payrollExpirySeconds: number;
  fundConfirmMs: number;
  settleWaitMs: number;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  custodyBalance?: (holder: string) => Promise<bigint>;
  record?: () => Promise<unknown>;
}

export const SHIELD_DEFAULTS: Omit<ShieldOptions, 'groupId' | 'allowanceLedgers' | 'asset' | 'unlabeledAsset' | 'now'> = {
  windowSeconds: 120,
  jitterSeconds: 120,
  minBatch: 4,
  fundRetrySeconds: 120,
  notReadyRetrySeconds: 60,
  submitGraceSeconds: 180,
  mergeTimeoutMs: 180_000,
  pollMs: 1_000,
  moveExpirySeconds: 86_400,
  shortExpirySeconds: 600,
  payrollExpirySeconds: 1_209_600,
  fundConfirmMs: 20_000,
  settleWaitMs: 30_000,
};

interface Queued {
  deposit_id: string;
  kind: string;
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
  funded: bigint;
  submitted: boolean;
  confirmed: number;
  backed: boolean;
  moved: number;
  covered: boolean;
}

export interface ShieldReconciliation {
  omnibus: bigint;
  funded: bigint;
  paid: bigint;
  owed: bigint;
  unfunded: bigint;
  backed: boolean;
}

export class DepositShielding {
  constructor(
    private readonly db: Pool,
    private readonly live: Pool,
    private readonly accounts: ShieldAccounts,
    private readonly chain: ShieldChain,
    private readonly custody: ShieldCustody,
    private readonly relayer: RelaySubmitter,
    private readonly source: Keypair | null,
    private readonly opts: ShieldOptions,
  ) {}

  async run(): Promise<ShieldTick> {
    const tick: ShieldTick = { queued: 0, funded: 0n, submitted: false, confirmed: 0, backed: true, moved: 0, covered: true };
    const lock = await this.db.connect();
    try {
      const { rows } = await lock.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]);
      if (!rows[0]?.ok) return tick;
      try {
        const handle = await this.ensureAccount();
        tick.confirmed = await this.settle();
        tick.queued = await this.intake();
        await this.releaseUnfunded();
        const moves = await this.intakeMoves();
        const payroll = await this.intakePayroll();
        tick.moved = moves.moved + payroll.moved;
        tick.covered = moves.covered && payroll.covered;
        if (!handle) return tick;
        tick.funded = await this.fund(handle);
        if (await this.inFlight()) return tick;
        let books = await this.reconcile(handle);
        for (let tries = Math.ceil(this.opts.fundConfirmMs / this.opts.pollMs); this.opts.record && !books.backed && books.omnibus < books.owed && books.funded - books.paid === books.owed && tries > 0; tries--) {
          await this.opts.record();
          books = await this.reconcile(handle);
          if (!books.backed) await this.pause();
        }
        tick.backed = books.backed;
        if (!books.backed) return tick;
        tick.submitted = await this.flush(handle);
        if (tick.submitted) tick.confirmed += await this.awaitBatch();
        return tick;
      } finally {
        await lock.query('SELECT pg_advisory_unlock($1)', [LOCK]);
      }
    } finally {
      lock.release();
    }
  }

  async reconcile(handle: KeyHandle): Promise<ShieldReconciliation> {
    const balance = await this.custody.balance(handle.keyRef);
    const { rows } = await this.db.query<{ funded: string; paid: string; owed: string; unfunded: string }>(
      `SELECT
         (SELECT coalesce(sum(units), 0) FROM shield_fundings WHERE state = 'sent' AND omnibus = $1)::text AS funded,
         (SELECT coalesce(sum(c.units), 0) FROM shield_credits c JOIN shield_fundings f ON f.hash = c.funding WHERE c.state = 'confirmed' AND f.omnibus = $1)::text AS paid,
         (SELECT coalesce(sum(c.units), 0) FROM shield_credits c JOIN shield_fundings f ON f.hash = c.funding WHERE c.state <> 'confirmed' AND f.state = 'sent' AND f.omnibus = $1)::text AS owed,
         (SELECT coalesce(sum(units), 0) FROM shield_credits WHERE funding IS NULL)::text AS unfunded`,
      [handle.account],
    );
    const omnibus = balance.spendable + balance.receiving;
    const funded = BigInt(rows[0]!.funded);
    const paid = BigInt(rows[0]!.paid);
    const owed = BigInt(rows[0]!.owed);
    return { omnibus, funded, paid, owed, unfunded: BigInt(rows[0]!.unfunded), backed: omnibus >= owed && funded - paid === owed };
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
    else if (bound !== handle.account) {
      await this.db.query('UPDATE auditor_key_pool SET uid = $3 WHERE auditor_id = $1 AND uid = $2', [auditorId, subject, `retired:${auditorId}`]);
      return null;
    }
    if (!(await this.chain.membershipPending(handle.account))) {
      await this.chain.allowRegistration(handle.account, auditorId, this.opts.groupId, (await this.chain.latestLedger()) + this.opts.allowanceLedgers, randomBytes(32));
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const operationId = `shield-register-${handle.account}-${attempt}`;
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
    const { rows } = await this.live.query<{ deposit_id: string; uid: string; settled_units: string; settled_to: string | null; settled_asset: string | null; settlement_tx: string | null }>(
      'select * from bridge.due_shield_deposits($1)',
      [limit],
    );
    let queued = 0;
    for (const row of rows) {
      if (!/^\d{1,16}$/.test(row.settled_units) || BigInt(row.settled_units) <= 0n || BigInt(row.settled_units) > MAX_UNITS) {
        await this.live.query('select bridge.fail_shield_deposit($1, $2)', [row.deposit_id, 'amount_invalid']);
        continue;
      }
      const asset = row.settled_asset && ASSET.test(row.settled_asset) ? row.settled_asset : this.opts.unlabeledAsset;
      if (asset !== this.opts.asset) {
        await this.live.query('select bridge.fail_shield_deposit($1, $2)', [row.deposit_id, 'asset_unsupported']);
        continue;
      }
      if (!this.source) {
        await this.live.query('select bridge.defer_shield_deposit($1, $2, $3)', [row.deposit_id, 'custody_unavailable', this.opts.notReadyRetrySeconds]);
        continue;
      }
      if (row.settled_to !== this.source.publicKey()) {
        await this.live.query('select bridge.fail_shield_deposit($1, $2)', [row.deposit_id, 'custody_mismatch']);
        continue;
      }
      if (!row.settlement_tx || !TX.test(row.settlement_tx)) {
        await this.live.query('select bridge.fail_shield_deposit($1, $2)', [row.deposit_id, 'settlement_unknown']);
        continue;
      }
      const view = await this.accounts.view({ uid: row.uid, email: null, emailVerified: true, authTime: this.opts.now() }).catch(() => null);
      const ready = view && view.state === 'active' && ACCOUNT.test(view.account) ? await this.chain.confidentialAccount(view.account).catch(() => null) : null;
      if (!view || !ready) {
        await this.live.query('select bridge.defer_shield_deposit($1, $2, $3)', [row.deposit_id, 'account_not_ready', this.opts.notReadyRetrySeconds]);
        continue;
      }
      await this.db.query(
        "INSERT INTO shield_credits (deposit_id, uid, account, units, asset, settlement_tx, state, queued_at) VALUES ($1, $2, $3, $4, $5, $6, 'queued', to_timestamp($7)) ON CONFLICT (deposit_id) DO NOTHING",
        [row.deposit_id, row.uid, view.account, row.settled_units, asset, row.settlement_tx, this.opts.now()],
      );
      const { rows: claim } = await this.live.query<{ s: string }>('select bridge.claim_shield_deposit($1) as s', [row.deposit_id]);
      if (claim[0]?.s === 'OK') queued++;
      else await this.db.query("DELETE FROM shield_credits WHERE deposit_id = $1 AND state = 'queued' AND funding IS NULL", [row.deposit_id]);
    }
    return queued;
  }

  async intakeMoves(limit = 20): Promise<{ moved: number; covered: boolean }> {
    const { rows } = await this.live.query<{ transfer_id: string; uid: string; units: string; created: string }>('select * from bridge.due_private_moves($1)', [limit]);
    if (rows.length === 0) return { moved: 0, covered: true };
    const custody = await this.custodyRoom();
    let covered = custody.covered;
    let room = custody.room;
    let moved = 0;
    for (const row of rows) {
      if (!/^\d{1,16}$/.test(row.units) || BigInt(row.units) <= 0n || BigInt(row.units) > MAX_UNITS) {
        await this.live.query('select bridge.fail_private_move($1, $2)', [row.transfer_id, 'amount_invalid']);
        continue;
      }
      if (!custody.covered || BigInt(row.units) > room) {
        covered = false;
        const known = custody.known;
        if (known && this.opts.now() - Number(row.created) > this.opts.shortExpirySeconds) await this.live.query('select bridge.fail_private_move($1, $2)', [row.transfer_id, 'custody_short']);
        else await this.live.query('select bridge.defer_private_move($1, $2, $3)', [row.transfer_id, this.source && this.opts.custodyBalance ? 'custody_short' : 'custody_unavailable', this.opts.notReadyRetrySeconds]);
        continue;
      }
      const view = await this.accounts.view({ uid: row.uid, email: null, emailVerified: true, authTime: this.opts.now() }).catch(() => null);
      const ready = view && view.state === 'active' && ACCOUNT.test(view.account) ? await this.chain.confidentialAccount(view.account).catch(() => null) : null;
      if (!view || !ready) {
        if (this.opts.now() - Number(row.created) > this.opts.moveExpirySeconds) await this.live.query('select bridge.fail_private_move($1, $2)', [row.transfer_id, 'account_not_ready']);
        else await this.live.query('select bridge.defer_private_move($1, $2, $3)', [row.transfer_id, 'account_not_ready', this.opts.notReadyRetrySeconds]);
        continue;
      }
      await this.db.query(
        "INSERT INTO shield_credits (deposit_id, uid, account, units, asset, settlement_tx, kind, state, queued_at) VALUES ($1, $2, $3, $4, $5, NULL, 'move', 'queued', to_timestamp($6)) ON CONFLICT (deposit_id) DO NOTHING",
        [row.transfer_id, row.uid, view.account, row.units, this.opts.asset, this.opts.now()],
      );
      const { rows: claim } = await this.live.query<{ s: string }>('select bridge.claim_private_move($1) as s', [row.transfer_id]);
      if (claim[0]?.s === 'OK') {
        moved++;
        room -= BigInt(row.units);
      }
      else await this.db.query("DELETE FROM shield_credits WHERE deposit_id = $1 AND kind = 'move' AND state = 'queued' AND funding IS NULL", [row.transfer_id]);
    }
    return { moved, covered };
  }

  async intakePayroll(limit = 20): Promise<{ moved: number; covered: boolean }> {
    const { rows } = await this.live.query<{ payout_id: string; uid: string; units: string; created: string }>('select * from bridge.due_payroll_shields($1)', [limit]);
    if (rows.length === 0) return { moved: 0, covered: true };
    const custody = await this.custodyRoom();
    let covered = custody.covered;
    let room = custody.room;
    let moved = 0;
    for (const row of rows) {
      if (!/^\d{1,16}$/.test(row.units) || BigInt(row.units) <= 0n || BigInt(row.units) > MAX_UNITS) {
        await this.live.query('select bridge.fail_payroll_shield($1, $2)', [row.payout_id, 'amount_invalid']);
        continue;
      }
      const view = await this.accounts.view({ uid: row.uid, email: null, emailVerified: true, authTime: this.opts.now() }).catch(() => null);
      const ready = view && view.state === 'active' && ACCOUNT.test(view.account) ? await this.chain.confidentialAccount(view.account).catch(() => null) : null;
      if (!view || !ready) {
        const reason = view ? 'account_setup' : 'account_missing';
        const retrySeconds = reason === 'account_setup' ? Math.min(this.opts.notReadyRetrySeconds, 10) : this.opts.notReadyRetrySeconds;
        if (this.opts.now() - Number(row.created) > this.opts.payrollExpirySeconds) await this.live.query('select bridge.fail_payroll_shield($1, $2)', [row.payout_id, 'account_not_ready']);
        else await this.live.query('select bridge.defer_payroll_shield($1, $2, $3)', [row.payout_id, reason, retrySeconds]);
        continue;
      }
      if (!custody.covered || BigInt(row.units) > room) {
        covered = false;
        await this.live.query('select bridge.defer_payroll_shield($1, $2, $3)', [row.payout_id, this.source && this.opts.custodyBalance ? 'custody_short' : 'custody_unavailable', this.opts.notReadyRetrySeconds]);
        continue;
      }
      await this.db.query(
        "INSERT INTO shield_credits (deposit_id, uid, account, units, asset, settlement_tx, kind, state, queued_at) VALUES ($1, $2, $3, $4, $5, NULL, 'payroll', 'queued', to_timestamp($6)) ON CONFLICT (deposit_id) DO NOTHING",
        [row.payout_id, row.uid, view.account, row.units, this.opts.asset, this.opts.now()],
      );
      const { rows: claim } = await this.live.query<{ s: string }>('select bridge.claim_payroll_shield($1) as s', [row.payout_id]);
      if (claim[0]?.s === 'OK') {
        moved++;
        room -= BigInt(row.units);
      }
      else await this.db.query("DELETE FROM shield_credits WHERE deposit_id = $1 AND kind = 'payroll' AND state = 'queued' AND funding IS NULL", [row.payout_id]);
    }
    return { moved, covered };
  }

  async custodyRoom(): Promise<{ known: boolean; covered: boolean; room: bigint }> {
    const unknown = { known: false, covered: false, room: 0n };
    if (!this.source || !this.opts.custodyBalance) return unknown;
    const held = await this.opts.custodyBalance(this.source.publicKey()).catch(() => null);
    if (held === null) return unknown;
    const { rows: live } = await this.live.query<{ owed: string }>('select bridge.custody_backing($1, $2) as owed', [LEDGER_ASSET, STELLAR_DECIMALS]);
    const { rows: local } = await this.db.query<{ unfunded: string; sending: string }>(
      `SELECT (SELECT coalesce(sum(units), 0) FROM shield_credits WHERE funding IS NULL)::text AS unfunded,
              (SELECT coalesce(sum(units), 0) FROM shield_fundings WHERE state = 'sending' AND source = $1)::text AS sending`,
      [this.source.publicKey()],
    );
    const promised = BigInt(local[0]!.unfunded) + BigInt(local[0]!.sending);
    return { known: true, covered: held >= BigInt(live[0]!.owed) + promised, room: held - promised };
  }

  async releaseUnfunded(): Promise<number> {
    if (!this.source || !this.opts.custodyBalance) return 0;
    const { rows: sending } = await this.db.query("SELECT 1 FROM shield_fundings WHERE state = 'sending' LIMIT 1");
    if (sending.length === 0) {
      const held = await this.opts.custodyBalance(this.source.publicKey()).catch(() => null);
      if (held !== null) {
        const fits = new Set((await this.unfunded(held)).map((r) => r.deposit_id));
        const { rows: late } = await this.db.query<{ deposit_id: string }>(
          "SELECT deposit_id FROM shield_credits WHERE kind = 'move' AND state = 'queued' AND funding IS NULL AND NOT releasing AND queued_at < to_timestamp($1)",
          [this.opts.now() - this.opts.shortExpirySeconds],
        );
        const stuck = late.map((r) => r.deposit_id).filter((id) => !fits.has(id));
        if (stuck.length > 0) {
          await this.db.query("UPDATE shield_credits SET releasing = true WHERE deposit_id = ANY($1::uuid[]) AND state = 'queued' AND funding IS NULL", [stuck]);
        }
      }
    }
    const { rows } = await this.db.query<{ deposit_id: string }>("SELECT deposit_id FROM shield_credits WHERE releasing AND state = 'queued' AND funding IS NULL");
    let released = 0;
    for (const row of rows) {
      const { rows: out } = await this.live.query<{ s: string }>('select bridge.release_private_move($1, $2) as s', [row.deposit_id, 'custody_short']);
      if (out[0]?.s !== 'OK') continue;
      await this.db.query('DELETE FROM shield_credits WHERE deposit_id = $1 AND releasing AND funding IS NULL', [row.deposit_id]);
      released++;
    }
    return released;
  }

  private async unfunded(held: bigint | null): Promise<Array<{ deposit_id: string; units: string }>> {
    const { rows } = await this.db.query<{ deposit_id: string; units: string }>(
      "SELECT deposit_id, units::text AS units FROM shield_credits WHERE funding IS NULL AND state = 'queued' AND NOT releasing AND asset = $1 ORDER BY queued_at, deposit_id",
      [this.opts.asset],
    );
    if (held === null) return rows;
    let room = held;
    return rows.filter((r) => {
      if (BigInt(r.units) > room) return false;
      room -= BigInt(r.units);
      return true;
    });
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
      "SELECT c.deposit_id, c.kind, b.id AS batch_id, b.tx_hash FROM shield_credits c JOIN shield_batches b ON b.id = c.batch_id WHERE c.state = 'batched' AND b.state = 'confirmed'",
    );
    let done = 0;
    for (const r of rows) {
      const complete = COMPLETE[r.kind as string] ?? COMPLETE.deposit!;
      const { rows: out } = await this.live.query<{ s: string }>(complete, [r.deposit_id, r.batch_id, r.tx_hash]);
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

  async fund(handle: KeyHandle): Promise<bigint> {
    const { rows: sending } = await this.db.query("SELECT hash, envelope FROM shield_fundings WHERE state = 'sending'");
    let unresolved = 0;
    for (const t of sending) {
      const state = await this.chain.settleDeposit(t.envelope).catch(() => 'sending' as const);
      if (state === 'sent') await this.db.query("UPDATE shield_fundings SET state = 'sent', done_at = to_timestamp($2) WHERE hash = $1 AND state = 'sending'", [t.hash, this.opts.now()]);
      if (state === 'failed') await this.releaseFunding(t.hash);
      if (state === 'sending') unresolved++;
    }
    if (unresolved > 0 || !this.source) return 0n;
    const recent = await this.db.query("SELECT 1 FROM shield_fundings WHERE state = 'failed' AND done_at > to_timestamp($1) LIMIT 1", [this.opts.now() - this.opts.fundRetrySeconds]);
    if (recent.rows.length > 0) return 0n;
    let held: bigint | null = null;
    if (this.opts.custodyBalance) {
      held = await this.opts.custodyBalance(this.source.publicKey()).catch(() => null);
      if (held === null) return 0n;
    }
    const rows = await this.unfunded(held);
    if (rows.length === 0) return 0n;
    const units = rows.reduce((sum, r) => sum + BigInt(r.units), 0n);
    let prepared: { envelope: string; hash: string };
    try {
      prepared = await this.chain.prepareDeposit(this.source, handle.account, units);
    } catch {
      await this.db.query(
        "INSERT INTO shield_fundings (hash, envelope, source, omnibus, units, credits, state, created_at, done_at) VALUES ($1, '', $2, $3, $4, $5, 'failed', to_timestamp($6), to_timestamp($6))",
        [randomBytes(32).toString('hex'), this.source.publicKey(), handle.account, units.toString(), rows.length, this.opts.now()],
      );
      return 0n;
    }
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        "INSERT INTO shield_fundings (hash, envelope, source, omnibus, units, credits, state, created_at) VALUES ($1, $2, $3, $4, $5, $6, 'sending', to_timestamp($7))",
        [prepared.hash, prepared.envelope, this.source.publicKey(), handle.account, units.toString(), rows.length, this.opts.now()],
      );
      const marked = await c.query("UPDATE shield_credits SET funding = $1 WHERE deposit_id = ANY($2::uuid[]) AND funding IS NULL AND state = 'queued'", [
        prepared.hash,
        rows.map((r) => r.deposit_id),
      ]);
      if (marked.rowCount !== rows.length) throw new Error('shield credits changed while funding');
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
    for (let tries = Math.ceil(this.opts.fundConfirmMs / this.opts.pollMs); ; tries--) {
      const state = await this.chain.settleDeposit(prepared.envelope).catch(() => 'sending' as const);
      if (state === 'sent') {
        await this.db.query("UPDATE shield_fundings SET state = 'sent', done_at = to_timestamp($2) WHERE hash = $1 AND state = 'sending'", [prepared.hash, this.opts.now()]);
        return units;
      }
      if (state === 'failed') {
        await this.releaseFunding(prepared.hash);
        return 0n;
      }
      if (tries <= 0) return units;
      await this.pause();
    }
  }

  private pause(): Promise<void> {
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    return sleep(this.opts.pollMs);
  }

  private async awaitBatch(): Promise<number> {
    for (let tries = Math.ceil(this.opts.settleWaitMs / this.opts.pollMs); tries > 0; tries--) {
      const { rows } = await this.db.query<{ operation_id: string }>("SELECT operation_id FROM shield_batches WHERE state = 'submitted' LIMIT 1");
      const op = rows[0]?.operation_id;
      if (!op) return 0;
      const job = await this.relayer.job(op);
      if (job?.state === 'confirmed' || job?.state === 'failed') return this.settle();
      await this.pause();
    }
    return 0;
  }

  private async releaseFunding(hash: string): Promise<void> {
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      const updated = await c.query("UPDATE shield_fundings SET state = 'failed', done_at = to_timestamp($2) WHERE hash = $1 AND state = 'sending'", [hash, this.opts.now()]);
      if (updated.rowCount) {
        const stuck = await c.query("SELECT 1 FROM shield_credits WHERE funding = $1 AND state <> 'queued' LIMIT 1", [hash]);
        if (stuck.rows.length > 0) throw new Error('a batched credit references a failed funding');
        await c.query("UPDATE shield_credits SET funding = NULL WHERE funding = $1 AND state = 'queued'", [hash]);
      }
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }

  async flush(handle: KeyHandle): Promise<boolean> {
    const { rows: queued } = await this.db.query<Queued>(
      `SELECT c.deposit_id, c.kind, c.account, c.units::text AS units, c.queued_at FROM shield_credits c JOIN shield_fundings f ON f.hash = c.funding
        WHERE c.state = 'queued' AND f.state = 'sent' AND f.omnibus = $2 ORDER BY c.kind = 'deposit', c.queued_at, c.deposit_id LIMIT $1`,
      [K, handle.account],
    );
    if (queued.length === 0) return false;
    const ripe = (q: Queued) => this.opts.now() - Math.floor(new Date(q.queued_at).getTime() / 1000) >= this.opts.windowSeconds + jitter(q.deposit_id, this.opts.jitterSeconds);
    const deposits = queued.filter((q) => q.kind === 'deposit');
    const urgent = deposits.length < queued.length;
    if (!urgent && queued.length < this.opts.minBatch && !ripe(deposits.reduce((a, b) => (a.queued_at <= b.queued_at ? a : b)))) return false;
    if (urgent && deposits.length < this.opts.minBatch) queued.splice(0, queued.length, ...queued.filter((q) => q.kind !== 'deposit' || ripe(q)));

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
    const deadline = Date.now() + this.opts.mergeTimeoutMs;
    for (;;) {
      const job = await this.relayer.job(operationId);
      if (job?.state === 'confirmed') break;
      if (job?.state === 'failed' || Date.now() > deadline) return false;
      await this.pause();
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
