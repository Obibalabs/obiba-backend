import { createHash } from 'node:crypto';
import { Address, xdr } from '@stellar/stellar-sdk';
import type { Pool, PoolClient } from 'pg';
import type { AlertSink } from './alerts';
import type { RpcPool } from './rpc';
import type { InvocationRequest, TxFactory } from './soroban';

export type JobState = 'queued' | 'submitted' | 'confirmed' | 'failed';

export interface RelayJob {
  operationId: string;
  request: InvocationRequest;
  state: JobState;
  attempt: number;
  txHash: string | null;
  maxTime: number | null;
  lastError: string | null;
  caller: RelayCaller | null;
}

export interface RelayCaller {
  kind: 'user' | 'business';
  id: string;
  account: string | null;
}

export type BoundRule = (request: InvocationRequest, caller: RelayCaller) => boolean;

export class RelayRejected extends Error {}

export function authorizers(request: InvocationRequest): string[] {
  return request.auth.map((entry) => {
    const credential = xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64').credentials;
    if (credential.type !== 'sorobanCredentialsAddress' && credential.type !== 'sorobanCredentialsAddressV2') return 'source-account';
    return Address.fromScAddress(credential.value.address).toString();
  });
}

const signedOnlyBy = (request: InvocationRequest, account: string | null): boolean => {
  if (!account) return false;
  try {
    const who = authorizers(request);
    return who.length > 0 && who.every((a) => a === account);
  } catch {
    return false;
  }
};

export const BOUND_FUNCTIONS: Record<string, BoundRule> = {
  confidential_transfer_batch: (request, caller) => caller.kind === 'business' && signedOnlyBy(request, caller.account),
  rekey: (request, caller) => caller.kind === 'user' && signedOnlyBy(request, caller.account),
  register: (request, caller) => (caller.kind === 'user' || caller.kind === 'business') && signedOnlyBy(request, caller.account),
  confidential_transfer: (request, caller) => caller.kind === 'user' && signedOnlyBy(request, caller.account),
  merge: (request, caller) => (caller.kind === 'user' || caller.kind === 'business') && signedOnlyBy(request, caller.account),
  withdraw: (request, caller) => signedOnlyBy(request, caller.account),
};

export interface RelayerOptions {
  owner: string;
  source: string;
  allow: Record<string, string[]>;
  bound?: Record<string, BoundRule>;
  quotaPerHour?: { user: number; business: number };
  feeFloor: bigint;
  txTimeoutSeconds: number;
  leaseSeconds: number;
  pollSeconds: number;
  backoffBaseSeconds: number;
  backoffMaxSeconds: number;
  maxAttempts: number;
  now: () => number;
}

export const DEFAULT_OPTIONS: Omit<RelayerOptions, 'owner' | 'source' | 'allow' | 'feeFloor'> = {
  txTimeoutSeconds: 60,
  leaseSeconds: 30,
  pollSeconds: 5,
  backoffBaseSeconds: 2,
  backoffMaxSeconds: 300,
  maxAttempts: 5,
  now: () => Math.floor(Date.now() / 1000),
};

function rejection(error: string | undefined): string {
  if (!error) return '';
  try {
    return xdr.TransactionResult.fromXDR(error, 'base64').result.type;
  } catch {
    return /^[A-Za-z]{1,40}$/.test(error) ? error : '';
  }
}

export function requestHash(request: InvocationRequest): string {
  const canonical = JSON.stringify([request.contract, request.fn, request.args, request.auth]);
  return createHash('sha256').update(canonical).digest('hex');
}

function rowToJob(row: Record<string, unknown>): RelayJob {
  return {
    operationId: row.operation_id as string,
    request: row.request as InvocationRequest,
    state: row.state as JobState,
    attempt: Number(row.attempt),
    txHash: (row.tx_hash as string | null) ?? null,
    maxTime: row.max_time === null || row.max_time === undefined ? null : Number(row.max_time),
    lastError: (row.last_error as string | null) ?? null,
    caller: row.caller_kind ? { kind: row.caller_kind as RelayCaller['kind'], id: row.caller_id as string, account: (row.caller_account as string | null) ?? null } : null,
  };
}

export class Relayer {
  private submittedSequence: bigint | null = null;

  constructor(
    private readonly db: Pool,
    private readonly rpc: RpcPool,
    private readonly factory: TxFactory,
    private readonly alerts: AlertSink,
    private readonly opts: RelayerOptions,
  ) {}

  validate(request: InvocationRequest, caller: RelayCaller | null = null): void {
    const allowed = this.opts.allow[request.contract];
    if (!allowed || !allowed.includes(request.fn)) {
      throw new RelayRejected(`not allowlisted: ${request.fn} on ${request.contract}`);
    }
    if (!Array.isArray(request.args) || !Array.isArray(request.auth) || request.auth.length === 0) {
      throw new RelayRejected('request needs arguments and at least one signed authorization');
    }
    const rule = this.opts.bound?.[request.fn];
    if (rule && (!caller || !rule(request, caller))) throw new RelayRejected(`caller may not relay ${request.fn}`);
  }

  async submit(operationId: string, request: InvocationRequest, caller: RelayCaller | null = null): Promise<RelayJob> {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(operationId)) throw new RelayRejected('invalid operation id');
    this.validate(request, caller);
    const hash = requestHash(request);
    const existing = await this.db.query('SELECT * FROM relay_jobs WHERE operation_id = $1', [operationId]);
    if (!existing.rows[0] && caller && this.opts.quotaPerHour) {
      const { rows } = await this.db.query(
        'SELECT count(*)::int AS n FROM relay_jobs WHERE caller_kind = $1 AND caller_id = $2 AND created_at > to_timestamp($3)',
        [caller.kind, caller.id, this.opts.now() - 3600],
      );
      if (rows[0].n >= this.opts.quotaPerHour[caller.kind]) throw new RelayRejected('quota exceeded');
    }
    await this.db.query(
      `INSERT INTO relay_jobs (operation_id, request_hash, request, state, next_run_at, created_at, updated_at, caller_kind, caller_id, caller_account)
       VALUES ($1, $2, $3, 'queued', to_timestamp($4), to_timestamp($4), to_timestamp($4), $5, $6, $7) ON CONFLICT (operation_id) DO NOTHING`,
      [operationId, hash, JSON.stringify(request), this.opts.now(), caller?.kind ?? null, caller?.id ?? null, caller?.account ?? null],
    );
    const { rows } = await this.db.query('SELECT * FROM relay_jobs WHERE operation_id = $1', [operationId]);
    const row = rows[0]!;
    if (row.request_hash !== hash) throw new RelayRejected('operation id already used for a different request');
    if ((row.caller_kind ?? null) !== (caller?.kind ?? null) || (row.caller_id ?? null) !== (caller?.id ?? null)) throw new RelayRejected('operation id already used by another caller');
    return rowToJob(row);
  }

  async job(operationId: string): Promise<RelayJob | undefined> {
    const { rows } = await this.db.query('SELECT * FROM relay_jobs WHERE operation_id = $1', [operationId]);
    return rows[0] ? rowToJob(rows[0]) : undefined;
  }

  async queueDepth(): Promise<number> {
    const { rows } = await this.db.query("SELECT count(*)::int AS n FROM relay_jobs WHERE state IN ('queued', 'submitted')");
    return rows[0].n;
  }

  private async claim(): Promise<RelayJob | undefined> {
    const { rows } = await this.db.query(
      `UPDATE relay_jobs SET lease_owner = $1, lease_until = to_timestamp($2), updated_at = to_timestamp($3)
       WHERE operation_id = (
         SELECT operation_id FROM relay_jobs
         WHERE state IN ('queued', 'submitted') AND next_run_at <= to_timestamp($3)
           AND (lease_until IS NULL OR lease_until < to_timestamp($3))
         ORDER BY next_run_at FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING *`,
      [this.opts.owner, this.opts.now() + this.opts.leaseSeconds, this.opts.now()],
    );
    return rows[0] ? rowToJob(rows[0]) : undefined;
  }

  private async update(operationId: string, fields: Record<string, unknown>, client?: PoolClient): Promise<void> {
    const keys = Object.keys(fields);
    const sets = keys.map((k, i) => `${k} = $${i + 3}`).join(', ');
    await (client ?? this.db).query(
      `UPDATE relay_jobs SET ${sets}, lease_owner = NULL, lease_until = NULL, updated_at = to_timestamp($2) WHERE operation_id = $1`,
      [operationId, this.opts.now(), ...keys.map((k) => fields[k])],
    );
  }

  private later(seconds: number): Date {
    return new Date((this.opts.now() + seconds) * 1000);
  }

  private backoff(attempt: number): number {
    const base = Math.min(this.opts.backoffMaxSeconds, this.opts.backoffBaseSeconds * 2 ** attempt);
    return Math.ceil(base / 2 + Math.random() * (base / 2));
  }

  private serial: Promise<unknown> = Promise.resolve();

  workOnce(): Promise<boolean> {
    const run = this.serial.then(() => this.step());
    this.serial = run.catch(() => undefined);
    return run;
  }

  private async step(): Promise<boolean> {
    const job = await this.claim();
    if (!job) return false;
    if (job.state === 'queued') await this.build(job);
    else await this.reconcile(job);
    return true;
  }

  async drain(limit = 100): Promise<number> {
    let n = 0;
    while (n < limit && (await this.workOnce())) n += 1;
    return n;
  }

  private async build(job: RelayJob): Promise<void> {
    try {
      this.validate(job.request, job.caller);
    } catch (error) {
      if (!(error instanceof RelayRejected)) throw error;
      await this.update(job.operationId, { state: 'failed', last_error: 'request no longer allowlisted' });
      return;
    }
    if (job.attempt >= this.opts.maxAttempts) {
      await this.update(job.operationId, { state: 'failed', last_error: 'gave up after the maximum number of attempts' });
      await this.alerts.fire({ rule: 'relayer_gave_up', severity: 'page', summary: 'A relay job exhausted its attempts', metrics: { attempts: job.attempt }, at: this.opts.now() });
      return;
    }
    const [balRes, seqRes, ledgerRes, prevRes] = await Promise.allSettled([
      this.rpc.call((r) => r.balance(this.opts.source)),
      this.rpc.call((r) => r.sequence(this.opts.source)),
      this.rpc.call((r) => r.latestLedger()),
      this.db.query('SELECT max(max_time) AS m FROM relay_attempts WHERE operation_id = $1', [job.operationId]),
    ]);
    if (balRes.status === 'rejected') {
      await this.alerts.fire({ rule: 'relayer_rpc_down', severity: 'page', summary: 'No RPC provider answered the relayer', metrics: {}, at: this.opts.now() });
      await this.update(job.operationId, { next_run_at: this.later(this.backoff(job.attempt)), last_error: 'RPC unavailable' });
      return;
    }
    const balance = balRes.value;
    if (balance < this.opts.feeFloor) {
      await this.alerts.fire({
        rule: 'relayer_fee_low',
        severity: 'page',
        summary: 'Relayer fee balance is below the floor; new submissions are paused',
        metrics: { balance_stroops: balance.toString(), floor_stroops: this.opts.feeFloor.toString() },
        at: this.opts.now(),
      });
      await this.update(job.operationId, { next_run_at: this.later(this.backoff(job.attempt)), last_error: 'fee balance below floor' });
      return;
    }
    let signed;
    let maxTime: number;
    let base = 0n;
    try {
      if (seqRes.status === 'rejected') throw seqRes.reason;
      if (ledgerRes.status === 'rejected') throw ledgerRes.reason;
      if (prevRes.status === 'rejected') throw prevRes.reason;
      const current = seqRes.value;
      const ledger = ledgerRes.value;
      const previous = prevRes.value;
      const fetched = BigInt(current);
      base = this.submittedSequence !== null && this.submittedSequence > fetched ? this.submittedSequence : fetched;
      const sequence = base.toString();
      maxTime = Math.max(Math.max(ledger.closeTime, this.opts.now()) + this.opts.txTimeoutSeconds, Number(previous.rows[0]?.m ?? 0) + 1);
      const built = this.factory.build(job.request, this.opts.source, sequence, maxTime);
      const sim = await this.rpc.call((r) => r.simulate(built.xdr));
      if (!sim.ok || !sim.assembledXdr) {
        const invalidProof = /#3506\b|\bInvalidProof\b/.test(sim.error ?? '');
        const found = /Error\(Contract, #(\d{1,5})\)/.exec(sim.error ?? '');
        await this.update(job.operationId, {
          state: 'failed',
          last_error: invalidProof ? 'simulation failed: InvalidProof' : 'simulation failed',
          error_code: found ? Number(found[1]) : null,
        });
        return;
      }
      signed = await this.factory.sign(sim.assembledXdr, built.xdr);
    } catch {
      await this.update(job.operationId, { next_run_at: this.later(this.backoff(job.attempt)), last_error: 'transaction could not be prepared' });
      return;
    }

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO relay_attempts (operation_id, attempt, tx_hash, max_time, submitted_by) VALUES ($1, $2, $3, $4, $5)',
        [job.operationId, job.attempt + 1, signed.hash, maxTime, this.opts.owner],
      );
      await this.update(
        job.operationId,
        { state: 'submitted', attempt: job.attempt + 1, tx_hash: signed.hash, max_time: maxTime, last_error: null, next_run_at: this.later(this.opts.pollSeconds) },
        client,
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    try {
      const sent = await this.rpc.call((r) => r.send(signed.xdr));
      if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') {
        this.submittedSequence = null;
        await this.db.query('UPDATE relay_attempts SET send_error = $3 WHERE operation_id = $1 AND attempt = $2', [job.operationId, job.attempt + 1, `${sent.status} ${rejection(sent.error)}`.trim()]);
        await this.update(job.operationId, {
          state: 'queued', tx_hash: null, max_time: null, next_run_at: this.later(this.backoff(job.attempt + 1)),
          last_error: `send: ${sent.status} ${rejection(sent.error)}`.trim(),
        });
      } else {
        this.submittedSequence = base + 1n;
      }
    } catch {
      await this.db.query('UPDATE relay_jobs SET last_error = $2 WHERE operation_id = $1', [job.operationId, 'send outcome unknown']);
    }
  }

  private async reconcile(job: RelayJob): Promise<void> {
    const hash = job.txHash!;
    const seen = await this.rpc.lookupEverywhere(hash);
    if (seen.status === 'SUCCESS') {
      await this.update(job.operationId, { state: 'confirmed', last_error: null });
      return;
    }
    if (seen.status === 'FAILED') {
      await this.update(job.operationId, { state: 'failed', last_error: 'transaction failed on-chain' });
      return;
    }
    let closeTime = 0;
    try {
      closeTime = (await this.rpc.call((r) => r.latestLedger())).closeTime;
    } catch {
      closeTime = 0;
    }
    const expired = job.maxTime !== null && closeTime > job.maxTime;
    if (expired && seen.answered >= Math.min(2, this.rpc.providers.length)) {
      this.submittedSequence = null;
      await this.update(job.operationId, { state: 'queued', tx_hash: null, max_time: null, next_run_at: this.later(this.backoff(job.attempt)), last_error: `attempt ${job.attempt} expired unseen` });
      return;
    }
    await this.update(job.operationId, { next_run_at: this.later(this.opts.pollSeconds) });
  }
}
