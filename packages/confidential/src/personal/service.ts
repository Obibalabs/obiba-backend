import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Address, StrKey, xdr } from '@stellar/stellar-sdk';
import type { Pool, PoolClient } from 'pg';
import type { Relayer } from '../relayer';
import type { InvocationRequest } from '../soroban';
import { BusinessError, suspicious } from '../business/errors';
import { SHIELD_SUBJECT } from '../custody/testnet-keystore';
import type { LiveDirectory, VerifiedCaller } from '../business/identity';
import type { PersonalChain } from './chain';
import { TEST_MONEY_UNITS, TESTNET_PASSPHRASE } from './faucet';
import { verifyRequestAmount } from './request-proof';
import type { PendingLedger, PendingListItem, PendingState } from './pending';
import type { RequestLedger } from './requests';
import { InvalidPayment, checkMerge, checkRegister, checkTransfer, checkWithdraw } from './validate';
import type { WithdrawalLedger } from './withdrawals';

export const DEPOSIT_COUNTERPARTY = ':deposit';

export type PersonalState = 'awaiting_registration' | 'provisioning' | 'registering' | 'active' | 'failed';

export interface PersonalOptions {
  token: string;
  passphrase: string;
  groupId: number;
  now: () => number;
  allowanceLedgers: number;
  maxAttempts: number;
  eventLimit: number;
  pendingSeconds: number;
  pendingRemindSeconds: number;
  pendingMaxOpen: number;
  pendingMaxMismatches: number;
  pendingRecoverySeconds: number;
  pendingSenderGraceSeconds: number;
  pendingSenderRemindSeconds: number;
  onActivated?: (uid: string) => Promise<void>;
}

export const PERSONAL_DEFAULTS = {
  allowanceLedgers: 17_280,
  maxAttempts: 8,
  eventLimit: 500,
  pendingSeconds: 7 * 86_400,
  pendingRemindSeconds: 3 * 86_400,
  pendingMaxOpen: 20,
  pendingMaxMismatches: 3,
  pendingRecoverySeconds: 3_600,
  pendingSenderGraceSeconds: 3 * 86_400,
  pendingSenderRemindSeconds: 86_400,
};

export interface PendingView {
  paymentId: string;
  state: PendingState;
  expiresAt: number;
}

export interface PendingClaimView {
  status: 'CLAIMED' | 'NEEDS_SETUP';
  paymentId: string;
  state: PendingState;
}

export interface PendingTargetView {
  paymentId: string;
  state: PendingState;
  units: string;
  expiresAt: number;
  recipient: { account: string; viewingKey: string; auditorKey: string } | null;
}

export interface TestMoneyView {
  state: 'queued' | 'sending' | 'sent' | 'failed';
  units: string;
  txHash: string | null;
}

export interface PrivateAccountView {
  state: PersonalState;
  account: string;
  auditorId: number;
}

export interface WalletEvent {
  id: string;
  ledger: number;
  topics: string[];
  value: string;
  txHash: string;
  closedAt: number;
  counterparty: string | null;
}

export interface WalletView extends PrivateAccountView {
  latestLedger: number;
  spendingKey: string | null;
  viewingKey: string | null;
  spendable: string | null;
  receiving: string | null;
  auditorKey: string | null;
  events: WalletEvent[];
  hasMore: boolean;
}

export interface RecipientView {
  handle: string;
  displayName: string;
  ready: boolean;
  account: string | null;
  viewingKey: string | null;
  auditorKey: string | null;
}

export interface PaymentView {
  operationId: string;
  kind: 'transfer' | 'merge' | 'withdraw';
  state: 'queued' | 'submitted' | 'confirmed' | 'failed';
  txHash: string | null;
  requestId: string | null;
}

export type WithdrawalReconcileOutcome = 'pending' | 'completed' | 'failed' | 'recovery';

export interface KeyBackupView {
  credentialId: string;
  account: string;
  wrappedSecret: string;
  iv: string;
  updatedAt: number;
}

const KEY = /^[0-9a-f]{128}$/;
const CREDENTIAL_ID = /^[A-Za-z0-9_-]{8,256}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const EMPTY = '0'.repeat(128);
const CLIENT_ID = /^[A-Za-z0-9_-]{16,64}$/;
const HANDLE = /^[a-z0-9_.]{1,40}$/;
const REQUEST_ID = /^[0-9a-f]{32}$/;
const REQUEST_UNIT_SCALE = 10n;
const CURSOR = /^(\d{1,12}):([0-9A-Za-z-]{1,64})$/;
const PENDING_ID = /^[0-9a-f]{32}$/;
const CLAIM_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UNITS = /^[1-9]\d{0,12}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const pendingClosed = () => new BusinessError('PENDING_CLOSED', 'This payment is no longer waiting');
const notReady = () => new BusinessError('NOT_READY', 'Your private balance is not ready yet');

function normalizeHandle(raw: string): string {
  const handle = raw.trim().replace(/^@/, '').toLowerCase();
  if (!HANDLE.test(handle)) throw new BusinessError('NOT_FOUND', 'No Obiba account has that tag');
  return handle;
}

function operationId(prefix: string, uid: string, clientId: string): string {
  return `${prefix}-${createHash('sha256').update(`${uid}:${clientId}`).digest('hex').slice(0, 40)}`;
}

function addressTopic(account: string): string {
  return new Address(account).toScVal().toXDR('base64');
}

function topicAddress(topic: string): string | null {
  try {
    const value = xdr.ScVal.fromXDR(topic, 'base64');
    return value.type === 'scvAddress' ? Address.fromScVal(value).toString() : null;
  } catch {
    return null;
  }
}

function withdrawalError(lastError: string | null): { code: string; message: string } {
  if (lastError && /InvalidProof|simulation failed/i.test(lastError)) {
    return { code: 'withdrawal_rejected', message: 'The withdrawal could not be verified on-chain. Your confidential balance was not changed.' };
  }
  return { code: 'withdrawal_failed', message: 'The transfer did not go through. Your confidential balance was not changed.' };
}

export class PersonalAccounts {
  constructor(
    private readonly db: Pool,
    private readonly directory: LiveDirectory,
    private readonly chain: PersonalChain,
    private readonly relayer: Relayer,
    private readonly opts: PersonalOptions,
    private readonly requests: RequestLedger | null = null,
    private readonly pending: PendingLedger | null = null,
    private readonly withdrawals: WithdrawalLedger | null = null,
  ) {}

  async requestTestMoney(caller: VerifiedCaller): Promise<TestMoneyView> {
    if (this.opts.passphrase !== TESTNET_PASSPHRASE) throw new BusinessError('UNAVAILABLE', 'Test money is only available on testnet');
    const base = await this.view(caller);
    if (!base || base.state !== 'active') throw notReady();
    const day = new Date(this.opts.now() * 1000).toISOString().slice(0, 10);
    await this.db.query(
      `INSERT INTO test_money_requests (id, uid, account, units, day, state, created_at) VALUES ($1, $2, $3, $4, $5, 'queued', to_timestamp($6))
       ON CONFLICT (uid, day) DO UPDATE SET state = 'queued', account = EXCLUDED.account, envelope = NULL, tx_hash = NULL, sent_at = NULL WHERE test_money_requests.state = 'failed'`,
      [randomUUID(), caller.uid, base.account, TEST_MONEY_UNITS.toString(), day, this.opts.now()],
    );
    const { rows } = await this.db.query('SELECT state, units, tx_hash FROM test_money_requests WHERE uid = $1 AND day = $2', [caller.uid, day]);
    return { state: rows[0].state, units: String(rows[0].units), txHash: rows[0].tx_hash ?? null };
  }

  async view(caller: VerifiedCaller): Promise<PrivateAccountView | null> {
    const { rows } = await this.db.query('SELECT state, account, auditor_id FROM personal_accounts WHERE uid = $1', [caller.uid]);
    return rows[0] ? { state: rows[0].state, account: rows[0].account, auditorId: Number(rows[0].auditor_id) } : null;
  }

  async keyBackups(caller: VerifiedCaller): Promise<KeyBackupView[]> {
    const base = await this.view(caller);
    if (!base) return [];
    const { rows } = await this.db.query(
      'SELECT credential_id, account, wrapped_secret, iv, extract(epoch from updated_at) AS updated_at FROM personal_key_backups WHERE uid = $1 AND account = $2 ORDER BY updated_at DESC',
      [caller.uid, base.account],
    );
    return rows.map((r) => ({
      credentialId: r.credential_id as string,
      account: r.account as string,
      wrappedSecret: r.wrapped_secret as string,
      iv: r.iv as string,
      updatedAt: Math.floor(Number(r.updated_at)),
    }));
  }

  async saveKeyBackup(
    caller: VerifiedCaller,
    input: { credentialId: string; account: string; wrappedSecret: string; iv: string },
  ): Promise<boolean> {
    if (!CREDENTIAL_ID.test(input.credentialId)) throw suspicious(4210);
    if (!StrKey.isValidEd25519PublicKey(input.account)) throw suspicious(4211);
    if (!BASE64.test(input.wrappedSecret) || !BASE64.test(input.iv)) throw suspicious(4212);
    const wrappedLen = Buffer.from(input.wrappedSecret, 'base64').length;
    const ivLen = Buffer.from(input.iv, 'base64').length;
    if (wrappedLen < 48 || wrappedLen > 256 || ivLen !== 12) throw suspicious(4212);
    const base = await this.view(caller);
    if (!base) throw notReady();
    if (base.account !== input.account) throw suspicious(4211);
    const now = this.opts.now();
    await this.db.query(
      `INSERT INTO personal_key_backups (uid, credential_id, account, wrapped_secret, iv, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, to_timestamp($6), to_timestamp($6))
       ON CONFLICT (uid, credential_id) DO UPDATE
       SET account = EXCLUDED.account, wrapped_secret = EXCLUDED.wrapped_secret, iv = EXCLUDED.iv, updated_at = EXCLUDED.updated_at`,
      [caller.uid, input.credentialId, input.account, input.wrappedSecret, input.iv, now],
    );
    return true;
  }

  async setup(caller: VerifiedCaller, input: { account: string; spendingKey: string; viewingKey: string }): Promise<PrivateAccountView & { latestLedger: number }> {
    if (!StrKey.isValidEd25519PublicKey(input.account) || !KEY.test(input.spendingKey) || !KEY.test(input.viewingKey)) throw suspicious(4201);
    const profile = await this.directory.profile(caller.uid);
    if (!profile || !profile.active) throw suspicious(4202);
    const view = await this.tx(async (c) => {
      const existing = await c.query('SELECT state, account, spending_key, viewing_key, auditor_id, failure FROM personal_accounts WHERE uid = $1 FOR UPDATE', [caller.uid]);
      const row = existing.rows[0];
      if (row) {
        if (row.account !== input.account || row.spending_key !== input.spendingKey || row.viewing_key !== input.viewingKey) {
          throw new BusinessError('ALREADY_SET_UP', 'Your private balance is set up on another device');
        }
        if (row.state === 'failed' && row.failure !== 'auditor') {
          const now = this.opts.now();
          await c.query(
            `UPDATE personal_accounts
                SET state = 'awaiting_registration',
                    attempts = 0,
                    failure = NULL,
                    register_request = NULL,
                    register_operation = NULL,
                    next_run_at = to_timestamp($2),
                    updated_at = to_timestamp($2)
              WHERE uid = $1`,
            [caller.uid, now],
          );
          return { state: 'awaiting_registration' as const, account: row.account as string, auditorId: Number(row.auditor_id) };
        }
        return { state: row.state as PersonalState, account: row.account as string, auditorId: Number(row.auditor_id) };
      }
      const taken = await c.query('SELECT 1 FROM personal_accounts WHERE account = $1 OR spending_key = $2 OR viewing_key = $3', [input.account, input.spendingKey, input.viewingKey]);
      if (taken.rows[0]) throw suspicious(4203);
      const now = this.opts.now();
      const key = await c.query(
        `UPDATE auditor_key_pool SET uid = $1, assigned_at = to_timestamp($2)
          WHERE auditor_id = (SELECT auditor_id FROM auditor_key_pool WHERE uid IS NULL ORDER BY auditor_id FOR UPDATE SKIP LOCKED LIMIT 1)
          RETURNING auditor_id`,
        [caller.uid, now],
      );
      if (!key.rows[0]) throw new BusinessError('UNAVAILABLE', 'Private balances are not available right now');
      const auditorId = Number(key.rows[0].auditor_id);
      await c.query(
        `INSERT INTO personal_accounts (uid, account, spending_key, viewing_key, auditor_id, state, next_run_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'awaiting_registration', to_timestamp($6), to_timestamp($6), to_timestamp($6))`,
        [caller.uid, input.account, input.spendingKey, input.viewingKey, auditorId, now],
      );
      return { state: 'awaiting_registration' as const, account: input.account, auditorId };
    });
    return { ...view, latestLedger: await this.chain.latestLedger() };
  }

  async register(caller: VerifiedCaller, request: InvocationRequest): Promise<PrivateAccountView> {
    const latestLedger = await this.chain.latestLedger();
    return this.tx(async (c) => {
      const { rows } = await c.query('SELECT * FROM personal_accounts WHERE uid = $1 FOR UPDATE', [caller.uid]);
      const row = rows[0];
      if (!row) throw notReady();
      const view = { state: row.state as PersonalState, account: row.account as string, auditorId: Number(row.auditor_id) };
      const retryableFailed = row.state === 'failed' && row.failure !== 'auditor';
      if (row.state !== 'awaiting_registration' && !retryableFailed) return view;
      this.validated(() => checkRegister(request, {
        token: this.opts.token, account: row.account, auditorId: Number(row.auditor_id),
        spendingKey: row.spending_key, viewingKey: row.viewing_key, latestLedger, passphrase: this.opts.passphrase,
      }));
      const now = this.opts.now();
      await c.query(
        `UPDATE personal_accounts
            SET state = 'provisioning',
                register_request = $2,
                register_operation = NULL,
                attempts = 0,
                failure = NULL,
                registered_at = to_timestamp($3),
                next_run_at = CASE
                  WHEN prepared_at IS NULL AND next_run_at > to_timestamp($3)
                    THEN LEAST(next_run_at, to_timestamp($3 + 30))
                  ELSE to_timestamp($3)
                END,
                updated_at = to_timestamp($3)
          WHERE uid = $1`,
        [caller.uid, JSON.stringify(request), now],
      );
      return { ...view, state: 'provisioning' as const };
    });
  }

  async provision(limit = 5): Promise<number> {
    const now = this.opts.now();
    const { rows } = await this.db.query(
      `UPDATE personal_accounts SET next_run_at = to_timestamp($2 + 30), updated_at = to_timestamp($2)
        WHERE uid IN (SELECT uid FROM personal_accounts
                       WHERE (state IN ('provisioning', 'registering') OR (state = 'awaiting_registration' AND prepared_at IS NULL))
                         AND next_run_at <= to_timestamp($2)
                       ORDER BY next_run_at FOR UPDATE SKIP LOCKED LIMIT $1)
        RETURNING uid, account, state, auditor_id, register_request, register_operation, attempts, extract(epoch from prepared_at) AS prepared_at`,
      [limit, now],
    );
    for (const row of rows) {
      try {
        await this.step(row);
      } catch {
        const attempts = Number(row.attempts) + 1;
        const failed = attempts >= this.opts.maxAttempts;
        await this.db.query(
          `UPDATE personal_accounts SET attempts = $2, state = CASE WHEN $3 THEN 'failed' ELSE state END, failure = CASE WHEN $3 THEN 'provisioning' ELSE failure END,
                  next_run_at = to_timestamp($4), updated_at = to_timestamp($5) WHERE uid = $1`,
          [row.uid, attempts, failed, this.opts.now() + Math.min(60, 2 * 2 ** attempts), this.opts.now()],
        );
      }
    }
    return rows.length;
  }

  private async prepare(row: Record<string, any>): Promise<boolean> {
    const account: string = row.account;
    const auditorId = Number(row.auditor_id);
    const [exists, bound] = await Promise.all([this.chain.accountExists(account), this.chain.auditorAccount(auditorId)]);
    if (bound !== null && bound !== account) {
      await this.mark(row.uid, 'failed', 'auditor');
      return false;
    }
    let point: string | null = null;
    if (bound === null) {
      const { rows } = await this.db.query('SELECT point FROM auditor_key_pool WHERE auditor_id = $1 AND uid = $2', [auditorId, row.uid]);
      if (!rows[0]) {
        await this.mark(row.uid, 'failed', 'auditor');
        return false;
      }
      point = rows[0].point;
    }
    await Promise.all([
      exists ? null : this.chain.createAccount(account),
      point === null ? null : this.chain.bindAuditorKey(auditorId, point, account),
    ]);
    await this.allowIfNeeded(account, auditorId);
    await this.db.query('UPDATE personal_accounts SET prepared_at = to_timestamp($2) WHERE uid = $1', [row.uid, this.opts.now()]);
    return true;
  }

  private async allowIfNeeded(account: string, auditorId: number): Promise<void> {
    if ((await this.chain.membershipPending(account)) || (await this.chain.confidentialAccount(account))) return;
    await this.chain.allowRegistration(account, auditorId, this.opts.groupId, (await this.chain.latestLedger()) + this.opts.allowanceLedgers, randomBytes(32));
  }

  private async step(row: Record<string, any>): Promise<void> {
    const account: string = row.account;
    const auditorId = Number(row.auditor_id);
    if (row.state === 'registering') {
      const job = await this.relayer.job(row.register_operation);
      if (job?.state === 'confirmed') return this.mark(row.uid, 'active', null);
      if (job?.state === 'failed') return this.mark(row.uid, 'failed', 'registration');
      await this.db.query('UPDATE personal_accounts SET next_run_at = to_timestamp($2) WHERE uid = $1', [row.uid, this.opts.now() + 1]);
      return;
    }
    const preparedAt = row.prepared_at === null ? null : Number(row.prepared_at);
    let state: PersonalState = row.state;
    let registerRequest = row.register_request as InvocationRequest | null;
    if (preparedAt === null) {
      if (!(await this.prepare(row))) return;
      const latest = await this.db.query<{ state: PersonalState; register_request: InvocationRequest | null }>(
        'SELECT state, register_request FROM personal_accounts WHERE uid = $1',
        [row.uid],
      );
      if (latest.rows[0]) {
        state = latest.rows[0].state;
        registerRequest = latest.rows[0].register_request;
      }
    } else if (this.opts.now() - preparedAt > this.opts.allowanceLedgers * 4) {
      await this.allowIfNeeded(account, auditorId);
    }
    if (state !== 'provisioning' || !registerRequest) return;
    const onChain = await this.chain.confidentialAccount(account).catch(() => null);
    if (onChain && onChain.auditorId === auditorId) {
      return this.mark(row.uid, 'active', null);
    }
    const baseOpId = operationId('pr', row.uid, account);
    const prior = await this.relayer.job(baseOpId);
    if (prior?.state === 'confirmed') {
      return this.mark(row.uid, 'active', null);
    }
    const opId =
      prior?.state === 'failed'
        ? operationId('pr', row.uid, `${account}:${createHash('sha256').update(JSON.stringify(registerRequest)).digest('hex').slice(0, 16)}`)
        : baseOpId;
    await this.relayer.submit(opId, registerRequest, { kind: 'user', id: row.uid, account });
    await this.db.query(
      "UPDATE personal_accounts SET state = 'registering', register_operation = $2, next_run_at = to_timestamp($3), updated_at = to_timestamp($3) WHERE uid = $1",
      [row.uid, opId, this.opts.now() + 1],
    );
  }

  private async mark(uid: string, state: PersonalState, failure: string | null): Promise<void> {
    await this.db.query(
      "UPDATE personal_accounts SET state = $2, failure = $3, updated_at = to_timestamp($4), active_at = CASE WHEN $2 = 'active' THEN to_timestamp($4) ELSE active_at END WHERE uid = $1",
      [uid, state, failure, this.opts.now()],
    );
    if (state === 'active') {
      if (this.pending) await this.pending.promote(uid, this.opts.now());
      if (this.opts.onActivated) await this.opts.onActivated(uid).catch(() => undefined);
    }
  }

  async wallet(caller: VerifiedCaller, after: string | null = null): Promise<WalletView | null> {
    const from = after === null ? null : CURSOR.exec(after);
    if (after !== null && !from) throw suspicious(4206);
    const base = await this.view(caller);
    if (!base) return null;
    if (base.state !== 'active') {
      const stored = await this.db.query<{ spending_key: string; viewing_key: string }>('SELECT spending_key, viewing_key FROM personal_accounts WHERE uid = $1', [caller.uid]);
      return {
        ...base,
        latestLedger: await this.chain.latestLedger(),
        spendingKey: stored.rows[0]?.spending_key ?? null,
        viewingKey: stored.rows[0]?.viewing_key ?? null,
        spendable: null,
        receiving: null,
        auditorKey: null,
        events: [],
        hasMore: false,
      };
    }
    const [latestLedger, chain, auditorKey] = await Promise.all([
      this.chain.latestLedger(), this.chain.confidentialAccount(base.account), this.chain.auditorKey(base.auditorId),
    ]);
    if (!chain || chain.auditorId !== base.auditorId) throw new BusinessError('UNAVAILABLE', 'Your private balance could not be loaded');
    const { rows } = await this.db.query(
      `SELECT id, ledger, topics, value, tx_hash, closed_at FROM chain_events
        WHERE contract = $1 AND (topics @> jsonb_build_array($2::text) OR id IN (SELECT event_id FROM chain_event_parties WHERE account = $6))
          AND ($4::bigint IS NULL OR (ledger, id) > ($4::bigint, $5::text))
        ORDER BY ledger, id LIMIT $3`,
      [this.opts.token, addressTopic(base.account), this.opts.eventLimit + 1, from ? Number(from[1]) : null, from ? from[2] : null, base.account],
    );
    const hasMore = rows.length > this.opts.eventLimit;
    if (hasMore) rows.pop();
    const others = new Set<string>();
    for (const r of rows) for (const t of r.topics as string[]) {
      const a = topicAddress(t);
      if (a && a !== base.account) others.add(a);
    }
    const handles = await this.handles([...others]);
    const deposits = await this.depositSources([...others]);
    const depositHashes = [...new Set(rows.filter((r) => (r.topics as string[]).some((t) => {
      const a = topicAddress(t);
      return Boolean(a && a !== base.account && deposits.has(a));
    })).map((r) => r.tx_hash as string))];
    const creditTags = await this.shieldCreditTags(caller.uid, depositHashes);
    return {
      ...base, latestLedger, auditorKey, spendingKey: chain.spendingKey, viewingKey: chain.viewingKey, spendable: chain.spendable, receiving: chain.receiving,
      hasMore,
      events: rows.map((r) => {
        const other = (r.topics as string[]).map(topicAddress).find((a) => a && a !== base.account) ?? null;
        const counterparty = other ? (deposits.has(other) ? (creditTags.get(r.tx_hash) ?? DEPOSIT_COUNTERPARTY) : handles.get(other) ?? null) : null;
        return { id: r.id, ledger: Number(r.ledger), topics: r.topics, value: r.value, txHash: r.tx_hash, closedAt: Number(r.closed_at), counterparty };
      }),
    };
  }

  private async shieldCreditTags(uid: string, txHashes: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (txHashes.length === 0) return out;
    const { rows } = await this.db.query<{ tx_hash: string; kind: string; deposit_id: string }>(
      `SELECT b.tx_hash, c.kind, c.deposit_id::text AS deposit_id
         FROM shield_credits c
         JOIN shield_batches b ON b.id = c.batch_id
        WHERE to_regclass('shield_credits') IS NOT NULL
          AND to_regclass('shield_batches') IS NOT NULL
          AND c.uid = $1
          AND b.tx_hash = ANY($2::text[])`,
      [uid, txHashes],
    ).catch((error: { code?: string }) => {
      if (error.code === '42P01') return { rows: [] as Array<{ tx_hash: string; kind: string; deposit_id: string }> };
      throw error;
    });
    for (const r of rows) {
      if (r.kind === 'payroll') out.set(r.tx_hash, `:payroll:${r.deposit_id}`);
      else if (r.kind === 'move' && !out.has(r.tx_hash)) out.set(r.tx_hash, `:move:${r.deposit_id}`);
    }
    return out;
  }

  private async depositSources(accounts: string[]): Promise<Set<string>> {
    if (accounts.length === 0) return new Set();
    const { rows } = await this.db.query<{ account: string }>(
      "SELECT account FROM testnet_custody_keys WHERE to_regclass('testnet_custody_keys') IS NOT NULL AND subject = $1 AND account = ANY($2)",
      [SHIELD_SUBJECT, accounts],
    ).catch((error: { code?: string }) => {
      if (error.code === '42P01') return { rows: [] as Array<{ account: string }> };
      throw error;
    });
    return new Set(rows.map((r) => r.account));
  }

  private async handles(accounts: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (accounts.length === 0) return out;
    const { rows } = await this.db.query("SELECT uid, account FROM personal_accounts WHERE account = ANY($1) AND state = 'active'", [accounts]);
    for (const r of rows) {
      const profile = await this.directory.profile(r.uid);
      if (profile?.active && profile.handle) out.set(r.account, profile.handle);
    }
    return out;
  }

  async recipient(caller: VerifiedCaller, rawHandle: string): Promise<RecipientView> {
    const profile = await this.directory.resolveHandle(normalizeHandle(rawHandle));
    if (!profile || !profile.active || !profile.handle) throw new BusinessError('NOT_FOUND', 'No Obiba account has that tag');
    if (profile.uid === caller.uid) throw new BusinessError('SELF', 'You cannot pay yourself');
    const view = { handle: profile.handle, displayName: profile.displayName };
    const ready = await this.readiness(profile.uid);
    if (!ready) return { ...view, ready: false, account: null, viewingKey: null, auditorKey: null };
    return { ...view, ready: true, ...ready };
  }

  private async readiness(uid: string): Promise<{ account: string; viewingKey: string; auditorKey: string } | null> {
    const { rows } = await this.db.query("SELECT account, auditor_id FROM personal_accounts WHERE uid = $1 AND state = 'active'", [uid]);
    if (!rows[0]) return null;
    const [chain, auditorKey] = await Promise.all([this.chain.confidentialAccount(rows[0].account), this.chain.auditorKey(Number(rows[0].auditor_id))]);
    if (!chain || !auditorKey || chain.auditorId !== Number(rows[0].auditor_id)) return null;
    return { account: rows[0].account, viewingKey: chain.viewingKey, auditorKey };
  }

  async createPending(caller: VerifiedCaller, clientId: string, rawTo: string, units: string): Promise<PendingView> {
    const ledger = this.pendingLedger();
    if (!CLIENT_ID.test(clientId)) throw suspicious(4204);
    if (!UNITS.test(units)) throw new BusinessError('INVALID_AMOUNT', 'Enter a valid amount');
    await this.active(caller);
    const to = rawTo.trim();
    let recipientUid: string | null = null;
    let recipientEmail: string | null = null;
    if (to.includes('@') && !to.startsWith('@')) {
      if (!EMAIL.test(to)) throw new BusinessError('NOT_FOUND', 'Enter a valid email address');
      recipientEmail = to.toLowerCase();
      if (caller.email && recipientEmail === caller.email.trim().toLowerCase()) throw new BusinessError('SELF', 'You cannot pay yourself');
    } else {
      const profile = await this.directory.resolveHandle(normalizeHandle(to));
      if (!profile || !profile.active || !profile.handle) throw new BusinessError('NOT_FOUND', 'No Obiba account has that tag');
      if (profile.uid === caller.uid) throw new BusinessError('SELF', 'You cannot pay yourself');
      if (await this.readiness(profile.uid)) throw new BusinessError('RECIPIENT_READY', 'This person can receive it now. Send it directly');
      recipientUid = profile.uid;
    }
    try {
      const out = await ledger.create({
        paymentId: randomBytes(16).toString('hex'),
        senderUid: caller.uid,
        clientId,
        recipientUid,
        recipientEmail,
        units,
        token: randomBytes(32).toString('base64url'),
        ttlSeconds: this.opts.pendingSeconds,
        maxOpen: this.opts.pendingMaxOpen,
        now: this.opts.now(),
      });
      return { paymentId: out.paymentId, state: out.state, expiresAt: out.expiresAt };
    } catch (error) {
      const message = (error as { message?: string }).message;
      if (message === 'PENDING_LIMIT') throw new BusinessError('PENDING_LIMIT', 'Too many payments are waiting. Cancel one first');
      if (message === 'PENDING_CONFLICT') throw suspicious(4204);
      throw error;
    }
  }

  async claimPending(caller: VerifiedCaller, input: { token?: string | null; paymentId?: string | null }): Promise<PendingClaimView> {
    const ledger = this.pendingLedger();
    const token = input.token ?? null;
    const paymentId = input.paymentId ?? null;
    if ((token === null) === (paymentId === null)) throw suspicious(4211);
    if (token !== null && !CLAIM_TOKEN.test(token)) throw new BusinessError('INVALID_CLAIM', 'This link is no longer valid');
    if (paymentId !== null && !PENDING_ID.test(paymentId)) throw new BusinessError('INVALID_CLAIM', 'This link is no longer valid');
    const ready = await this.readiness(caller.uid);
    const out = await ledger.claim({
      token,
      paymentId,
      callerUid: caller.uid,
      callerEmail: caller.email,
      callerEmailVerified: caller.emailVerified,
      recipientAccount: ready?.account ?? null,
      maxMismatches: this.opts.pendingMaxMismatches,
      senderGraceSeconds: this.opts.pendingSenderGraceSeconds,
      now: this.opts.now(),
    });
    if (out.status === 'MISMATCH') throw suspicious(4211);
    if (out.status === 'EXPIRED') throw new BusinessError('PENDING_EXPIRED', 'This payment has expired');
    if (out.status === 'CLOSED') throw pendingClosed();
    if (out.status === 'INVALID') throw new BusinessError('INVALID_CLAIM', 'This link is no longer valid');
    return { status: out.status, paymentId: out.paymentId!, state: out.state! };
  }

  async pendingTarget(caller: VerifiedCaller, paymentId: string): Promise<PendingTargetView> {
    const ledger = this.pendingLedger();
    if (!PENDING_ID.test(paymentId)) throw new BusinessError('NOT_FOUND', 'Payment not found');
    const t = await ledger.target(paymentId, caller.uid);
    if (!t) throw new BusinessError('NOT_FOUND', 'Payment not found');
    const base = { paymentId, state: t.state, units: t.units, expiresAt: t.expiresAt };
    if (t.state !== 'READY_FOR_SETTLEMENT' || !t.recipientUid) return { ...base, recipient: null };
    const ready = await this.readiness(t.recipientUid);
    if (!ready || ready.account !== t.recipientAccount) return { ...base, recipient: null };
    return { ...base, recipient: ready };
  }

  async settlePending(caller: VerifiedCaller, paymentId: string, request: InvocationRequest, amountProof: string): Promise<PaymentView> {
    const ledger = this.pendingLedger();
    if (!PENDING_ID.test(paymentId)) throw new BusinessError('NOT_FOUND', 'Payment not found');
    const [sender, t, latestLedger] = await Promise.all([this.active(caller), ledger.target(paymentId, caller.uid), this.chain.latestLedger()]);
    if (!t) throw new BusinessError('NOT_FOUND', 'Payment not found');
    const clientId = `pending-${paymentId}`;
    const opId = operationId('pt', caller.uid, clientId);
    if (t.operationId === opId) {
      const existing = await this.payment(caller, opId);
      if (existing) return existing;
    }
    if (t.state !== 'READY_FOR_SETTLEMENT' || !t.recipientUid) throw new BusinessError('NOT_READY', 'This payment cannot be sent yet');
    const ready = await this.readiness(t.recipientUid);
    const to = ready && ready.account === t.recipientAccount ? ready.account : null;
    if (!to) {
      await ledger.begin(paymentId, caller.uid, opId, null, '0'.repeat(128), this.opts.now());
      throw new BusinessError('RECIPIENT_NOT_READY', 'This person cannot receive private payments yet');
    }
    const commitment = this.validated(() => checkTransfer(request, { token: this.opts.token, account: sender, to, latestLedger, passphrase: this.opts.passphrase }));
    const ctx = { passphrase: this.opts.passphrase, token: this.opts.token, from: sender, to, requestId: paymentId };
    if (!amountProof || !verifyRequestAmount(ctx, commitment, BigInt(t.units) * REQUEST_UNIT_SCALE, amountProof)) throw suspicious(4209);
    const begun = await ledger.begin(paymentId, caller.uid, opId, to, commitment, this.opts.now());
    if (begun === 'EXPIRED') throw new BusinessError('PENDING_EXPIRED', 'This payment has expired');
    if (begun === 'RECIPIENT_NOT_READY') throw new BusinessError('RECIPIENT_NOT_READY', 'This person cannot receive private payments yet');
    if (begun === 'DUPLICATE') throw suspicious(4209);
    if (begun !== 'OK') throw pendingClosed();
    try {
      return await this.relay(caller, clientId, 'transfer', sender, t.recipientUid, request, null);
    } catch (error) {
      if (!(await this.relayer.job(opId))) await ledger.finish(opId, 'FAILED', null, 'relay_rejected', this.opts.now());
      throw error;
    }
  }

  async cancelPending(caller: VerifiedCaller, paymentId: string): Promise<PendingState> {
    const ledger = this.pendingLedger();
    if (!PENDING_ID.test(paymentId)) throw new BusinessError('NOT_FOUND', 'Payment not found');
    const out = await ledger.cancel(paymentId, caller.uid, this.opts.now());
    if (out === 'NOT_FOUND') throw new BusinessError('NOT_FOUND', 'Payment not found');
    if (out === 'SETTLING') throw new BusinessError('PENDING_SETTLING', 'This payment is already being sent');
    return out as PendingState;
  }

  async pendingPayments(caller: VerifiedCaller): Promise<PendingListItem[]> {
    return this.pendingLedger().list(caller.uid);
  }

  async sweepPending(limit = 20): Promise<number> {
    if (!this.pending) return 0;
    const now = this.opts.now();
    let n = 0;
    for (const row of await this.pending.sweep(now, this.opts.pendingRemindSeconds, this.opts.pendingSenderRemindSeconds, limit)) {
      if (row.action === 'REMIND' && (await this.pending.remind(row.paymentId, randomBytes(32).toString('base64url'), now))) n++;
      if (row.action === 'EXPIRED' || row.action === 'REMIND_SENDER') n++;
    }
    for (const row of await this.pending.processing(limit)) {
      const job = await this.relayer.job(row.operationId);
      if (job?.state === 'confirmed') {
        await this.pending.finish(row.operationId, 'COMPLETED', job.txHash, 'settlement_confirmed', now);
        n++;
      } else if (job?.state === 'failed') {
        await this.pending.finish(row.operationId, 'FAILED', null, 'transfer_failed', now);
        n++;
      } else if (row.state === 'SETTLEMENT_PROCESSING' && now - row.updatedAt >= this.opts.pendingRecoverySeconds) {
        await this.pending.finish(row.operationId, 'RECOVERY_REQUIRED', null, job ? 'settlement_unconfirmed' : 'relay_job_missing', now);
        n++;
      }
    }
    return n;
  }

  private pendingLedger(): PendingLedger {
    if (!this.pending) throw new BusinessError('UNAVAILABLE', 'This is not available right now');
    return this.pending;
  }

  async send(caller: VerifiedCaller, clientId: string, handle: string, request: InvocationRequest, requestId: string | null = null, requestProof: string | null = null): Promise<PaymentView> {
    if (!CLIENT_ID.test(clientId)) throw suspicious(4204);
    if (requestId !== null && (!REQUEST_ID.test(requestId) || !this.requests)) throw suspicious(4207);
    const [sender, profile, latestLedger] = await Promise.all([this.active(caller), this.directory.resolveHandle(normalizeHandle(handle)), this.chain.latestLedger()]);
    if (!profile || !profile.active || !profile.handle) throw new BusinessError('NOT_FOUND', 'No Obiba account has that tag');
    if (profile.uid === caller.uid) throw new BusinessError('SELF', 'You cannot pay yourself');
    const { rows } = await this.db.query("SELECT account FROM personal_accounts WHERE uid = $1 AND state = 'active'", [profile.uid]);
    if (!rows[0]) throw new BusinessError('RECIPIENT_NOT_READY', 'This person cannot receive private payments yet');
    const to: string = rows[0].account;
    const commitment = this.validated(() => checkTransfer(request, { token: this.opts.token, account: sender, to, latestLedger, passphrase: this.opts.passphrase }));
    const opId = operationId('pt', caller.uid, clientId);
    const prior = await this.db.query('SELECT request_id, request_closed_at FROM personal_payments WHERE operation_id = $1', [opId]);
    if (prior.rows[0] && prior.rows[0].request_id !== requestId) throw suspicious(4207);
    if (prior.rows[0]?.request_closed_at && !(await this.relayer.job(opId))) throw new BusinessError('RETRY', 'Nothing was sent. Try again');
    if (requestId === null || prior.rows[0]) return this.relay(caller, clientId, 'transfer', sender, profile.uid, request, requestId);
    const terms = await this.requests!.terms(requestId, caller.uid);
    if (!terms) throw new BusinessError('REQUEST_CLOSED', 'This request can no longer be paid');
    if (terms.requesterUid !== profile.uid) throw suspicious(4207);
    const ctx = { passphrase: this.opts.passphrase, token: this.opts.token, from: sender, to, requestId };
    if (!requestProof || !verifyRequestAmount(ctx, commitment, BigInt(terms.units) * REQUEST_UNIT_SCALE, requestProof)) throw suspicious(4209);
    const claimed = await this.requests!.begin({ requestId, payerUid: caller.uid, operationId: opId, requesterUid: terms.requesterUid, units: terms.units, commitment });
    if (!claimed) throw new BusinessError('REQUEST_CLOSED', 'This request can no longer be paid');
    try {
      return await this.relay(caller, clientId, 'transfer', sender, profile.uid, request, requestId);
    } catch (error) {
      if (!(await this.relayer.job(opId))) {
        await this.requests!.fail(opId);
        await this.db.query('UPDATE personal_payments SET request_closed_at = to_timestamp($2) WHERE operation_id = $1', [opId, this.opts.now()]);
      }
      throw error;
    }
  }

  async merge(caller: VerifiedCaller, clientId: string, request: InvocationRequest): Promise<PaymentView> {
    if (!CLIENT_ID.test(clientId)) throw suspicious(4204);
    const account = await this.active(caller);
    const pending = await this.db.query(
      `SELECT p.operation_id FROM personal_payments p JOIN relay_jobs j ON j.operation_id = p.operation_id
        WHERE p.sender_uid = $1 AND p.kind = 'merge' AND j.state IN ('queued', 'submitted') ORDER BY p.created_at LIMIT 1`,
      [caller.uid],
    );
    if (pending.rows[0] && pending.rows[0].operation_id !== operationId('pm', caller.uid, clientId)) {
      const existing = await this.payment(caller, pending.rows[0].operation_id);
      if (existing) return existing;
    }
    const [latestLedger, chain] = await Promise.all([this.chain.latestLedger(), this.chain.confidentialAccount(account)]);
    if (chain && chain.receiving === EMPTY) throw new BusinessError('NOTHING_TO_MERGE', 'Nothing to move');
    this.validated(() => checkMerge(request, { token: this.opts.token, account, latestLedger, passphrase: this.opts.passphrase }));
    return this.relay(caller, clientId, 'merge', account, null, request, null);
  }

  async payment(caller: VerifiedCaller, opId: string): Promise<PaymentView | null> {
    const { rows } = await this.db.query('SELECT kind, request_id FROM personal_payments WHERE operation_id = $1 AND sender_uid = $2', [opId, caller.uid]);
    if (!rows[0]) return null;
    const job = await this.relayer.job(opId);
    if (!job) return null;
    return { operationId: opId, kind: rows[0].kind, state: job.state, txHash: job.txHash, requestId: rows[0].request_id };
  }

  async settleRequests(limit = 20): Promise<number> {
    if (!this.requests) return 0;
    const { rows } = await this.db.query(
      `SELECT p.operation_id, j.state FROM personal_payments p JOIN relay_jobs j ON j.operation_id = p.operation_id
        WHERE p.request_id IS NOT NULL AND p.request_closed_at IS NULL AND j.state IN ('confirmed', 'failed')
        ORDER BY p.created_at LIMIT $1`,
      [limit],
    );
    for (const r of rows) {
      if (r.state === 'confirmed') await this.requests.settle(r.operation_id);
      else await this.requests.fail(r.operation_id);
      await this.db.query('UPDATE personal_payments SET request_closed_at = to_timestamp($2) WHERE operation_id = $1', [r.operation_id, this.opts.now()]);
    }
    return rows.length;
  }

  withdrawalOperationId(uid: string, transferId: string): string {
    return operationId('pw', uid, transferId);
  }

  async validateWithdrawal(caller: VerifiedCaller, to: string, units: bigint, request: InvocationRequest): Promise<string> {
    if (!StrKey.isValidEd25519PublicKey(to) || units <= 0n) throw suspicious(4214);
    const [account, latestLedger] = await Promise.all([this.active(caller), this.chain.latestLedger()]);
    this.validated(() => checkWithdraw(request, { token: this.opts.token, account, to, units, latestLedger, passphrase: this.opts.passphrase }));
    return account;
  }

  async submitWithdrawal(caller: VerifiedCaller, transferId: string, to: string, units: bigint, request: InvocationRequest): Promise<PaymentView> {
    if (!CLIENT_ID.test(transferId)) throw suspicious(4214);
    const account = await this.validateWithdrawal(caller, to, units, request);
    return this.relay(caller, transferId, 'withdraw', account, null, request, null);
  }

  async hasRelayJob(opId: string): Promise<boolean> {
    return Boolean(await this.relayer.job(opId));
  }

  async failWithdrawal(transferId: string, reason: string, message: string | null = null): Promise<string> {
    if (!this.withdrawals) return 'NOT_FOUND';
    return this.withdrawals.fail(transferId, reason, message);
  }

  async reconcileWithdrawal(transferId: string, opId: string): Promise<WithdrawalReconcileOutcome> {
    if (!this.withdrawals) return 'pending';
    const job = await this.relayer.job(opId);
    if (!job) return 'pending';
    if (job.state === 'confirmed' && job.txHash) {
      const outcome = await this.withdrawals.complete(transferId, job.txHash);
      if (outcome === 'OK') return 'completed';
      if (outcome === 'RECOVERY_REQUIRED') return 'recovery';
      return 'pending';
    }
    if (job.state === 'failed') {
      const err = withdrawalError(job.lastError);
      await this.withdrawals.fail(transferId, err.code, err.message);
      return 'failed';
    }
    return 'pending';
  }

  async settleWithdrawals(limit = 20): Promise<number> {
    if (!this.withdrawals) return 0;
    const now = this.opts.now();
    const rows = await this.withdrawals.open(limit);
    let settled = 0;
    for (const row of rows) {
      const job = await this.relayer.job(row.relayOperationId);
      if (job?.state === 'confirmed' && job.txHash) {
        const outcome = await this.withdrawals.complete(row.transferId, job.txHash);
        if (outcome === 'OK' || outcome === 'RECOVERY_REQUIRED') settled++;
      } else if (job?.state === 'failed') {
        const err = withdrawalError(job.lastError);
        const outcome = await this.withdrawals.fail(row.transferId, err.code, err.message);
        if (outcome === 'OK') settled++;
      } else if (!job && now - row.updatedAt >= 60) {
        const outcome = await this.withdrawals.fail(row.transferId, 'submission_interrupted', 'The transfer was interrupted before submission. Your confidential balance was not changed.');
        if (outcome === 'OK') settled++;
      }
    }
    return settled;
  }

  private async relay(caller: VerifiedCaller, clientId: string, kind: 'transfer' | 'merge' | 'withdraw', account: string, recipientUid: string | null, request: InvocationRequest, requestId: string | null): Promise<PaymentView> {
    const prefix = kind === 'transfer' ? 'pt' : kind === 'merge' ? 'pm' : 'pw';
    const opId = operationId(prefix, caller.uid, clientId);
    await this.db.query(
      `INSERT INTO personal_payments (operation_id, sender_uid, client_id, kind, recipient_uid, request_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7)) ON CONFLICT (operation_id) DO NOTHING`,
      [opId, caller.uid, clientId, kind, recipientUid, requestId, this.opts.now()],
    );
    const job = await this.relayer.submit(opId, request, { kind: 'user', id: caller.uid, account });
    return { operationId: opId, kind, state: job.state, txHash: job.txHash, requestId };
  }

  private async active(caller: VerifiedCaller): Promise<string> {
    const { rows } = await this.db.query("SELECT account FROM personal_accounts WHERE uid = $1 AND state = 'active'", [caller.uid]);
    if (!rows[0]) throw notReady();
    return rows[0].account;
  }

  private validated<T>(check: () => T): T {
    try {
      return check();
    } catch (error) {
      if (error instanceof InvalidPayment) throw suspicious(4205);
      throw error;
    }
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }
}

export async function importAuditorKeys(db: Pool, keys: Array<{ auditorId: number; point: string }>): Promise<number> {
  let added = 0;
  for (const k of keys) {
    if (!Number.isInteger(k.auditorId) || !KEY.test(k.point)) throw new Error('invalid auditor key');
    const r = await db.query('INSERT INTO auditor_key_pool (auditor_id, point) VALUES ($1, $2) ON CONFLICT DO NOTHING', [k.auditorId, k.point]);
    added += r.rowCount ?? 0;
  }
  return added;
}
