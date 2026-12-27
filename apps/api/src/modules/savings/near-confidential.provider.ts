import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withUserTx } from '@obiba/db';
import {
  EvmRpc,
  MAX_QUOTE_DEADLINE_EXTENSION_MS,
  MAX_WITHDRAWAL_AUTH_WINDOW_MS,
  ONECLICK_QUOTE_KEY,
  OneClickClient,
  OneClickError,
  SavingsError,
  buildConfidentialEarnDepositQuote,
  buildConfidentialEarnRedeemQuote,
  canTransitionSavingsOperation,
  checkExactInputAmounts,
  checkSignedQuote,
  computeWithdrawalAuthExpiry,
  createJsonRpcVaultClient,
  defaultEarnInstrument,
  deriveEd25519SignerId,
  findBnbConfidentialOrigin,
  validRefundAddress,
  validateRawEd25519MultiPayload,
  validateWithdrawalIntentPayload,
  valueEarnSharesAtPinnedBlock,
  verifyEd25519Signature,
  verifyEvmTransfer,
  type ConfidentialSavingsProvider,
  type QuoteRequest,
  type QuoteResponse,
  type SavingsAccountDescriptor,
  type SavingsAuthorizationChallenge,
  type SavingsAuthorizationInput,
  type SavingsBalance,
  type SavingsContext,
  type SavingsHistoryEntry,
  type SavingsOperationHandle,
  type SavingsOperationRequest,
  type SavingsOperationState,
  type SavingsPayoutRecipient,
  type SavingsPayoutRoute,
  type SavingsProviderCapabilities,
  type SavingsReconciliation,
  type VaultRpcClient,
} from '@obiba/intents';
import type { AppConfig } from '../../config';

export const NEAR_CONFIDENTIAL_EARN_PROVIDER_ID = 'near-confidential-earn';
export const NEAR_CONFIDENTIAL_DEVICE_FLOW = 'near-earn-ed25519-v1';
export const NEAR_CONFIDENTIAL_PAYOUT_RAIL = 'near_confidential_earn';
const PRODUCT_DECIMALS = 6;
const CHALLENGE_TTL_MS = 5 * 60_000;
const QUOTE_REQUEST_TTL_MS = 10 * 60_000;
const RESERVATION_TTL_MS = 2 * 60_000;
const DEADLINE_GRACE_MS = 10 * 60_000;
const LATE_DEPOSIT_WINDOW_MS = 7 * 24 * 60 * 60_000;
const MAX_KEY_COPIES = 20;
const OPEN_STATES: readonly SavingsOperationState[] = ['PREPARED', 'AWAITING_AUTHORIZATION', 'AUTHORIZED', 'SUBMITTED', 'SUBMISSION_UNKNOWN'];

const CAPABILITIES: SavingsProviderCapabilities = {
  supportsDeposits: true,
  supportsPrivateTransfers: false,
  supportsWithdrawals: true,
  supportsViewingKeyCustody: false,
  supportsViewingKeyRecovery: false,
  requiresDeviceAuthorization: true,
  serverObservableBalance: true,
  serverObservableHistory: true,
  supportsReconciliation: true,
};

export interface StoredEarnSigner {
  uid: string;
  publicKey: string;
  signerId: string;
  createdAt: string;
}

export interface StoredEarnKeyCopy {
  uid: string;
  copyId: string;
  kind: 'passkey' | 'kit';
  refId: string;
  wrappedKey: string;
  wrapIv: string;
  ephemeralPub: string | null;
  createdAt: string;
}

export interface StoredEarnOperation {
  id: string;
  uid: string;
  requestKey: string;
  verb: 'ADD' | 'WITHDRAW';
  state: SavingsOperationState;
  originKey: string;
  originAssetId: string;
  destinationAssetId: string;
  amountUnits: string;
  quotedOutUnits: string;
  minOutUnits: string;
  decimals: number;
  recipientAddress: string;
  refundAddress: string;
  depositAddress: string | null;
  depositMemo: string | null;
  signedQuoteJson: string;
  requestedDeadline: string;
  quoteDeadline: string;
  authExpiresAt: string | null;
  intentPayloadJson: string | null;
  intentHash: string | null;
  destinationTxHash: string | null;
  preBalanceShares: string | null;
  reason: string | null;
  occurredAt: string;
  updatedAt: string;
}

export interface EarnSession {
  signerId: string;
  accessToken: string;
  expiresAtMs: number;
}

export interface PendingChallenge {
  uid: string;
  publicKey: string;
  challenge: string;
  expiresAtMs: number;
}

export type InsertCopyOutcome = 'saved' | 'exists' | 'full';
export type RemoveCopyOutcome = 'deleted' | 'not_found' | 'last_copy' | 'unfinished';
export type ReserveOutcome =
  | { kind: 'created' }
  | { kind: 'existing'; op: StoredEarnOperation }
  | { kind: 'busy'; op: StoredEarnOperation }
  | { kind: 'backups_missing' };
export type OperationPatch = Partial<
  Pick<
    StoredEarnOperation,
    | 'state'
    | 'reason'
    | 'quotedOutUnits'
    | 'minOutUnits'
    | 'depositAddress'
    | 'depositMemo'
    | 'signedQuoteJson'
    | 'quoteDeadline'
    | 'authExpiresAt'
    | 'intentPayloadJson'
    | 'intentHash'
    | 'destinationTxHash'
    | 'preBalanceShares'
  >
> & { updatedAt: string };

const PATCH_COLUMNS: Record<keyof OperationPatch, string> = {
  state: 'state',
  reason: 'reason',
  quotedOutUnits: 'quoted_out_units',
  minOutUnits: 'min_out_units',
  depositAddress: 'deposit_address',
  depositMemo: 'deposit_memo',
  signedQuoteJson: 'signed_quote_json',
  quoteDeadline: 'quote_deadline',
  authExpiresAt: 'auth_expires_at',
  intentPayloadJson: 'intent_payload_json',
  intentHash: 'intent_hash',
  destinationTxHash: 'destination_tx_hash',
  preBalanceShares: 'pre_balance_shares',
  updatedAt: 'updated_at',
};

function isReservation(op: StoredEarnOperation): boolean {
  return op.signedQuoteJson === '';
}

function removingLastCopy(copies: readonly StoredEarnKeyCopy[], target: StoredEarnKeyCopy, activeKit: string | null): boolean {
  const rest = copies.filter((c) => c.copyId !== target.copyId && c.kind === target.kind);
  if (target.kind === 'passkey') return rest.length === 0;
  return activeKit !== null && target.refId === activeKit && !rest.some((c) => c.refId === activeKit);
}

function backupsReady(copies: readonly StoredEarnKeyCopy[], activeKit: string | null): boolean {
  return copies.some((c) => c.kind === 'passkey') && Boolean(activeKit && copies.some((c) => c.kind === 'kit' && c.refId === activeKit));
}

function depositArrived(op: StoredEarnOperation, all: readonly StoredEarnOperation[], shares: string): boolean {
  if (op.verb !== 'ADD' || op.state !== 'SUBMITTED' || op.preBalanceShares === null) return false;
  let required = BigInt(op.preBalanceShares) + BigInt(op.minOutUnits);
  for (const other of all) {
    if (other.id === op.id || other.state !== 'CONFIRMED' || Date.parse(other.occurredAt) < Date.parse(op.occurredAt)) continue;
    required += other.verb === 'ADD' ? BigInt(other.minOutUnits) : -BigInt(other.amountUnits);
  }
  return BigInt(shares) >= required;
}

export interface NearConfidentialEarnStore {
  getSigner(uid: string): Promise<StoredEarnSigner | null>;
  createSignerWithCopies(uid: string, signer: StoredEarnSigner, copies: readonly StoredEarnKeyCopy[]): Promise<boolean>;
  listKeyCopies(uid: string): Promise<StoredEarnKeyCopy[]>;
  insertKeyCopy(uid: string, copy: StoredEarnKeyCopy): Promise<InsertCopyOutcome>;
  removeKeyCopy(uid: string, copyId: string, emptyVerified: boolean): Promise<RemoveCopyOutcome>;
  getActiveRecoveryKitPublicKey(uid: string): Promise<string | null>;
  getOperation(uid: string, id: string): Promise<StoredEarnOperation | null>;
  findOperationByRequestKey(uid: string, requestKey: string): Promise<StoredEarnOperation | null>;
  reserveOperation(uid: string, op: StoredEarnOperation, options: { requireBackups: boolean; staleBefore: string }): Promise<ReserveOutcome>;
  updateOperation(uid: string, id: string, from: readonly SavingsOperationState[], patch: OperationPatch, reservationOnly?: boolean): Promise<StoredEarnOperation | null>;
  confirmDeposit(uid: string, id: string, shares: string, nowIso: string): Promise<StoredEarnOperation | null>;
  listOperations(uid: string, limit: number): Promise<StoredEarnOperation[]>;
  hasUnfinishedOperations(uid: string): Promise<boolean>;
}

function closesForNewRequest(
  op: StoredEarnOperation,
  staleBefore: string,
): { state: SavingsOperationState; reason: string } | null {
  if (isReservation(op)) return Date.parse(op.updatedAt) < Date.parse(staleBefore) ? { state: 'EXPIRED', reason: 'abandoned' } : null;
  if (op.state === 'AWAITING_AUTHORIZATION') return { state: 'SUPERSEDED', reason: 'replaced' };
  return null;
}

export class PostgresNearConfidentialEarnStore implements NearConfidentialEarnStore {
  constructor(private readonly pool: Pool) {}

  async getSigner(uid: string): Promise<StoredEarnSigner | null> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{ uid: string; public_key: string; signer_id: string; created_at: Date }>(
        'select uid, public_key, signer_id, created_at from ops.savings_earn_signers where uid = $1',
        [uid],
      );
      const row = rows[0];
      return row ? { uid: row.uid, publicKey: row.public_key, signerId: row.signer_id, createdAt: row.created_at.toISOString() } : null;
    });
  }

  async createSignerWithCopies(uid: string, signer: StoredEarnSigner, copies: readonly StoredEarnKeyCopy[]): Promise<boolean> {
    return withUserTx(this.pool, uid, async (c) => {
      const inserted = await c.query(
        'insert into ops.savings_earn_signers(uid, public_key, signer_id) values ($1, $2, $3) on conflict (uid) do nothing returning uid',
        [uid, signer.publicKey, signer.signerId],
      );
      if (inserted.rowCount === 0) return false;
      for (const copy of copies) {
        await c.query(
          `insert into ops.savings_earn_key_copies(uid, copy_id, kind, ref_id, wrapped_key, wrap_iv, ephemeral_pub)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [uid, copy.copyId, copy.kind, copy.refId, copy.wrappedKey, copy.wrapIv, copy.ephemeralPub],
        );
      }
      return true;
    });
  }

  async listKeyCopies(uid: string): Promise<StoredEarnKeyCopy[]> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{
        uid: string;
        copy_id: string;
        kind: 'passkey' | 'kit';
        ref_id: string;
        wrapped_key: string;
        wrap_iv: string;
        ephemeral_pub: string | null;
        created_at: Date;
      }>(
        'select uid, copy_id, kind, ref_id, wrapped_key, wrap_iv, ephemeral_pub, created_at from ops.savings_earn_key_copies where uid = $1 order by created_at asc',
        [uid],
      );
      return rows.map((r) => ({
        uid: r.uid,
        copyId: r.copy_id,
        kind: r.kind,
        refId: r.ref_id,
        wrappedKey: r.wrapped_key,
        wrapIv: r.wrap_iv,
        ephemeralPub: r.ephemeral_pub,
        createdAt: r.created_at.toISOString(),
      }));
    });
  }

  private async lockSigner(c: PoolClient, uid: string): Promise<void> {
    const { rowCount } = await c.query('select uid from ops.savings_earn_signers where uid = $1 for update', [uid]);
    if (!rowCount) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
  }

  private async copiesAndKit(c: PoolClient, uid: string): Promise<{ copies: StoredEarnKeyCopy[]; activeKit: string | null }> {
    const { rows } = await c.query<{ copy_id: string; kind: 'passkey' | 'kit'; ref_id: string }>(
      'select copy_id, kind, ref_id from ops.savings_earn_key_copies where uid = $1',
      [uid],
    );
    const kit = await c.query<{ public_key: string }>("select public_key from identity.recovery_kits where uid = $1 and status = 'active'", [uid]);
    return {
      copies: rows.map((r) => ({
        uid,
        copyId: r.copy_id,
        kind: r.kind,
        refId: r.ref_id,
        wrappedKey: '',
        wrapIv: '',
        ephemeralPub: null,
        createdAt: '',
      })),
      activeKit: kit.rows[0]?.public_key ?? null,
    };
  }

  async insertKeyCopy(uid: string, copy: StoredEarnKeyCopy): Promise<InsertCopyOutcome> {
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockSigner(c, uid);
      const { copies } = await this.copiesAndKit(c, uid);
      if (copies.some((k) => k.copyId === copy.copyId)) return 'exists';
      if (copies.length >= MAX_KEY_COPIES) return 'full';
      await c.query(
        `insert into ops.savings_earn_key_copies(uid, copy_id, kind, ref_id, wrapped_key, wrap_iv, ephemeral_pub)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [uid, copy.copyId, copy.kind, copy.refId, copy.wrappedKey, copy.wrapIv, copy.ephemeralPub],
      );
      return 'saved';
    });
  }

  async removeKeyCopy(uid: string, copyId: string, emptyVerified: boolean): Promise<RemoveCopyOutcome> {
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockSigner(c, uid);
      const { copies, activeKit } = await this.copiesAndKit(c, uid);
      const target = copies.find((k) => k.copyId === copyId);
      if (!target) return 'not_found';
      if (removingLastCopy(copies, target, activeKit)) {
        const open = await c.query('select 1 from ops.savings_earn_operations where uid = $1 and state = any($2) limit 1', [uid, OPEN_STATES]);
        if (open.rowCount) return 'unfinished';
        if (!emptyVerified) return 'last_copy';
      }
      await c.query('delete from ops.savings_earn_key_copies where uid = $1 and copy_id = $2', [uid, copyId]);
      return 'deleted';
    });
  }

  async getActiveRecoveryKitPublicKey(uid: string): Promise<string | null> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{ public_key: string }>(
        "select public_key from identity.recovery_kits where uid = $1 and status = 'active'",
        [uid],
      );
      return rows[0]?.public_key ?? null;
    });
  }

  private mapOp(r: Record<string, unknown>): StoredEarnOperation {
    const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : null);
    return {
      id: String(r.id),
      uid: String(r.uid),
      requestKey: String(r.request_key),
      verb: r.verb as 'ADD' | 'WITHDRAW',
      state: r.state as SavingsOperationState,
      originKey: String(r.origin_key),
      originAssetId: String(r.origin_asset_id),
      destinationAssetId: String(r.destination_asset_id),
      amountUnits: String(r.amount_units),
      quotedOutUnits: String(r.quoted_out_units),
      minOutUnits: String(r.min_out_units),
      decimals: Number(r.decimals),
      recipientAddress: String(r.recipient_address),
      refundAddress: String(r.refund_address),
      depositAddress: r.deposit_address ? String(r.deposit_address) : null,
      depositMemo: r.deposit_memo ? String(r.deposit_memo) : null,
      signedQuoteJson: String(r.signed_quote_json),
      requestedDeadline: iso(r.requested_deadline)!,
      quoteDeadline: iso(r.quote_deadline)!,
      authExpiresAt: iso(r.auth_expires_at),
      intentPayloadJson: r.intent_payload_json ? String(r.intent_payload_json) : null,
      intentHash: r.intent_hash ? String(r.intent_hash) : null,
      destinationTxHash: r.destination_tx_hash ? String(r.destination_tx_hash) : null,
      preBalanceShares: r.pre_balance_shares === null ? null : String(r.pre_balance_shares),
      reason: r.reason ? String(r.reason) : null,
      occurredAt: iso(r.occurred_at)!,
      updatedAt: iso(r.updated_at)!,
    };
  }

  async getOperation(uid: string, id: string): Promise<StoredEarnOperation | null> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<Record<string, unknown>>(
        'select * from ops.savings_earn_operations where uid = $1 and id = $2',
        [uid, id],
      );
      return rows[0] ? this.mapOp(rows[0]) : null;
    });
  }

  async findOperationByRequestKey(uid: string, requestKey: string): Promise<StoredEarnOperation | null> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<Record<string, unknown>>(
        'select * from ops.savings_earn_operations where uid = $1 and request_key = $2',
        [uid, requestKey],
      );
      return rows[0] ? this.mapOp(rows[0]) : null;
    });
  }

  async reserveOperation(
    uid: string,
    op: StoredEarnOperation,
    options: { requireBackups: boolean; staleBefore: string },
  ): Promise<ReserveOutcome> {
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockSigner(c, uid);
      const same = await c.query<Record<string, unknown>>('select * from ops.savings_earn_operations where uid = $1 and request_key = $2', [
        uid,
        op.requestKey,
      ]);
      if (same.rows[0]) return { kind: 'existing', op: this.mapOp(same.rows[0]) };
      if (options.requireBackups) {
        const { copies, activeKit } = await this.copiesAndKit(c, uid);
        if (!backupsReady(copies, activeKit)) return { kind: 'backups_missing' };
      }
      const open = await c.query<Record<string, unknown>>('select * from ops.savings_earn_operations where uid = $1 and state = any($2)', [
        uid,
        OPEN_STATES,
      ]);
      if (open.rows[0]) {
        const current = this.mapOp(open.rows[0]);
        const closes = closesForNewRequest(current, options.staleBefore);
        if (!closes) return { kind: 'busy', op: current };
        await c.query('update ops.savings_earn_operations set state = $3, reason = $4, updated_at = $5 where uid = $1 and id = $2', [
          uid,
          current.id,
          closes.state,
          closes.reason,
          op.updatedAt,
        ]);
      }
      await c.query(
        `insert into ops.savings_earn_operations(
          id, uid, request_key, verb, state, origin_key, origin_asset_id, destination_asset_id,
          amount_units, quoted_out_units, min_out_units, decimals, recipient_address, refund_address,
          signed_quote_json, requested_deadline, quote_deadline, occurred_at, updated_at
        ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
        [
          op.id,
          uid,
          op.requestKey,
          op.verb,
          op.state,
          op.originKey,
          op.originAssetId,
          op.destinationAssetId,
          op.amountUnits,
          op.quotedOutUnits,
          op.minOutUnits,
          op.decimals,
          op.recipientAddress,
          op.refundAddress,
          op.signedQuoteJson,
          op.requestedDeadline,
          op.quoteDeadline,
          op.occurredAt,
          op.updatedAt,
        ],
      );
      return { kind: 'created' };
    });
  }

  async updateOperation(
    uid: string,
    id: string,
    from: readonly SavingsOperationState[],
    patch: OperationPatch,
    reservationOnly = false,
  ): Promise<StoredEarnOperation | null> {
    const keys = (Object.keys(patch) as Array<keyof OperationPatch>).filter((k) => patch[k] !== undefined);
    const sets = keys.map((k, i) => `${PATCH_COLUMNS[k]} = $${i + 4}`).join(', ');
    try {
      return await withUserTx(this.pool, uid, async (c) => {
        const { rows } = await c.query<Record<string, unknown>>(
          `update ops.savings_earn_operations set ${sets}
            where uid = $1 and id = $2 and state = any($3)${reservationOnly ? " and signed_quote_json = ''" : ''}
            returning *`,
          [uid, id, from, ...keys.map((k) => patch[k])],
        );
        return rows[0] ? this.mapOp(rows[0]) : null;
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') return null;
      throw err;
    }
  }

  async confirmDeposit(uid: string, id: string, shares: string, nowIso: string): Promise<StoredEarnOperation | null> {
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockSigner(c, uid);
      const { rows } = await c.query<Record<string, unknown>>(
        `select * from ops.savings_earn_operations
          where uid = $1 and (id = $2 or (state = 'CONFIRMED' and occurred_at >= (
            select occurred_at from ops.savings_earn_operations where uid = $1 and id = $2)))`,
        [uid, id],
      );
      const all = rows.map((r) => this.mapOp(r));
      const op = all.find((o) => o.id === id);
      if (!op || !depositArrived(op, all, shares)) return null;
      const done = await c.query<Record<string, unknown>>(
        "update ops.savings_earn_operations set state = 'CONFIRMED', reason = null, updated_at = $3 where uid = $1 and id = $2 returning *",
        [uid, id, nowIso],
      );
      return this.mapOp(done.rows[0]!);
    });
  }

  async listOperations(uid: string, limit: number): Promise<StoredEarnOperation[]> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<Record<string, unknown>>(
        "select * from ops.savings_earn_operations where uid = $1 and signed_quote_json <> '' order by occurred_at desc limit $2",
        [uid, Math.max(1, limit)],
      );
      return rows.map((r) => this.mapOp(r));
    });
  }

  async hasUnfinishedOperations(uid: string): Promise<boolean> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{ exists: boolean }>(
        `select exists(
          select 1 from ops.savings_earn_operations
           where uid = $1 and state in ('PREPARED', 'AWAITING_AUTHORIZATION', 'AUTHORIZED', 'SUBMITTED', 'SUBMISSION_UNKNOWN')
        ) as exists`,
        [uid],
      );
      return Boolean(rows[0]?.exists);
    });
  }
}

export class InMemoryNearConfidentialEarnStore implements NearConfidentialEarnStore {
  private readonly signers = new Map<string, StoredEarnSigner>();
  private readonly copies = new Map<string, Map<string, StoredEarnKeyCopy>>();
  private readonly ops = new Map<string, StoredEarnOperation>();
  private readonly kits = new Map<string, string | null>();

  setActiveRecoveryKit(uid: string, kitPublicKey: string | null): void {
    this.kits.set(uid, kitPublicKey);
  }

  async getSigner(uid: string): Promise<StoredEarnSigner | null> {
    return this.signers.get(uid) ?? null;
  }

  async createSignerWithCopies(uid: string, signer: StoredEarnSigner, copies: readonly StoredEarnKeyCopy[]): Promise<boolean> {
    if (this.signers.has(uid)) return false;
    this.signers.set(uid, signer);
    const map = new Map<string, StoredEarnKeyCopy>();
    for (const copy of copies) map.set(copy.copyId, copy);
    this.copies.set(uid, map);
    return true;
  }

  async listKeyCopies(uid: string): Promise<StoredEarnKeyCopy[]> {
    return [...(this.copies.get(uid)?.values() ?? [])];
  }

  async insertKeyCopy(uid: string, copy: StoredEarnKeyCopy): Promise<InsertCopyOutcome> {
    const map = this.copies.get(uid) ?? new Map<string, StoredEarnKeyCopy>();
    if (map.has(copy.copyId)) return 'exists';
    if (map.size >= MAX_KEY_COPIES) return 'full';
    map.set(copy.copyId, copy);
    this.copies.set(uid, map);
    return 'saved';
  }

  async removeKeyCopy(uid: string, copyId: string, emptyVerified: boolean): Promise<RemoveCopyOutcome> {
    const map = this.copies.get(uid);
    const target = map?.get(copyId);
    if (!map || !target) return 'not_found';
    if (removingLastCopy([...map.values()], target, this.kits.get(uid) ?? null)) {
      if (this.openOperation(uid)) return 'unfinished';
      if (!emptyVerified) return 'last_copy';
    }
    map.delete(copyId);
    return 'deleted';
  }

  private openOperation(uid: string): StoredEarnOperation | null {
    return [...this.ops.values()].find((op) => op.uid === uid && OPEN_STATES.includes(op.state)) ?? null;
  }

  async getActiveRecoveryKitPublicKey(uid: string): Promise<string | null> {
    return this.kits.get(uid) ?? null;
  }

  async getOperation(uid: string, id: string): Promise<StoredEarnOperation | null> {
    const op = this.ops.get(id);
    return op && op.uid === uid ? { ...op } : null;
  }

  async findOperationByRequestKey(uid: string, requestKey: string): Promise<StoredEarnOperation | null> {
    for (const op of this.ops.values()) {
      if (op.uid === uid && op.requestKey === requestKey) return { ...op };
    }
    return null;
  }

  async reserveOperation(
    uid: string,
    op: StoredEarnOperation,
    options: { requireBackups: boolean; staleBefore: string },
  ): Promise<ReserveOutcome> {
    if (op.uid !== uid) throw new SavingsError('SCOPE_MISMATCH', 'operation owner mismatch');
    const same = [...this.ops.values()].find((o) => o.uid === uid && o.requestKey === op.requestKey);
    if (same) return { kind: 'existing', op: { ...same } };
    if (options.requireBackups && !backupsReady([...(this.copies.get(uid)?.values() ?? [])], this.kits.get(uid) ?? null)) {
      return { kind: 'backups_missing' };
    }
    const current = this.openOperation(uid);
    if (current) {
      const closes = closesForNewRequest(current, options.staleBefore);
      if (!closes) return { kind: 'busy', op: { ...current } };
      this.ops.set(current.id, { ...current, ...closes, updatedAt: op.updatedAt });
    }
    this.ops.set(op.id, { ...op });
    return { kind: 'created' };
  }

  async updateOperation(
    uid: string,
    id: string,
    from: readonly SavingsOperationState[],
    patch: OperationPatch,
    reservationOnly = false,
  ): Promise<StoredEarnOperation | null> {
    const op = this.ops.get(id);
    if (!op || op.uid !== uid || !from.includes(op.state) || (reservationOnly && !isReservation(op))) return null;
    const open = this.openOperation(uid);
    if (patch.state && OPEN_STATES.includes(patch.state) && open && open.id !== id) return null;
    const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const next = { ...op, ...defined };
    this.ops.set(id, next);
    return { ...next };
  }

  async confirmDeposit(uid: string, id: string, shares: string, nowIso: string): Promise<StoredEarnOperation | null> {
    const op = this.ops.get(id);
    if (!op || op.uid !== uid) return null;
    const all = [...this.ops.values()].filter((o) => o.uid === uid);
    if (!depositArrived(op, all, shares)) return null;
    const next: StoredEarnOperation = { ...op, state: 'CONFIRMED', reason: null, updatedAt: nowIso };
    this.ops.set(id, next);
    return { ...next };
  }

  async listOperations(uid: string, limit: number): Promise<StoredEarnOperation[]> {
    return [...this.ops.values()]
      .filter((op) => op.uid === uid && !isReservation(op))
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))
      .slice(0, Math.max(1, limit));
  }

  async hasUnfinishedOperations(uid: string): Promise<boolean> {
    return this.openOperation(uid) !== null;
  }
}

export type NearConfidentialClient = Pick<
  OneClickClient,
  'tokens' | 'quote' | 'status' | 'authenticate' | 'accountBalances' | 'generateIntent' | 'submitIntent'
>;

export type BscReceiptRpc = Pick<EvmRpc, 'call'>;

export type NearConfidentialEarnConfig = Pick<
  AppConfig,
  | 'NEAR_NETWORK'
  | 'ONECLICK_BASE_URL'
  | 'ONECLICK_API_KEY'
  | 'ONECLICK_QUOTE_PUBLIC_KEY'
  | 'ONECLICK_APP_FEE_BPS'
  | 'ONECLICK_FEE_RECIPIENT'
  | 'NEAR_CONFIDENTIAL_EARN_ENABLED'
  | 'BASE_RPC_PRIMARY_URL'
  | 'BASE_RPC_SECONDARY_URL'
  | 'BSC_RPC_URL'
>;

export interface EarnKeyCopyInput {
  copyId: string;
  kind: 'passkey' | 'kit';
  refId: string;
  wrappedKey: string;
  wrapIv: string;
  ephemeralPub?: string | null;
}

export interface RegisterSignerInput {
  publicKey: string;
  challenge: string;
  signature: string;
  passkeyCopy: EarnKeyCopyInput;
  kitCopy: EarnKeyCopyInput;
}

export type EarnKeyCopyAction = { action: 'save'; copy: EarnKeyCopyInput } | { action: 'delete'; copyId: string };

export interface EarnKeyCopyProof {
  challenge: string;
  signature: string;
}

export interface EarnDepositQuoteInput {
  originKey: string;
  amountUnits: string;
  refundAddress: string;
  dry: boolean;
  requestKey?: string | null;
}

export interface EarnDepositQuoteResult {
  operationId: string | null;
  originKey: string;
  amountIn: string;
  quotedOutUnits: string;
  minOutUnits: string;
  depositAddress: string | null;
  depositMemo: string | null;
  deadline: string;
  dry: boolean;
}

export interface EarnWithdrawalPrepareInput {
  destinationKey: string;
  shareAmountUnits: string;
  destinationAddress: string;
  requestKey: string;
}

export interface EarnWithdrawalPrepared {
  operationId: string;
  state: SavingsOperationState;
  destinationKey: string;
  destinationAddress: string;
  amountIn: string;
  quotedOutUnits: string;
  minOutUnits: string;
  authExpiresAt: string;
  quoteDeadline: string;
  intentStandard: 'raw_ed25519';
  intentPayload: string;
}

export interface EarnWithdrawalSubmitResult {
  operationId: string;
  state: SavingsOperationState;
  intentHash: string | null;
}

function assertPersonalScope(ctx: SavingsContext): void {
  if (ctx.scope !== 'PERSONAL' || ctx.businessId) {
    throw new SavingsError('SCOPE_UNSUPPORTED', 'business scope is not supported');
  }
}

function assertNonEmptyOpaque(value: string, label: string): void {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 4096) {
    throw new SavingsError('ACCOUNT_NOT_READY', `invalid ${label}`);
  }
}

function legalFrom(from: readonly SavingsOperationState[], to: SavingsOperationState): SavingsOperationState[] {
  return from.filter((state) => state === to || canTransitionSavingsOperation(state, to));
}

function copyDigest(input: EarnKeyCopyInput): string {
  return createHash('sha256')
    .update(JSON.stringify([input.copyId, input.kind, input.refId, input.wrappedKey, input.wrapIv, input.ephemeralPub ?? null]))
    .digest('hex');
}

function definiteRejection(err: unknown): boolean {
  return (
    err instanceof OneClickError &&
    (err.code === 'ROUTE_UNSUPPORTED' || err.code === 'RECIPIENT_INVALID' || err.code === 'AMOUNT_BELOW_MINIMUM') &&
    ![408, 409, 425].includes(err.httpStatus ?? 0)
  );
}

export class NearConfidentialEarnProvider implements ConfidentialSavingsProvider {
  readonly id = NEAR_CONFIDENTIAL_EARN_PROVIDER_ID;
  readonly chain = 'near';
  readonly maturity: SavingsAccountDescriptor['maturity'];
  readonly capabilities = CAPABILITIES;

  private readonly client: NearConfidentialClient;
  private readonly store: NearConfidentialEarnStore;
  private readonly baseRpcA: VaultRpcClient;
  private readonly baseRpcB: VaultRpcClient;
  private readonly bscRpc: BscReceiptRpc;
  private readonly now: () => number;
  private readonly sessions = new Map<string, EarnSession>();
  private readonly challenges = new Map<string, PendingChallenge>();
  private readonly copyChallenges = new Map<string, { challenge: string; expiresAtMs: number }>();

  constructor(
    private readonly config: NearConfidentialEarnConfig,
    pool: Pool,
    deps: {
      client?: NearConfidentialClient;
      store?: NearConfidentialEarnStore;
      baseRpcA?: VaultRpcClient;
      baseRpcB?: VaultRpcClient;
      bscRpc?: BscReceiptRpc;
      now?: () => number;
    } = {},
  ) {
    this.maturity = config.NEAR_NETWORK === 'mainnet' ? 'production_ready' : 'testnet_ready';
    this.client = deps.client ?? new OneClickClient(config.ONECLICK_BASE_URL, config.ONECLICK_API_KEY);
    this.store = deps.store ?? new PostgresNearConfidentialEarnStore(pool);
    this.baseRpcA = deps.baseRpcA ?? createJsonRpcVaultClient(config.BASE_RPC_PRIMARY_URL);
    this.baseRpcB = deps.baseRpcB ?? createJsonRpcVaultClient(config.BASE_RPC_SECONDARY_URL);
    this.bscRpc = deps.bscRpc ?? new EvmRpc(config.BSC_RPC_URL);
    this.now = deps.now ?? Date.now;
  }

  private get enabled(): boolean {
    return this.config.NEAR_CONFIDENTIAL_EARN_ENABLED;
  }

  private appFees(): Array<{ recipient: string; fee: number }> | undefined {
    if (this.config.ONECLICK_APP_FEE_BPS > 0 && this.config.ONECLICK_FEE_RECIPIENT) {
      return [{ recipient: this.config.ONECLICK_FEE_RECIPIENT, fee: this.config.ONECLICK_APP_FEE_BPS }];
    }
    return undefined;
  }

  private activeSession(uid: string): EarnSession | null {
    const s = this.sessions.get(uid);
    if (!s) return null;
    if (s.expiresAtMs <= this.now()) {
      this.sessions.delete(uid);
      return null;
    }
    return s;
  }

  private async fetchRawEarnShares(uid: string): Promise<{ ok: true; shares: string } | { ok: false; reason: 'needs_unlock' | 'balance_unavailable' }> {
    const session = this.activeSession(uid);
    if (!session) return { ok: false, reason: 'needs_unlock' };
    const gt = defaultEarnInstrument();
    try {
      const res = await this.client.accountBalances(session.accessToken, [gt.assetId]);
      const entry = res.balances.find((b) => b.tokenId === gt.assetId);
      const raw = entry?.available ?? '0';
      if (!/^\d+$/.test(raw)) return { ok: false, reason: 'balance_unavailable' };
      return { ok: true, shares: raw };
    } catch (err) {
      if (err instanceof OneClickError && err.code === 'SESSION_EXPIRED') {
        this.sessions.delete(uid);
        return { ok: false, reason: 'needs_unlock' };
      }
      return { ok: false, reason: 'balance_unavailable' };
    }
  }

  async describeAccount(ctx: SavingsContext): Promise<SavingsAccountDescriptor> {
    const gt = defaultEarnInstrument();
    if (ctx.scope !== 'PERSONAL' || ctx.businessId) {
      return {
        providerId: this.id,
        accountRef: null,
        accountAddress: null,
        status: 'ABSENT',
        scope: ctx.scope,
        chain: this.chain,
        network: this.config.NEAR_NETWORK,
        privacyMode: 'confidential',
        asset: { symbol: 'USDC', decimals: PRODUCT_DECIMALS, contract: gt.assetId, issuer: null },
        balanceSource: 'CUSTODY',
        balanceRole: 'PRODUCT_BALANCE',
        custody: 'DEVICE_KEYS',
        maturity: this.maturity,
        deviceFlow: NEAR_CONFIDENTIAL_DEVICE_FLOW,
        addableUnits: null,
        supportedVerbs: [],
        unavailableReason: 'unsupported_scope',
      };
    }
    const signer = await this.store.getSigner(ctx.uid);
    if (!this.enabled && !signer) {
      return {
        providerId: this.id,
        accountRef: null,
        accountAddress: null,
        status: 'ABSENT',
        scope: ctx.scope,
        chain: this.chain,
        network: this.config.NEAR_NETWORK,
        privacyMode: 'confidential',
        asset: { symbol: 'USDC', decimals: PRODUCT_DECIMALS, contract: gt.assetId, issuer: null },
        balanceSource: 'CUSTODY',
        balanceRole: 'PRODUCT_BALANCE',
        custody: 'DEVICE_KEYS',
        maturity: this.maturity,
        deviceFlow: NEAR_CONFIDENTIAL_DEVICE_FLOW,
        addableUnits: null,
        supportedVerbs: [],
        unavailableReason: 'disabled',
      };
    }
    if (!signer) {
      return {
        providerId: this.id,
        accountRef: null,
        accountAddress: null,
        status: 'NEEDS_DEVICE_SETUP',
        scope: ctx.scope,
        chain: this.chain,
        network: this.config.NEAR_NETWORK,
        privacyMode: 'confidential',
        asset: { symbol: 'USDC', decimals: PRODUCT_DECIMALS, contract: gt.assetId, issuer: null },
        balanceSource: 'CUSTODY',
        balanceRole: 'PRODUCT_BALANCE',
        custody: 'DEVICE_KEYS',
        maturity: this.maturity,
        deviceFlow: NEAR_CONFIDENTIAL_DEVICE_FLOW,
        addableUnits: null,
        supportedVerbs: [],
        unavailableReason: 'setup_required',
      };
    }
    const verbs: Array<'ADD' | 'WITHDRAW'> = this.enabled ? ['ADD', 'WITHDRAW'] : ['WITHDRAW'];
    return {
      providerId: this.id,
      accountRef: signer.signerId,
      accountAddress: signer.signerId,
      status: 'ACTIVE',
      scope: ctx.scope,
      chain: this.chain,
      network: this.config.NEAR_NETWORK,
      privacyMode: 'confidential',
      asset: { symbol: 'USDC', decimals: PRODUCT_DECIMALS, contract: gt.assetId, issuer: null },
      balanceSource: 'CUSTODY',
      balanceRole: 'PRODUCT_BALANCE',
      custody: 'DEVICE_KEYS',
      maturity: this.maturity,
      deviceFlow: NEAR_CONFIDENTIAL_DEVICE_FLOW,
      addableUnits: null,
      supportedVerbs: verbs,
      unavailableReason: null,
    };
  }

  async readBalance(ctx: SavingsContext, account: SavingsAccountDescriptor): Promise<SavingsBalance> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) {
      return {
        providerId: this.id,
        accountRef: account.accountRef,
        decimals: PRODUCT_DECIMALS,
        availableUnits: null,
        pendingUnits: null,
        confirmedUnits: null,
        unshieldedUnits: null,
        source: 'CUSTODY',
        role: 'PRODUCT_BALANCE',
        verifiedAt: null,
        stale: true,
        unavailableReason: 'setup_required',
        needsUnlock: false,
      };
    }
    const shareRes = await this.fetchRawEarnShares(ctx.uid);
    if (!shareRes.ok) {
      return {
        providerId: this.id,
        accountRef: signer.signerId,
        decimals: PRODUCT_DECIMALS,
        availableUnits: null,
        pendingUnits: null,
        confirmedUnits: null,
        unshieldedUnits: null,
        source: 'CUSTODY',
        role: 'PRODUCT_BALANCE',
        verifiedAt: null,
        stale: true,
        unavailableReason: shareRes.reason,
        needsUnlock: shareRes.reason === 'needs_unlock',
      };
    }
    const gt = defaultEarnInstrument();
    const valued = await valueEarnSharesAtPinnedBlock(shareRes.shares, gt, this.baseRpcA, this.baseRpcB);
    if (!valued) {
      return {
        providerId: this.id,
        accountRef: signer.signerId,
        decimals: PRODUCT_DECIMALS,
        availableUnits: null,
        pendingUnits: null,
        confirmedUnits: null,
        unshieldedUnits: null,
        source: 'CUSTODY',
        role: 'PRODUCT_BALANCE',
        verifiedAt: null,
        stale: true,
        unavailableReason: 'balance_unavailable',
        needsUnlock: false,
      };
    }
    return {
      providerId: this.id,
      accountRef: signer.signerId,
      decimals: PRODUCT_DECIMALS,
      availableUnits: valued.usdcUnits.toString(),
      pendingUnits: '0',
      confirmedUnits: valued.usdcUnits.toString(),
      unshieldedUnits: '0',
      source: 'CUSTODY',
      role: 'PRODUCT_BALANCE',
      verifiedAt: new Date(this.now()).toISOString(),
      stale: false,
      unavailableReason: null,
      needsUnlock: false,
    };
  }

  async readHistory(ctx: SavingsContext, _account: SavingsAccountDescriptor, limit: number): Promise<SavingsHistoryEntry[]> {
    assertPersonalScope(ctx);
    const ops = await this.store.listOperations(ctx.uid, limit);
    return ops.map((op) => ({
      id: op.id,
      providerId: this.id,
      verb: op.verb,
      amountUnits: op.verb === 'ADD' ? op.amountUnits : op.quotedOutUnits,
      decimals: op.decimals,
      state: op.state,
      txRef: op.destinationTxHash ?? op.intentHash,
      explorerUrl: op.destinationTxHash ? `https://bscscan.com/tx/${op.destinationTxHash}` : null,
      occurredAt: op.occurredAt,
      person: null,
      requested: false,
    }));
  }

  async resolvePayoutRoute(_ctx: SavingsContext, recipient: SavingsPayoutRecipient): Promise<SavingsPayoutRoute> {
    return {
      providerId: this.id,
      reference: recipient.reference,
      recipientRef: null,
      rail: NEAR_CONFIDENTIAL_PAYOUT_RAIL,
      ready: false,
      requiresRecipientSetup: false,
      unavailableReason: 'unsupported',
    };
  }

  async prepareOperation(
    ctx: SavingsContext,
    _account: SavingsAccountDescriptor,
    _request: SavingsOperationRequest,
  ): Promise<SavingsOperationHandle> {
    assertPersonalScope(ctx);
    throw new SavingsError('UNSUPPORTED_VERB', 'use savings earn quote and withdrawal operations');
  }

  async pendingAuthorization(ctx: SavingsContext): Promise<SavingsAuthorizationChallenge | null> {
    assertPersonalScope(ctx);
    const ops = await this.store.listOperations(ctx.uid, 20);
    const now = this.now();
    const pending = ops.find((op) => op.verb === 'WITHDRAW' && op.state === 'AWAITING_AUTHORIZATION' && op.authExpiresAt && Date.parse(op.authExpiresAt) > now);
    if (!pending || !pending.intentPayloadJson || !pending.authExpiresAt) return null;
    return {
      providerId: this.id,
      requestId: pending.id,
      digest: pending.id,
      stage: 'withdraw_intent',
      expiresAt: pending.authExpiresAt,
      payload: {
        intentStandard: 'raw_ed25519',
        intentPayload: pending.intentPayloadJson,
        destinationAddress: pending.recipientAddress,
        destinationKey: pending.originKey,
        quotedOutUnits: pending.quotedOutUnits,
        minOutUnits: pending.minOutUnits,
      },
    };
  }

  async authorizeOperation(ctx: SavingsContext, input: SavingsAuthorizationInput): Promise<boolean> {
    assertPersonalScope(ctx);
    if (!input.payloadJson) throw new SavingsError('ACCOUNT_NOT_READY', 'missing signed intent payload');
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.payloadJson);
    } catch {
      throw new SavingsError('ACCOUNT_NOT_READY', 'invalid signed intent payload');
    }
    const res = await this.submitEarnWithdrawal(ctx, input.digest, parsed);
    return res.state === 'SUBMITTED' || res.state === 'CONFIRMED';
  }

  async endSession(ctx: SavingsContext): Promise<boolean> {
    assertPersonalScope(ctx);
    return this.sessions.delete(ctx.uid);
  }

  async issueSignerChallenge(ctx: SavingsContext, publicKey: string): Promise<{ challenge: string; expiresAt: string }> {
    assertPersonalScope(ctx);
    if (!this.enabled) throw new SavingsError('PROVIDER_NOT_CONFIGURED', 'earn is disabled');
    const signerId = deriveEd25519SignerId(publicKey);
    if (!signerId) throw new SavingsError('ACCOUNT_NOT_READY', 'invalid signer public key');
    const existing = await this.store.getSigner(ctx.uid);
    if (existing) throw new SavingsError('ILLEGAL_TRANSITION', 'signer already registered');
    const expiresAtMs = this.now() + CHALLENGE_TTL_MS;
    const challenge = `obiba:savings-earn-signer:v1:${ctx.uid}:${publicKey}:${randomBytes(16).toString('hex')}`;
    this.challenges.set(ctx.uid, { uid: ctx.uid, publicKey, challenge, expiresAtMs });
    return { challenge, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  async registerSigner(ctx: SavingsContext, input: RegisterSignerInput): Promise<{ publicKey: string; signerId: string }> {
    assertPersonalScope(ctx);
    if (!this.enabled) throw new SavingsError('PROVIDER_NOT_CONFIGURED', 'earn is disabled');
    const pending = this.challenges.get(ctx.uid);
    if (!pending || pending.expiresAtMs <= this.now() || pending.challenge !== input.challenge || pending.publicKey !== input.publicKey) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'invalid or expired signer challenge');
    }
    const signerId = deriveEd25519SignerId(input.publicKey);
    if (!signerId) throw new SavingsError('ACCOUNT_NOT_READY', 'invalid signer public key');
    if (!verifyEd25519Signature(input.publicKey, input.challenge, input.signature)) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'invalid signer signature');
    }
    if (input.passkeyCopy.kind !== 'passkey' || input.kitCopy.kind !== 'kit') {
      throw new SavingsError('ACCOUNT_NOT_READY', 'both passkey and recovery kit copies are required');
    }
    for (const copy of [input.passkeyCopy, input.kitCopy]) {
      assertNonEmptyOpaque(copy.copyId, 'copyId');
      assertNonEmptyOpaque(copy.refId, 'refId');
      assertNonEmptyOpaque(copy.wrappedKey, 'wrappedKey');
      assertNonEmptyOpaque(copy.wrapIv, 'wrapIv');
    }
    assertNonEmptyOpaque(input.kitCopy.ephemeralPub ?? '', 'ephemeralPub');
    const activeKit = await this.store.getActiveRecoveryKitPublicKey(ctx.uid);
    if (!activeKit || input.kitCopy.refId !== activeKit) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'active recovery kit backup is required');
    }
    this.challenges.delete(ctx.uid);
    const nowIso = new Date(this.now()).toISOString();
    const created = await this.store.createSignerWithCopies(
      ctx.uid,
      { uid: ctx.uid, publicKey: input.publicKey, signerId, createdAt: nowIso },
      [
        {
          uid: ctx.uid,
          copyId: input.passkeyCopy.copyId,
          kind: 'passkey',
          refId: input.passkeyCopy.refId,
          wrappedKey: input.passkeyCopy.wrappedKey,
          wrapIv: input.passkeyCopy.wrapIv,
          ephemeralPub: null,
          createdAt: nowIso,
        },
        {
          uid: ctx.uid,
          copyId: input.kitCopy.copyId,
          kind: 'kit',
          refId: input.kitCopy.refId,
          wrappedKey: input.kitCopy.wrappedKey,
          wrapIv: input.kitCopy.wrapIv,
          ephemeralPub: input.kitCopy.ephemeralPub ?? null,
          createdAt: nowIso,
        },
      ],
    );
    if (!created) throw new SavingsError('ILLEGAL_TRANSITION', 'signer already registered');
    return { publicKey: input.publicKey, signerId };
  }

  async readSignerRecord(ctx: SavingsContext): Promise<{ signer: StoredEarnSigner | null; copies: StoredEarnKeyCopy[] }> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) return { signer: null, copies: [] };
    const copies = await this.store.listKeyCopies(ctx.uid);
    return { signer, copies };
  }

  private keyCopyChallengePrefix(uid: string, request: EarnKeyCopyAction): string {
    const subject =
      request.action === 'save' ? copyDigest(request.copy) : createHash('sha256').update(JSON.stringify([request.copyId])).digest('hex');
    return `obiba:savings-earn-copy:v1:${uid}:${request.action}:${subject}:`;
  }

  async issueKeyCopyChallenge(ctx: SavingsContext, request: EarnKeyCopyAction): Promise<{ challenge: string; expiresAt: string }> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    const expiresAtMs = this.now() + CHALLENGE_TTL_MS;
    const challenge = `${this.keyCopyChallengePrefix(ctx.uid, request)}${randomBytes(16).toString('hex')}`;
    this.copyChallenges.set(ctx.uid, { challenge, expiresAtMs });
    return { challenge, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  private async assertKeyCopyProof(ctx: SavingsContext, request: EarnKeyCopyAction, proof: EarnKeyCopyProof): Promise<void> {
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    const pending = this.copyChallenges.get(ctx.uid);
    this.copyChallenges.delete(ctx.uid);
    if (
      !pending ||
      pending.expiresAtMs <= this.now() ||
      pending.challenge !== proof.challenge ||
      !pending.challenge.startsWith(this.keyCopyChallengePrefix(ctx.uid, request))
    ) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'invalid or expired key copy challenge');
    }
    if (!verifyEd25519Signature(signer.publicKey, proof.challenge, proof.signature)) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'invalid key copy signature');
    }
  }

  async saveKeyCopy(ctx: SavingsContext, input: EarnKeyCopyInput, proof: EarnKeyCopyProof): Promise<boolean> {
    assertPersonalScope(ctx);
    assertNonEmptyOpaque(input.copyId, 'copyId');
    assertNonEmptyOpaque(input.refId, 'refId');
    assertNonEmptyOpaque(input.wrappedKey, 'wrappedKey');
    assertNonEmptyOpaque(input.wrapIv, 'wrapIv');
    if (input.kind === 'kit') assertNonEmptyOpaque(input.ephemeralPub ?? '', 'ephemeralPub');
    await this.assertKeyCopyProof(ctx, { action: 'save', copy: input }, proof);
    if (input.kind === 'kit') {
      const activeKit = await this.store.getActiveRecoveryKitPublicKey(ctx.uid);
      if (!activeKit || input.refId !== activeKit) {
        throw new SavingsError('ACCOUNT_NOT_READY', 'recovery kit copy must match active kit');
      }
    }
    const outcome = await this.store.insertKeyCopy(ctx.uid, {
      uid: ctx.uid,
      copyId: input.copyId,
      kind: input.kind,
      refId: input.refId,
      wrappedKey: input.wrappedKey,
      wrapIv: input.wrapIv,
      ephemeralPub: input.kind === 'kit' ? (input.ephemeralPub ?? null) : null,
      createdAt: new Date(this.now()).toISOString(),
    });
    if (outcome !== 'saved') throw new SavingsError('ILLEGAL_TRANSITION', outcome === 'exists' ? 'key copy already exists' : 'too many key copies');
    return true;
  }

  async deleteKeyCopy(ctx: SavingsContext, copyId: string, proof: EarnKeyCopyProof): Promise<boolean> {
    assertPersonalScope(ctx);
    await this.assertKeyCopyProof(ctx, { action: 'delete', copyId }, proof);
    let outcome = await this.store.removeKeyCopy(ctx.uid, copyId, false);
    if (outcome === 'last_copy') {
      const shares = await this.fetchRawEarnShares(ctx.uid);
      if (!shares.ok) throw new SavingsError('BALANCE_UNAVAILABLE', 'cannot remove last key copy while balance is unknown');
      if (BigInt(shares.shares) > 0n) throw new SavingsError('ILLEGAL_TRANSITION', 'cannot remove last key copy while balance is positive');
      outcome = await this.store.removeKeyCopy(ctx.uid, copyId, true);
    }
    if (outcome === 'unfinished') throw new SavingsError('ILLEGAL_TRANSITION', 'cannot remove last key copy with unfinished operation');
    return outcome === 'deleted';
  }

  async authenticateSession(ctx: SavingsContext, signedData: unknown): Promise<{ authenticated: boolean; expiresAt: string }> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    const checked = validateRawEd25519MultiPayload(signedData, {
      signerId: signer.signerId,
      verifyingContract: 'intents.near',
      emptyIntents: true,
    });
    if (!checked.ok) throw new SavingsError('ACCOUNT_NOT_READY', `invalid session signature (${checked.reason})`);
    if (checked.payload.public_key !== signer.publicKey) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'signer public key mismatch');
    }
    if (!verifyEd25519Signature(signer.publicKey, checked.payload.payload, checked.payload.signature)) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'invalid ed25519 signature');
    }
    const auth = await this.client.authenticate(checked.payload);
    const expiresAtMs = this.now() + Math.max(60, auth.expiresIn) * 1000;
    this.sessions.set(ctx.uid, {
      signerId: signer.signerId,
      accessToken: auth.accessToken,
      expiresAtMs,
    });
    void this.recoverOperations(ctx).catch(() => undefined);
    return { authenticated: true, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  private async assertDepositKeyBackupsReady(uid: string): Promise<void> {
    const [copies, activeKit] = await Promise.all([
      this.store.listKeyCopies(uid),
      this.store.getActiveRecoveryKitPublicKey(uid),
    ]);
    if (!backupsReady(copies, activeKit)) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'passkey and active recovery kit backup are required before depositing');
    }
  }

  private newReservation(
    uid: string,
    fields: Pick<
      StoredEarnOperation,
      'requestKey' | 'verb' | 'originKey' | 'originAssetId' | 'destinationAssetId' | 'amountUnits' | 'decimals' | 'recipientAddress' | 'refundAddress' | 'requestedDeadline'
    >,
  ): StoredEarnOperation {
    const nowIso = new Date(this.now()).toISOString();
    return {
      ...fields,
      id: randomUUID(),
      uid,
      state: 'PREPARED',
      quotedOutUnits: '0',
      minOutUnits: '0',
      depositAddress: null,
      depositMemo: null,
      signedQuoteJson: '',
      quoteDeadline: fields.requestedDeadline,
      authExpiresAt: null,
      intentPayloadJson: null,
      intentHash: null,
      destinationTxHash: null,
      preBalanceShares: null,
      reason: null,
      occurredAt: nowIso,
      updatedAt: nowIso,
    };
  }

  private staleBefore(): string {
    return new Date(this.now() - RESERVATION_TTL_MS).toISOString();
  }

  private async reserve(uid: string, op: StoredEarnOperation, requireBackups: boolean): Promise<StoredEarnOperation | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await this.store.reserveOperation(uid, op, { requireBackups, staleBefore: this.staleBefore() });
      if (outcome.kind === 'created') return null;
      if (outcome.kind === 'existing') return outcome.op;
      if (outcome.kind === 'backups_missing') {
        throw new SavingsError('ACCOUNT_NOT_READY', 'passkey and active recovery kit backup are required before depositing');
      }
      if (attempt > 0 || !(await this.closeUnpaidDeposit(uid, outcome.op))) break;
    }
    throw new SavingsError('OPERATION_IN_PROGRESS', 'another operation is in progress');
  }

  private async closeUnpaidDeposit(uid: string, op: StoredEarnOperation): Promise<boolean> {
    if (op.verb !== 'ADD' || op.state !== 'PREPARED' || isReservation(op) || !op.depositAddress) return false;
    try {
      const status = await this.client.status(op.depositAddress, op.depositMemo);
      if (status.status !== 'PENDING_DEPOSIT') return false;
    } catch {
      return false;
    }
    return (await this.move(uid, op, ['PREPARED'], { state: 'EXPIRED', reason: 'unpaid' })) !== null;
  }

  private async replayable(uid: string, op: StoredEarnOperation, wanted: StoredEarnOperation): Promise<StoredEarnOperation> {
    const same =
      op.verb === wanted.verb &&
      op.originKey === wanted.originKey &&
      op.amountUnits === wanted.amountUnits &&
      op.recipientAddress.toLowerCase() === wanted.recipientAddress.toLowerCase() &&
      op.refundAddress.toLowerCase() === wanted.refundAddress.toLowerCase();
    if (!same) throw new SavingsError('ILLEGAL_TRANSITION', 'requestKey already used');
    if (!isReservation(op)) return op;
    if (op.state === 'PREPARED' && Date.parse(op.updatedAt) >= Date.parse(this.staleBefore())) {
      throw new SavingsError('OPERATION_IN_PROGRESS', 'request is still being prepared');
    }
    if (op.state === 'PREPARED') await this.move(uid, op, ['PREPARED'], { state: 'EXPIRED', reason: 'abandoned' }, true);
    throw new SavingsError('ILLEGAL_TRANSITION', 'request was not completed');
  }

  private async move(
    uid: string,
    op: StoredEarnOperation,
    from: readonly SavingsOperationState[],
    patch: Omit<OperationPatch, 'updatedAt'>,
    reservationOnly = false,
  ): Promise<StoredEarnOperation | null> {
    const allowed = patch.state ? legalFrom(from, patch.state) : [...from];
    if (allowed.length === 0) throw new SavingsError('ILLEGAL_TRANSITION', `cannot transition to ${patch.state}`);
    return this.store.updateOperation(uid, op.id, allowed, { ...patch, updatedAt: new Date(this.now()).toISOString() }, reservationOnly);
  }

  private async fill(uid: string, op: StoredEarnOperation, prepare: () => Promise<Omit<OperationPatch, 'updatedAt'>>): Promise<StoredEarnOperation> {
    let patch: Omit<OperationPatch, 'updatedAt'>;
    try {
      patch = await prepare();
    } catch (err) {
      await this.move(uid, op, ['PREPARED'], { state: 'FAILED', reason: 'not_prepared' }, true).catch(() => undefined);
      throw err;
    }
    const saved = await this.move(uid, op, ['PREPARED'], patch, true);
    if (!saved) throw new SavingsError('ILLEGAL_TRANSITION', 'request was not completed');
    return saved;
  }

  private verifiedQuote(res: QuoteResponse, body: QuoteRequest, signedAssetIds: readonly string[], dry: boolean): void {
    const quoteKey = this.config.ONECLICK_QUOTE_PUBLIC_KEY ?? ONECLICK_QUOTE_KEY;
    const signed = checkSignedQuote(res, body, { signedAssetIds: [...signedAssetIds] }, quoteKey, { dry });
    if (!signed.ok) throw new SavingsError('ILLEGAL_TRANSITION', `quote verification failed (${signed.reason})`);
    const amounts = checkExactInputAmounts(res, body);
    if (!amounts.ok) throw new SavingsError('ILLEGAL_TRANSITION', `quote verification failed (${amounts.reason})`);
  }

  async quoteEarnDeposit(ctx: SavingsContext, input: EarnDepositQuoteInput): Promise<EarnDepositQuoteResult> {
    assertPersonalScope(ctx);
    if (!this.enabled) throw new SavingsError('PROVIDER_NOT_CONFIGURED', 'earn is disabled');
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    await this.assertDepositKeyBackupsReady(ctx.uid);
    if (!input.dry && !input.requestKey) throw new SavingsError('UNSUPPORTED_VERB', 'requestKey is required');

    const origin = findBnbConfidentialOrigin(input.originKey);
    if (!origin) throw new SavingsError('UNSUPPORTED_VERB', 'unsupported deposit origin');
    if (!/^[1-9]\d*$/.test(input.amountUnits)) throw new SavingsError('UNSUPPORTED_VERB', 'invalid amount');
    if (!validRefundAddress('evm', input.refundAddress)) {
      throw new SavingsError('UNSUPPORTED_VERB', 'invalid refund address');
    }

    const gt = defaultEarnInstrument();
    const requestedDeadline = new Date(this.now() + QUOTE_REQUEST_TTL_MS).toISOString();
    const body = buildConfidentialEarnDepositQuote({
      dry: input.dry,
      originAssetId: origin.assetId,
      amount: input.amountUnits,
      refundAddress: input.refundAddress,
      confidentialRecipient: signer.signerId,
      deadlineIso: requestedDeadline,
      earnInstrumentKey: gt.key,
      confidentiality: 'basic',
      appFees: this.appFees(),
    });
    const requestQuote = async () => {
      const res = await this.client.quote(body);
      this.verifiedQuote(res, body, origin.signedAssetIds, input.dry);
      const quoteDeadline = res.quote.deadline ? String(res.quote.deadline) : requestedDeadline;
      if (!Number.isFinite(Date.parse(quoteDeadline)) || Date.parse(quoteDeadline) <= this.now()) {
        throw new SavingsError('ILLEGAL_TRANSITION', 'quote expired');
      }
      return { res, quoteDeadline };
    };

    if (input.dry) {
      const { res, quoteDeadline } = await requestQuote();
      return {
        operationId: null,
        originKey: origin.key,
        amountIn: input.amountUnits,
        quotedOutUnits: String(res.quote.amountOut),
        minOutUnits: String(res.quote.minAmountOut),
        depositAddress: res.quote.depositAddress ? String(res.quote.depositAddress) : null,
        depositMemo: res.quote.depositMemo ? String(res.quote.depositMemo) : null,
        deadline: quoteDeadline,
        dry: true,
      };
    }

    const wanted = this.newReservation(ctx.uid, {
      requestKey: input.requestKey!,
      verb: 'ADD',
      originKey: origin.key,
      originAssetId: origin.assetId,
      destinationAssetId: gt.assetId,
      amountUnits: input.amountUnits,
      decimals: origin.decimals,
      recipientAddress: signer.signerId,
      refundAddress: input.refundAddress,
      requestedDeadline,
    });
    const replayed = await this.store.findOperationByRequestKey(ctx.uid, wanted.requestKey);
    if (!replayed && !this.activeSession(ctx.uid)) throw new SavingsError('NEEDS_UNLOCK', 'unlock before adding money');
    const existing = replayed ?? (await this.reserve(ctx.uid, wanted, true));
    const op = existing
      ? await this.replayable(ctx.uid, existing, wanted)
      : await this.fill(ctx.uid, wanted, async () => {
          const shares = await this.fetchRawEarnShares(ctx.uid);
          if (!shares.ok) {
            throw new SavingsError(shares.reason === 'needs_unlock' ? 'NEEDS_UNLOCK' : 'BALANCE_UNAVAILABLE', 'starting balance is unknown');
          }
          const { res, quoteDeadline } = await requestQuote();
          return {
            quotedOutUnits: String(res.quote.amountOut),
            minOutUnits: String(res.quote.minAmountOut),
            depositAddress: String(res.quote.depositAddress),
            depositMemo: res.quote.depositMemo ? String(res.quote.depositMemo) : null,
            signedQuoteJson: JSON.stringify(res),
            quoteDeadline,
            preBalanceShares: shares.shares,
          };
        });
    return {
      operationId: op.id,
      originKey: op.originKey,
      amountIn: op.amountUnits,
      quotedOutUnits: op.quotedOutUnits,
      minOutUnits: op.minOutUnits,
      depositAddress: op.depositAddress,
      depositMemo: op.depositMemo,
      deadline: op.quoteDeadline,
      dry: false,
    };
  }

  async prepareEarnWithdrawal(ctx: SavingsContext, input: EarnWithdrawalPrepareInput): Promise<EarnWithdrawalPrepared> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    const dest = findBnbConfidentialOrigin(input.destinationKey);
    if (!dest) throw new SavingsError('UNSUPPORTED_VERB', 'unsupported destination asset');
    if (!/^[1-9]\d*$/.test(input.shareAmountUnits)) throw new SavingsError('UNSUPPORTED_VERB', 'invalid amount');
    if (!validRefundAddress('evm', input.destinationAddress)) {
      throw new SavingsError('UNSUPPORTED_VERB', 'invalid destination address');
    }

    const gt = defaultEarnInstrument();
    const requestedDeadline = new Date(this.now() + QUOTE_REQUEST_TTL_MS).toISOString();
    const wanted = this.newReservation(ctx.uid, {
      requestKey: input.requestKey,
      verb: 'WITHDRAW',
      originKey: dest.key,
      originAssetId: gt.assetId,
      destinationAssetId: dest.assetId,
      amountUnits: input.shareAmountUnits,
      decimals: dest.decimals,
      recipientAddress: input.destinationAddress,
      refundAddress: signer.signerId,
      requestedDeadline,
    });
    const existing = await this.reserve(ctx.uid, wanted, false);
    const op = existing
      ? await this.replayable(ctx.uid, existing, wanted)
      : await this.fill(ctx.uid, wanted, () => this.prepareWithdrawalIntent(signer.signerId, dest.assetId, wanted));
    if (!op.intentPayloadJson || !op.authExpiresAt) throw new SavingsError('ILLEGAL_TRANSITION', 'requestKey already used');
    return {
      operationId: op.id,
      state: op.state,
      destinationKey: op.originKey,
      destinationAddress: op.recipientAddress,
      amountIn: op.amountUnits,
      quotedOutUnits: op.quotedOutUnits,
      minOutUnits: op.minOutUnits,
      authExpiresAt: op.authExpiresAt,
      quoteDeadline: op.quoteDeadline,
      intentStandard: 'raw_ed25519',
      intentPayload: op.intentPayloadJson,
    };
  }

  private async prepareWithdrawalIntent(
    signerId: string,
    destinationAssetId: string,
    op: StoredEarnOperation,
  ): Promise<Omit<OperationPatch, 'updatedAt'>> {
    const gt = defaultEarnInstrument();
    const body = buildConfidentialEarnRedeemQuote({
      dry: false,
      earnAssetId: gt.assetId,
      destinationAssetId,
      amount: op.amountUnits,
      confidentialAccountId: signerId,
      recipient: op.recipientAddress,
      recipientType: 'DESTINATION_CHAIN',
      deadlineIso: op.requestedDeadline,
      confidentiality: 'basic',
      appFees: this.appFees(),
    });
    const res = await this.client.quote(body);
    this.verifiedQuote(res, body, [gt.assetId], false);

    const nowMs = this.now();
    const depositAddress = String(res.quote.depositAddress ?? '');
    const quoteDeadline = res.quote.deadline ? String(res.quote.deadline) : '';
    const quoteDeadlineMs = Date.parse(quoteDeadline);
    if (!depositAddress || !Number.isFinite(quoteDeadlineMs) || quoteDeadlineMs <= nowMs) {
      throw new SavingsError('ILLEGAL_TRANSITION', 'invalid withdrawal quote');
    }
    if (quoteDeadlineMs > Date.parse(op.requestedDeadline) + MAX_QUOTE_DEADLINE_EXTENSION_MS) {
      throw new SavingsError('ILLEGAL_TRANSITION', 'withdrawal quote deadline exceeds maximum');
    }
    const authExpiresAt = computeWithdrawalAuthExpiry(nowMs, quoteDeadline, MAX_WITHDRAWAL_AUTH_WINDOW_MS);
    if (!authExpiresAt) throw new SavingsError('ILLEGAL_TRANSITION', 'withdrawal quote expired');

    const generated = await this.client.generateIntent({
      type: 'swap_transfer',
      standard: 'raw_ed25519',
      signerId,
      depositAddress,
    });
    if (generated.intent.standard !== 'raw_ed25519' || typeof generated.intent.payload !== 'string') {
      throw new SavingsError('ILLEGAL_TRANSITION', 'unexpected intent standard');
    }
    const intentCheck = validateWithdrawalIntentPayload(generated.intent.payload, {
      signerId,
      depositAddress,
      earnAssetId: gt.assetId,
      amountUnits: op.amountUnits,
      quoteDeadline,
      requestedDeadline: op.requestedDeadline,
    });
    if (!intentCheck.ok) {
      throw new SavingsError('ILLEGAL_TRANSITION', `withdrawal intent rejected (${intentCheck.reason})`);
    }
    return {
      state: 'AWAITING_AUTHORIZATION',
      quotedOutUnits: String(res.quote.amountOut),
      minOutUnits: String(res.quote.minAmountOut),
      depositAddress,
      signedQuoteJson: JSON.stringify(res),
      quoteDeadline,
      authExpiresAt,
      intentPayloadJson: generated.intent.payload,
    };
  }

  private verifyStoredWithdrawalQuote(op: StoredEarnOperation, signerId: string): void {
    let parsed: QuoteResponse;
    try {
      parsed = JSON.parse(op.signedQuoteJson) as QuoteResponse;
    } catch {
      throw new SavingsError('ILLEGAL_TRANSITION', 'stored quote invalid');
    }
    const expected: Partial<QuoteRequest> = {
      dry: false,
      swapType: 'EXACT_INPUT',
      originAsset: op.originAssetId,
      depositType: 'CONFIDENTIAL_INTENTS',
      destinationAsset: op.destinationAssetId,
      amount: op.amountUnits,
      refundTo: signerId,
      refundType: 'CONFIDENTIAL_INTENTS',
      recipient: op.recipientAddress,
      recipientType: 'DESTINATION_CHAIN',
      confidentiality: 'basic',
    };
    const quoteKey = this.config.ONECLICK_QUOTE_PUBLIC_KEY ?? ONECLICK_QUOTE_KEY;
    const sig = checkSignedQuote(parsed, expected, { signedAssetIds: [op.originAssetId] }, quoteKey, { dry: false });
    if (!sig.ok) throw new SavingsError('ILLEGAL_TRANSITION', `stored quote invalid (${sig.reason})`);
    if (String(parsed.quote.depositAddress ?? '') !== op.depositAddress) {
      throw new SavingsError('ILLEGAL_TRANSITION', 'stored quote deposit address mismatch');
    }
  }

  async submitEarnWithdrawal(ctx: SavingsContext, operationId: string, signedData: unknown): Promise<EarnWithdrawalSubmitResult> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    const op = await this.store.getOperation(ctx.uid, operationId);
    if (!op || op.verb !== 'WITHDRAW') throw new SavingsError('ACCOUNT_NOT_READY', 'operation not found');

    if (op.state === 'SUBMITTED' || op.state === 'CONFIRMED') {
      return { operationId: op.id, state: op.state, intentHash: op.intentHash };
    }
    if (op.state === 'AUTHORIZED' || op.state === 'SUBMISSION_UNKNOWN') return this.afterUncertainSubmit(ctx, op.id);
    if (op.state !== 'AWAITING_AUTHORIZATION' || !op.intentPayloadJson || !op.authExpiresAt) {
      throw new SavingsError('ILLEGAL_TRANSITION', 'operation is not awaiting authorization');
    }
    if (this.now() > Date.parse(op.authExpiresAt)) {
      await this.move(ctx.uid, op, ['AWAITING_AUTHORIZATION'], { state: 'EXPIRED', reason: 'approval_expired' });
      throw new SavingsError('ILLEGAL_TRANSITION', 'withdrawal approval expired');
    }

    const checked = validateRawEd25519MultiPayload(signedData, {
      signerId: signer.signerId,
      verifyingContract: 'intents.far',
    });
    if (!checked.ok) throw new SavingsError('ACCOUNT_NOT_READY', `invalid signature payload (${checked.reason})`);
    if (checked.payload.public_key !== signer.publicKey) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'signer public key mismatch');
    }
    if (checked.payload.payload !== op.intentPayloadJson) {
      throw new SavingsError('ILLEGAL_TRANSITION', 'signed payload does not match stored intent');
    }
    if (!verifyEd25519Signature(signer.publicKey, op.intentPayloadJson, checked.payload.signature)) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'invalid ed25519 signature');
    }
    this.verifyStoredWithdrawalQuote(op, signer.signerId);

    if (!(await this.move(ctx.uid, op, ['AWAITING_AUTHORIZATION'], { state: 'AUTHORIZED' }))) {
      return this.afterUncertainSubmit(ctx, op.id);
    }

    let intentHash: string;
    try {
      intentHash = (await this.client.submitIntent({ type: 'swap_transfer', signedData: checked.payload })).intentHash;
    } catch (err) {
      const next = definiteRejection(err)
        ? ({ state: 'FAILED', reason: 'rejected' } as const)
        : ({ state: 'SUBMISSION_UNKNOWN', reason: 'submit_uncertain' } as const);
      await this.move(ctx.uid, op, ['AUTHORIZED'], next).catch(() => undefined);
      throw err;
    }
    const saved = await this.move(ctx.uid, op, ['AUTHORIZED', 'SUBMITTED'], { state: 'SUBMITTED', intentHash }).catch(() => null);
    if (saved) return { operationId: op.id, state: saved.state, intentHash };
    await this.move(ctx.uid, op, ['AUTHORIZED'], { state: 'SUBMISSION_UNKNOWN', reason: 'submit_uncertain', intentHash }).catch(() => null);
    return { operationId: op.id, state: 'SUBMISSION_UNKNOWN', intentHash };
  }

  private async afterUncertainSubmit(ctx: SavingsContext, operationId: string): Promise<EarnWithdrawalSubmitResult> {
    await this.reconcile(ctx, operationId);
    const latest = await this.store.getOperation(ctx.uid, operationId);
    if (latest && latest.state !== 'AUTHORIZED' && latest.state !== 'SUBMISSION_UNKNOWN') {
      return { operationId: latest.id, state: latest.state, intentHash: latest.intentHash };
    }
    throw new SavingsError('OPERATION_IN_PROGRESS', 'withdrawal status is still unknown; check status before retrying');
  }

  async recoverOperations(ctx: SavingsContext): Promise<void> {
    const ops = await this.store.listOperations(ctx.uid, 10);
    const since = this.now() - LATE_DEPOSIT_WINDOW_MS;
    const open = ops.filter((op) => OPEN_STATES.includes(op.state));
    const late = ops.filter((op) => op.verb === 'ADD' && op.state === 'EXPIRED' && Date.parse(op.occurredAt) > since);
    for (const op of [...open, ...late].slice(0, 5)) await this.reconcile(ctx, op.id).catch(() => undefined);
  }

  async reconcile(ctx: SavingsContext, operationId: string): Promise<SavingsReconciliation> {
    assertPersonalScope(ctx);
    const op = await this.store.getOperation(ctx.uid, operationId);
    if (!op) return { reconciled: false, operationId, retryable: false, reason: 'not_found' };
    const settled = (o: StoredEarnOperation): SavingsReconciliation => ({
      reconciled: true,
      operationId: o.id,
      state: o.state,
      txRef: o.destinationTxHash ?? o.intentHash,
      reason: o.reason,
    });
    const waiting = (reason: string): SavingsReconciliation => ({ reconciled: false, operationId: op.id, retryable: true, reason });
    const close = async (state: SavingsOperationState, reason: string): Promise<SavingsReconciliation> => {
      const closed = await this.move(ctx.uid, op, [op.state], { state, reason });
      return closed ? settled(closed) : waiting('state_changed');
    };

    if (isReservation(op)) {
      if (op.state !== 'PREPARED') return settled(op);
      return Date.parse(op.updatedAt) < Date.parse(this.staleBefore()) ? close('EXPIRED', 'abandoned') : waiting('preparing');
    }
    const lateDeposit = op.state === 'EXPIRED' && op.verb === 'ADD';
    if (!OPEN_STATES.includes(op.state) && !lateDeposit) return settled(op);
    if (op.state === 'AWAITING_AUTHORIZATION') {
      return op.authExpiresAt && this.now() > Date.parse(op.authExpiresAt) ? close('EXPIRED', 'approval_expired') : waiting('awaiting_authorization');
    }
    if (!op.depositAddress) return { reconciled: false, operationId: op.id, retryable: false, reason: 'missing_deposit_address' };

    let statusRes;
    try {
      statusRes = await this.client.status(op.depositAddress, op.depositMemo);
    } catch {
      return waiting('status_unavailable');
    }
    const status = statusRes.status;
    if (status === 'PENDING_DEPOSIT') {
      if (lateDeposit) return settled(op);
      if (this.now() <= Date.parse(op.quoteDeadline) + DEADLINE_GRACE_MS) return waiting(status);
      if (op.verb === 'ADD' && op.state === 'PREPARED') return close('EXPIRED', 'unpaid');
      if (op.verb === 'WITHDRAW') return close('FAILED', 'not_submitted');
      return waiting(status);
    }

    let current = op;
    if (lateDeposit) {
      const reopened = await this.store.updateOperation(ctx.uid, op.id, ['EXPIRED'], {
        state: 'SUBMITTED',
        reason: 'late_deposit',
        updatedAt: new Date(this.now()).toISOString(),
      });
      if (!reopened) return waiting('another_operation_open');
      current = reopened;
    }
    if (status === 'FAILED' || status === 'REFUNDED') {
      const closed = await this.move(ctx.uid, current, [current.state], { state: 'FAILED', reason: status === 'REFUNDED' ? 'refunded' : 'failed' });
      return closed ? settled(closed) : waiting('state_changed');
    }
    if (status === 'INCOMPLETE_DEPOSIT') return waiting('incomplete_deposit');
    if (status !== 'KNOWN_DEPOSIT_TX' && status !== 'PROCESSING' && status !== 'SUCCESS') return waiting(status);
    if (current.state !== 'SUBMITTED') {
      const moved = await this.move(ctx.uid, current, [current.state], { state: 'SUBMITTED', reason: null });
      if (!moved) return waiting('state_changed');
      current = moved;
    }
    if (status !== 'SUCCESS') return waiting(status);

    if (current.verb === 'ADD') {
      const shares = await this.fetchRawEarnShares(ctx.uid);
      if (!shares.ok) return waiting(shares.reason);
      const confirmed = await this.store.confirmDeposit(ctx.uid, current.id, shares.shares, new Date(this.now()).toISOString());
      return confirmed ? settled(confirmed) : waiting('awaiting_confidential_balance');
    }

    const destTx = statusRes.swapDetails?.destinationChainTxHashes?.[0]?.hash;
    if (!destTx) return waiting('awaiting_bsc_tx_hash');
    const dest = findBnbConfidentialOrigin(current.originKey);
    if (!dest) return { reconciled: false, operationId: op.id, retryable: false, reason: 'unknown_destination' };
    const receipt = await verifyEvmTransfer(this.bscRpc, {
      txHash: destTx,
      token: dest.tokenAddress,
      recipient: current.recipientAddress,
      minAmount: BigInt(current.minOutUnits),
      confirmations: dest.confirmations,
    });
    if (!receipt.ok) {
      if (!receipt.final) return waiting(`bsc_${receipt.reason}`);
      await this.move(ctx.uid, current, ['SUBMITTED'], { reason: 'receipt_review' });
      return waiting('receipt_review');
    }
    const confirmed = await this.move(ctx.uid, current, ['SUBMITTED'], { state: 'CONFIRMED', reason: null, destinationTxHash: destTx });
    return confirmed ? settled(confirmed) : waiting('state_changed');
  }
}
