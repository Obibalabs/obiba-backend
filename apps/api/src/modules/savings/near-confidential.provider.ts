import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withUserTx } from '@obiba/db';
import { appFeesOf, chargedBps, decideFee, type FeeDecision, type TransactionKind } from '@obiba/domain';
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
  PRIVATE_USDC_ASSET_ID,
  confidentialImtAssetId,
  createJsonRpcVaultClient,
  defaultEarnInstrument,
  deriveEd25519SignerId,
  findBnbConfidentialOrigin,
  findSavingsRoute,
  PUBLIC_BALANCE_KEY,
  rescaleUnits,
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
  type SavingsRecipientResolution,
  type SavingsStatement,
  type SavingsStatementRow,
  type VaultRpcClient,
} from '@obiba/intents';
import type { AppConfig } from '../../config';
import { classifyRecipient } from '../recipients';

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
  supportsPrivateTransfers: true,
  supportsWithdrawals: true,
  supportsViewingKeyCustody: false,
  supportsViewingKeyRecovery: false,
  requiresDeviceAuthorization: true,
  serverObservableBalance: true,
  serverObservableHistory: true,
  supportsReconciliation: true,
};

export interface HoldSendInput {
  clientId: string;
  to: string;
  units: string;
  moneyRequestId?: string | null;
}

export interface HeldSend {
  paymentId: string;
  expiresAt: number;
}

export type EarnVerb = 'ADD' | 'WITHDRAW' | 'EARN_ON' | 'EARN_OFF' | 'MOVE' | 'SEND';
export type EarnPlace = 'BALANCE' | 'EARN';

const FEE_KIND: Record<EarnVerb, TransactionKind> = { ADD: 'DEPOSIT', WITHDRAW: 'WITHDRAWAL', EARN_ON: 'EARN_ON', EARN_OFF: 'EARN_OFF', MOVE: 'INTERNAL_TRANSFER', SEND: 'CONFIDENTIAL_TRANSFER' };

export interface StoredEarnSigner {
  uid: string;
  publicKey: string;
  signerId: string;
  earnOn: boolean;
  emptyAt: string | null;
  createdAt: string;
}

export interface ReplacedEarnSigner {
  publicKey: string;
  signerId: string;
  emptiedAt: string | null;
}

export interface EarnKeyState {
  due: boolean;
  old: ReplacedEarnSigner[];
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
  verb: EarnVerb;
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
  counterpartyUid: string | null;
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
  settledUnits?: string | null;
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

export interface ConfidentialRecipient {
  uid: string;
  handle: string | null;
  displayName: string | null;
  ref: string | null;
  signerId: string | null;
  senderHeld: boolean;
}

export interface ConfidentialMove {
  id: string;
  kind: 'ADD' | 'WITHDRAW' | 'EARN_ON' | 'EARN_OFF' | 'SEND' | 'RECEIVE' | 'SALARY';
  fromAsset: string | null;
  toAsset: string | null;
  amountUnits: string;
  outUnits: string;
  decimals: number;
  label: string | null;
  at: string;
}

export type RecipientLookup = { uid: string } | { ref: string } | { query: string };

export interface ConfidentialPerson {
  id: string;
  received: boolean;
  units: string;
  person: string | null;
  occurredAt: string;
}

export type ReplaceSignerOutcome = 'replaced' | 'not_due' | 'not_backed_up' | 'used_before' | 'busy';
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
    | 'settledUnits'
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
  settledUnits: 'settled_units',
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

function passkeyReady(copies: readonly StoredEarnKeyCopy[]): boolean {
  return copies.some((c) => c.kind === 'passkey');
}

function placeAsset(place: EarnPlace): string {
  return place === 'EARN' ? defaultEarnInstrument().assetId : PRIVATE_USDC_ASSET_ID;
}

const EARN_ON_MINIMUM = 12_000_000n;
const ON_THE_WAY: ReadonlySet<SavingsOperationState> = new Set(['AUTHORIZED', 'SUBMITTED', 'SUBMISSION_UNKNOWN']);
const DUST: Readonly<Record<EarnPlace, bigint>> = { BALANCE: 10_000n, EARN: 10_000_000_000_000_000_000_000n };

function accountOfOperation(op: StoredEarnOperation): string {
  return op.verb === 'ADD' ? op.recipientAddress : op.refundAddress;
}

function depositArrived(op: StoredEarnOperation, all: readonly StoredEarnOperation[], shares: string): boolean {
  if (op.verb !== 'ADD' || op.state !== 'SUBMITTED' || op.preBalanceShares === null) return false;
  let required = BigInt(op.preBalanceShares) + BigInt(op.minOutUnits);
  for (const other of all) {
    if (other.id === op.id || other.state !== 'CONFIRMED' || Date.parse(other.occurredAt) < Date.parse(op.occurredAt)) continue;
    if (other.destinationAssetId === op.destinationAssetId && other.recipientAddress === op.recipientAddress) required += BigInt(other.minOutUnits);
    if (other.originAssetId === op.destinationAssetId && other.verb !== 'ADD' && other.refundAddress === op.recipientAddress) required -= BigInt(other.amountUnits);
  }
  return BigInt(shares) >= required;
}

interface Bucket {
  balance: bigint;
  shares: bigint;
}

export function statementOf(moves: readonly ConfidentialMove[], from: Date, to: Date): { opening: Bucket; closing: Bucket; now: Bucket; provable: boolean; rows: SavingsStatementRow[] } {
  const now: Bucket = { balance: 0n, shares: 0n };
  let opening: Bucket = { ...now };
  let closing: Bucket = { ...now };
  let provable = true;
  const rows: SavingsStatementRow[] = [];
  for (const m of [...moves].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id))) {
    const amount = BigInt(m.amountUnits);
    const out = BigInt(m.outUnits);
    const intoEarn = m.toAsset === placeAsset('EARN');
    const fromEarn = m.fromAsset === placeAsset('EARN');
    const lines: Array<[SavingsStatementRow['verb'], bigint]> = [];
    if (m.kind === 'ADD') {
      const paid = intoEarn ? BigInt(rescaleUnits(m.amountUnits, m.decimals, PRODUCT_DECIMALS)) : out;
      lines.push(['ADD', paid]);
      if (intoEarn) lines.push(['EARN_ON', -paid]);
      if (intoEarn) now.shares += out;
    } else if (m.kind === 'WITHDRAW') {
      const left = fromEarn ? BigInt(rescaleUnits(m.outUnits, m.decimals, PRODUCT_DECIMALS)) : amount;
      if (fromEarn) lines.push(['EARN_OFF', left]);
      lines.push(['WITHDRAW', -left]);
      if (fromEarn) now.shares -= amount;
    } else if (m.kind === 'EARN_ON') {
      lines.push(['EARN_ON', -amount]);
      now.shares += out;
    } else if (m.kind === 'EARN_OFF') {
      lines.push(['EARN_OFF', out]);
      now.shares -= amount;
    } else lines.push([m.kind, m.kind === 'SEND' ? -amount : amount]);
    now.balance += lines.reduce((sum, [, units]) => sum + units, 0n);
    if (now.balance < 0n || now.shares < 0n) provable = false;
    const at = Date.parse(m.at);
    if (at < from.getTime()) opening = { ...now };
    if (at < to.getTime()) closing = { ...now };
    if (at >= from.getTime() && at < to.getTime()) {
      lines.forEach(([verb, units], i) => { if (units !== 0n) rows.push({ id: i === 0 ? m.id : `${m.id}:earn`, verb, units: units.toString(), label: m.label, at: m.at }); });
    }
  }
  return { opening, closing, now, provable: provable && opening.shares === 0n && closing.shares === 0n, rows };
}

export interface NearConfidentialEarnStore {
  getSigner(uid: string): Promise<StoredEarnSigner | null>;
  createSignerWithCopies(uid: string, signer: StoredEarnSigner, copies: readonly StoredEarnKeyCopy[]): Promise<boolean>;
  keyState(uid: string): Promise<EarnKeyState>;
  replaceSigner(uid: string, next: StoredEarnSigner, copy: StoredEarnKeyCopy, requireBackup: boolean): Promise<ReplaceSignerOutcome>;
  markOldSigner(uid: string, signerId: string, emptiedAt: string | null): Promise<boolean>;
  listKeyCopies(uid: string): Promise<StoredEarnKeyCopy[]>;
  insertKeyCopy(uid: string, copy: StoredEarnKeyCopy): Promise<InsertCopyOutcome>;
  removeKeyCopy(uid: string, copyId: string, emptyVerified: boolean): Promise<RemoveCopyOutcome>;
  getActiveRecoveryKitPublicKey(uid: string): Promise<string | null>;
  getOperation(uid: string, id: string): Promise<StoredEarnOperation | null>;
  findOperationByRequestKey(uid: string, requestKey: string): Promise<StoredEarnOperation | null>;
  reserveOperation(uid: string, op: StoredEarnOperation, options: { requireBackups: boolean; staleBefore: string }): Promise<ReserveOutcome>;
  updateOperation(uid: string, id: string, from: readonly SavingsOperationState[], patch: OperationPatch, reservationOnly?: boolean): Promise<StoredEarnOperation | null>;
  confirmDeposit(uid: string, id: string, shares: string, nowIso: string, settledUnits?: string): Promise<StoredEarnOperation | null>;
  listOperations(uid: string, limit: number): Promise<StoredEarnOperation[]>;
  findRecipient(uid: string, by: RecipientLookup): Promise<ConfidentialRecipient | null>;
  listPeople(uid: string, limit: number): Promise<ConfidentialPerson[]>;
  listMoves(uid: string): Promise<ConfidentialMove[]>;
  linkRequest(uid: string, requestId: string, operationId: string): Promise<boolean>;
  linkPending(uid: string, paymentId: string, operationId: string): Promise<boolean>;
  holdSend(uid: string, input: HoldSendInput): Promise<HeldSend>;
  hasUnfinishedOperations(uid: string): Promise<boolean>;
  setEarnOn(uid: string, on: boolean): Promise<void>;
  markEmpty(uid: string, emptyAt: string | null): Promise<void>;
  publicAccount(uid: string): Promise<string | null>;
  publicArrival(uid: string, hashes: string[], atLeast: string): Promise<string | null>;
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

  async publicAccount(uid: string): Promise<string | null> {
    return withUserTx(this.pool, uid, async (c) => (await c.query<{ account_id: string }>("select account_id from chain.accounts where uid = $1 and status = 'active'", [uid])).rows[0]?.account_id ?? null);
  }

  async publicArrival(uid: string, hashes: string[], atLeast: string): Promise<string | null> {
    if (!hashes.length) return null;
    return withUserTx(this.pool, uid, async (c) => (await c.query<{ tx: string | null }>('select ops.my_public_arrival($1, $2) as tx', [hashes, atLeast])).rows[0]?.tx ?? null);
  }

  async getSigner(uid: string): Promise<StoredEarnSigner | null> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{ uid: string; public_key: string; signer_id: string; earn_on: boolean; empty_at: Date | null; created_at: Date }>(
        'select uid, public_key, signer_id, earn_on, empty_at, created_at from ops.savings_earn_signers where uid = $1',
        [uid],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        uid: row.uid,
        publicKey: row.public_key,
        signerId: row.signer_id,
        earnOn: row.earn_on,
        emptyAt: row.empty_at?.toISOString() ?? null,
        createdAt: row.created_at.toISOString(),
      };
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

  async keyState(uid: string): Promise<EarnKeyState> {
    return withUserTx(this.pool, uid, async (c) => {
      const due = await c.query<{ due: boolean }>('select ops.savings_earn_key_due($1) as due', [uid]);
      const old = await c.query<{ public_key: string; signer_id: string; emptied_at: Date | null }>(
        'select public_key, signer_id, emptied_at from ops.savings_earn_old_signers where uid = $1 order by replaced_at',
        [uid],
      );
      return {
        due: due.rows[0]?.due === true,
        old: old.rows.map((o) => ({ publicKey: o.public_key, signerId: o.signer_id, emptiedAt: o.emptied_at?.toISOString() ?? null })),
      };
    });
  }

  async replaceSigner(uid: string, next: StoredEarnSigner, copy: StoredEarnKeyCopy, requireBackup: boolean): Promise<ReplaceSignerOutcome> {
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockSigner(c, uid);
      const due = await c.query<{ due: boolean }>('select ops.savings_earn_key_due($1) as due', [uid]);
      if (!due.rows[0]?.due) return 'not_due';
      if (requireBackup) {
        const held = await c.query(
          `select 1 from ops.recovery_vault_items i join ops.recovery_vaults v on v.vault_id = i.vault_id
            where v.uid = $1 and v.status = 'CURRENT' and v.ready_at is not null and i.kind = 'EARN' and i.ref = $2`,
          [uid, next.publicKey],
        );
        if (!held.rowCount) return 'not_backed_up';
      }
      const used = await c.query('select 1 from ops.savings_earn_old_signers where uid = $1 and signer_id = $2', [uid, next.signerId]);
      if (used.rowCount) return 'used_before';
      const open = await c.query("select 1 from ops.savings_earn_operations where uid = $1 and state in ('AUTHORIZED', 'SUBMISSION_UNKNOWN') limit 1", [uid]);
      if (open.rowCount) return 'busy';
      await c.query("update ops.savings_earn_operations set state = 'SUPERSEDED', reason = 'key_replaced', updated_at = now() where uid = $1 and state = 'AWAITING_AUTHORIZATION'", [uid]);
      await c.query('insert into ops.savings_earn_old_signers(signer_id, uid, public_key) select signer_id, uid, public_key from ops.savings_earn_signers where uid = $1', [uid]);
      await c.query('update ops.savings_earn_signers set public_key = $2, signer_id = $3, empty_at = null, created_at = now(), updated_at = now() where uid = $1', [uid, next.publicKey, next.signerId]);
      await c.query('delete from ops.savings_earn_key_copies where uid = $1', [uid]);
      await c.query(
        `insert into ops.savings_earn_key_copies(uid, copy_id, kind, ref_id, wrapped_key, wrap_iv, ephemeral_pub)
         values ($1, $2, $3, $4, $5, $6, null)`,
        [uid, copy.copyId, copy.kind, copy.refId, copy.wrappedKey, copy.wrapIv],
      );
      return 'replaced';
    });
  }

  async markOldSigner(uid: string, signerId: string, emptiedAt: string | null): Promise<boolean> {
    return withUserTx(this.pool, uid, async (c) => {
      await this.lockSigner(c, uid);
      const { rowCount } = await c.query(
        `update ops.savings_earn_old_signers set emptied_at = $3 where uid = $1 and signer_id = $2 and ($3::timestamptz is null or not exists (
           select 1 from ops.savings_earn_operations
            where uid = $1 and state = any($4) and case when verb = 'ADD' then recipient_address else refund_address end = $2))`,
        [uid, signerId, emptiedAt, OPEN_STATES],
      );
      return (rowCount ?? 0) > 0;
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
      verb: r.verb as EarnVerb,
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
      counterpartyUid: r.counterparty_uid ? String(r.counterparty_uid) : null,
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
      settledUnits: r.settled_units ? String(r.settled_units) : null,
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
        const { copies } = await this.copiesAndKit(c, uid);
        if (!passkeyReady(copies)) return { kind: 'backups_missing' };
        await c.query('update ops.savings_earn_signers set empty_at = null where uid = $1', [uid]);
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
          signed_quote_json, requested_deadline, quote_deadline, occurred_at, updated_at, counterparty_uid
        ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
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
          op.counterpartyUid,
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

  async confirmDeposit(uid: string, id: string, shares: string, nowIso: string, settledUnits?: string): Promise<StoredEarnOperation | null> {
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
        "update ops.savings_earn_operations set state = 'CONFIRMED', reason = null, updated_at = $3, settled_units = $4 where uid = $1 and id = $2 returning *",
        [uid, id, nowIso, settledUnits ?? null],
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

  async findRecipient(uid: string, by: RecipientLookup): Promise<ConfidentialRecipient | null> {
    return withUserTx(this.pool, uid, async (c) => {
      let account: string | null = null;
      if ('query' in by) {
        const asked = classifyRecipient(by.query);
        account = asked.by === 'account'
          ? asked.value
          : (await c.query<{ account_id: string }>(`select account_id from ${asked.by === 'handle' ? 'ops.resolve_recipient' : 'ops.resolve_recipient_by_phone'}($1)`, [asked.value])).rows[0]?.account_id ?? null;
        if (!account) return null;
      }
      const { rows } = await c.query<{ uid: string; handle: string | null; display_name: string | null; ref: string | null; signer_id: string | null; sender_held: boolean }>(
        'select * from ops.confidential_recipient($1, $2, $3)',
        [account, 'ref' in by ? by.ref : null, 'uid' in by ? by.uid : null],
      );
      const r = rows[0];
      return r ? { uid: r.uid, handle: r.handle, displayName: r.display_name, ref: r.ref, signerId: r.signer_id, senderHeld: r.sender_held } : null;
    });
  }

  async listPeople(uid: string, limit: number): Promise<ConfidentialPerson[]> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{ id: string; received: boolean; units: string; person: string | null; occurred_at: Date }>('select * from ops.my_confidential_people($1)', [limit]);
      return rows.map((r) => ({ id: r.id, received: r.received, units: r.units, person: r.person, occurredAt: r.occurred_at.toISOString() }));
    });
  }

  async listMoves(uid: string): Promise<ConfidentialMove[]> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{ id: string; kind: ConfidentialMove['kind']; from_asset: string | null; to_asset: string | null; amount_units: string; out_units: string; decimals: number; label: string | null; at: Date }>('select * from ops.my_confidential_moves()');
      return rows.map((r) => ({ id: r.id, kind: r.kind, fromAsset: r.from_asset, toAsset: r.to_asset, amountUnits: r.amount_units, outUnits: r.out_units, decimals: r.decimals, label: r.label, at: r.at.toISOString() }));
    });
  }

  async linkRequest(uid: string, requestId: string, operationId: string): Promise<boolean> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{ ok: boolean }>('select ops.begin_confidential_request_payment($1, $2) as ok', [requestId, operationId]);
      return rows[0]?.ok === true;
    });
  }

  async linkPending(uid: string, paymentId: string, operationId: string): Promise<boolean> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{ ok: boolean }>('select ops.begin_confidential_pending($1, $2) as ok', [paymentId, operationId]);
      return rows[0]?.ok === true;
    });
  }

  async holdSend(uid: string, input: HoldSendInput): Promise<HeldSend> {
    try {
      return await withUserTx(this.pool, uid, async (c) => {
        const found = (await c.query<{ account_id: string }>('select account_id from ops.resolve_recipient($1)', [input.to])).rows[0];
        if (!found) throw new SavingsError('ACCOUNT_NOT_READY', 'recipient cannot receive');
        const paymentId = randomBytes(16).toString('hex');
        const claim = randomBytes(32).toString('base64url');
        const { rows } = input.moneyRequestId
          ? await c.query<{ payment_id: string; expires_at: string }>('select * from ops.hold_confidential_request($1, $2, $3, $4, $5, $6)', [paymentId, input.clientId, input.moneyRequestId, found.account_id, input.units, claim])
          : await c.query<{ payment_id: string; expires_at: string }>('select * from ops.create_confidential_pending($1, $2, $3, $4, $5)', [paymentId, input.clientId, found.account_id, input.units, claim]);
        return { paymentId: rows[0]!.payment_id, expiresAt: Number(rows[0]!.expires_at) };
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : '';
      if (reason === 'PENDING_LIMIT' || reason === 'PENDING_CONFLICT') throw new SavingsError('OPERATION_IN_PROGRESS', 'too many waiting payments');
      if (reason === 'PENDING_RECIPIENT_UNKNOWN') throw new SavingsError('ACCOUNT_NOT_READY', 'recipient cannot receive');
      throw err;
    }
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

  async setEarnOn(uid: string, on: boolean): Promise<void> {
    await withUserTx(this.pool, uid, (c) => c.query('update ops.savings_earn_signers set earn_on = $2, updated_at = now() where uid = $1', [uid, on]));
  }

  async markEmpty(uid: string, emptyAt: string | null): Promise<void> {
    await withUserTx(this.pool, uid, async (c) => {
      await this.lockSigner(c, uid);
      await c.query(
        `update ops.savings_earn_signers set empty_at = $2 where uid = $1 and ($2::timestamptz is null or not exists (
           select 1 from ops.savings_earn_operations where uid = $1 and state = any($3)))`,
        [uid, emptyAt, OPEN_STATES],
      );
    });
  }
}

export class InMemoryNearConfidentialEarnStore implements NearConfidentialEarnStore {
  readonly publicAccounts = new Map<string, string>();
  readonly publicArrivals = new Map<string, { txHash: string; units: bigint }>();

  async publicAccount(uid: string): Promise<string | null> {
    return this.publicAccounts.get(uid) ?? null;
  }

  async publicArrival(uid: string, hashes: string[], atLeast: string): Promise<string | null> {
    const seen = this.publicArrivals.get(uid);
    return seen && hashes.includes(seen.txHash) && seen.units >= BigInt(atLeast) ? seen.txHash : null;
  }

  private readonly signers = new Map<string, StoredEarnSigner>();
  private readonly copies = new Map<string, Map<string, StoredEarnKeyCopy>>();
  private readonly ops = new Map<string, StoredEarnOperation>();
  private readonly kits = new Map<string, string | null>();

  private readonly due = new Set<string>();
  private readonly old = new Map<string, ReplacedEarnSigner[]>();

  setKeyDue(uid: string): void {
    this.due.add(uid);
  }

  async keyState(uid: string): Promise<EarnKeyState> {
    return { due: this.due.has(uid), old: (this.old.get(uid) ?? []).map((o) => ({ ...o })) };
  }

  async replaceSigner(uid: string, next: StoredEarnSigner, copy: StoredEarnKeyCopy): Promise<ReplaceSignerOutcome> {
    const current = this.signers.get(uid);
    if (!current || !this.due.has(uid)) return 'not_due';
    const old = this.old.get(uid) ?? [];
    if (old.some((o) => o.signerId === next.signerId)) return 'used_before';
    const open = this.openOperation(uid);
    if (open && (open.state === 'AUTHORIZED' || open.state === 'SUBMISSION_UNKNOWN')) return 'busy';
    if (open?.state === 'AWAITING_AUTHORIZATION') this.ops.set(open.id, { ...open, state: 'SUPERSEDED', reason: 'key_replaced' });
    this.old.set(uid, [...old, { publicKey: current.publicKey, signerId: current.signerId, emptiedAt: null }]);
    this.signers.set(uid, { ...next, earnOn: current.earnOn });
    this.copies.set(uid, new Map([[copy.copyId, copy]]));
    this.due.delete(uid);
    return 'replaced';
  }

  async markOldSigner(uid: string, signerId: string, emptiedAt: string | null): Promise<boolean> {
    const entry = this.old.get(uid)?.find((o) => o.signerId === signerId);
    const open = this.openOperation(uid);
    if (!entry || (emptiedAt !== null && open && accountOfOperation(open) === signerId)) return false;
    entry.emptiedAt = emptiedAt;
    return true;
  }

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
    if (options.requireBackups && !passkeyReady([...(this.copies.get(uid)?.values() ?? [])])) {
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

  async confirmDeposit(uid: string, id: string, shares: string, nowIso: string, settledUnits?: string): Promise<StoredEarnOperation | null> {
    const op = this.ops.get(id);
    if (!op || op.uid !== uid) return null;
    const all = [...this.ops.values()].filter((o) => o.uid === uid);
    if (!depositArrived(op, all, shares)) return null;
    const next: StoredEarnOperation = { ...op, state: 'CONFIRMED', reason: null, updatedAt: nowIso, settledUnits: settledUnits ?? null };
    this.ops.set(id, next);
    return { ...next };
  }

  async listOperations(uid: string, limit: number): Promise<StoredEarnOperation[]> {
    return [...this.ops.values()]
      .filter((op) => op.uid === uid && !isReservation(op))
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))
      .slice(0, Math.max(1, limit));
  }

  readonly people = new Map<string, { handle: string; displayName: string | null; ref: string }>();

  async findRecipient(_uid: string, by: RecipientLookup): Promise<ConfidentialRecipient | null> {
    for (const [uid, p] of this.people) {
      if ('ref' in by ? p.ref !== by.ref : 'uid' in by ? uid !== by.uid : p.handle !== by.query.replace(/^@/, '')) continue;
      const signer = this.signers.get(uid);
      return { uid, handle: p.handle, displayName: p.displayName, ref: signer ? p.ref : null, signerId: this.due.has(uid) ? null : (signer?.signerId ?? null), senderHeld: false };
    }
    return null;
  }

  async listPeople(uid: string, limit: number): Promise<ConfidentialPerson[]> {
    return [...this.ops.values()]
      .filter((o) => o.verb === 'SEND' && (o.uid === uid || (o.counterpartyUid === uid && o.state === 'CONFIRMED')))
      .slice(0, limit)
      .map((o) => {
        const other = this.people.get(o.uid === uid ? o.counterpartyUid! : o.uid);
        return { id: o.id, received: o.uid !== uid, units: o.amountUnits, person: other ? `@${other.handle}` : null, occurredAt: o.occurredAt };
      });
  }

  async listMoves(uid: string): Promise<ConfidentialMove[]> {
    return [...this.ops.values()]
      .filter((op) => op.uid === uid && op.state === 'CONFIRMED')
      .flatMap((op) => op.verb === 'MOVE' ? [] : [{
        id: op.id, kind: op.verb, fromAsset: op.originAssetId, toAsset: op.destinationAssetId, amountUnits: op.amountUnits,
        outUnits: op.settledUnits ?? op.quotedOutUnits, decimals: op.decimals, label: null, at: op.updatedAt,
      }])
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  async linkPending(): Promise<boolean> {
    return false;
  }

  async holdSend(): Promise<HeldSend> {
    throw new SavingsError('PROVIDER_NOT_CONFIGURED', 'waiting payments need a database');
  }

  async linkRequest(): Promise<boolean> {
    return false;
  }

  async hasUnfinishedOperations(uid: string): Promise<boolean> {
    return this.openOperation(uid) !== null;
  }

  async setEarnOn(uid: string, on: boolean): Promise<void> {
    const signer = this.signers.get(uid);
    if (signer) this.signers.set(uid, { ...signer, earnOn: on });
  }

  async markEmpty(uid: string, emptyAt: string | null): Promise<void> {
    const signer = this.signers.get(uid);
    if (signer && (emptyAt === null || !this.openOperation(uid))) this.signers.set(uid, { ...signer, emptyAt });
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
  | 'NEAR_CONFIDENTIAL_EARN_ENABLED'
  | 'BASE_RPC_PRIMARY_URL'
  | 'BASE_RPC_SECONDARY_URL'
  | 'BSC_RPC_URL'
> &
  Partial<Pick<AppConfig, 'RECOVERY_DESKS' | 'NEAR_CONFIDENTIAL_SENDS_ENABLED'>>;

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
  kitCopy?: EarnKeyCopyInput | null;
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
  into?: EarnPlace;
}

export interface EarnPosition {
  on: boolean;
  decimals: number;
  balanceUnits: string | null;
  earningUnits: string | null;
  earningShares: string | null;
  needsUnlock: boolean;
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
  from?: EarnPlace;
}

export interface EarnSwitchInput {
  on: boolean;
  amountUnits: string;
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
  signedQuote: string;
  obibaFeeBps: number;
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
  private readonly fees: { decide(kind: TransactionKind): Promise<FeeDecision> } | null;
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
      fees?: { decide(kind: TransactionKind): Promise<FeeDecision> };
    } = {},
  ) {
    this.fees = deps.fees ?? null;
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

  private get sendsEnabled(): boolean {
    return this.enabled && this.config.NEAR_CONFIDENTIAL_SENDS_ENABLED === true;
  }

  private async feeFor(verb: EarnVerb): Promise<FeeDecision> {
    const kind = FEE_KIND[verb];
    return this.fees ? this.fees.decide(kind) : decideFee(kind, 0, null);
  }

  private activeSession(signerId: string): EarnSession | null {
    const s = this.sessions.get(signerId);
    if (!s) return null;
    if (s.expiresAtMs <= this.now()) {
      this.sessions.delete(signerId);
      return null;
    }
    return s;
  }

  private async fetchHoldings(
    signerId: string,
  ): Promise<{ ok: true; empty: boolean; units: (assetId: string) => string } | { ok: false; reason: 'needs_unlock' | 'balance_unavailable' }> {
    const session = this.activeSession(signerId);
    if (!session) return { ok: false, reason: 'needs_unlock' };
    const assets = [PRIVATE_USDC_ASSET_ID, defaultEarnInstrument().assetId];
    try {
      const res = await this.client.accountBalances(session.accessToken, assets.map(confidentialImtAssetId));
      const found = new Map(assets.map((id) => [id, res.balances.find((b) => b.tokenId === id)?.available ?? '0']));
      if ([...found.values()].some((v) => !/^\d+$/.test(v))) return { ok: false, reason: 'balance_unavailable' };
      return {
        ok: true,
        empty: [...found.values()].every((v) => BigInt(v) === 0n),
        units: (assetId) => {
          const value = found.get(assetId);
          if (value === undefined) throw new SavingsError('BALANCE_UNAVAILABLE', 'unknown asset');
          return value;
        },
      };
    } catch (err) {
      if (err instanceof OneClickError && err.code === 'SESSION_EXPIRED') {
        this.sessions.delete(signerId);
        return { ok: false, reason: 'needs_unlock' };
      }
      return { ok: false, reason: 'balance_unavailable' };
    }
  }

  private async valuedHoldings(
    signer: StoredEarnSigner,
  ): Promise<{ ok: true; empty: boolean; balance: bigint; shares: string; earning: bigint | null } | { ok: false; reason: 'needs_unlock' | 'balance_unavailable' }> {
    if ((await this.store.keyState(signer.uid)).old.some((o) => o.emptiedAt === null)) return { ok: false, reason: 'balance_unavailable' };
    const held = await this.fetchHoldings(signer.signerId);
    if (!held.ok) return held;
    const gt = defaultEarnInstrument();
    const shares = held.units(gt.assetId);
    const valued = await valueEarnSharesAtPinnedBlock(shares, gt, this.baseRpcA, this.baseRpcB);
    return { ok: true, empty: held.empty, balance: BigInt(held.units(PRIVATE_USDC_ASSET_ID)), shares, earning: valued ? valued.usdcUnits : null };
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
    const verbs: Array<'ADD' | 'SEND' | 'WITHDRAW'> = this.sendsEnabled ? ['ADD', 'SEND', 'WITHDRAW'] : this.enabled ? ['ADD', 'WITHDRAW'] : ['WITHDRAW'];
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
    const held = await this.valuedHoldings(signer);
    if (!held.ok) {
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
        unavailableReason: held.reason,
        needsUnlock: held.reason === 'needs_unlock',
      };
    }
    if (held.empty !== (signer.emptyAt !== null)) {
      await this.store.markEmpty(ctx.uid, held.empty ? new Date(this.now()).toISOString() : null).catch(() => undefined);
    }
    if (held.earning === null) {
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
      availableUnits: (held.balance + held.earning).toString(),
      pendingUnits: '0',
      confirmedUnits: (held.balance + held.earning).toString(),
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
    const [ops, people] = await Promise.all([this.store.listOperations(ctx.uid, limit), this.store.listPeople(ctx.uid, limit)]);
    const names = new Map(people.map((p) => [p.id, p.person]));
    const received = people.filter((p) => p.received).map((p): SavingsHistoryEntry => ({
      id: p.id,
      providerId: this.id,
      verb: 'RECEIVE',
      amountUnits: p.units,
      decimals: PRODUCT_DECIMALS,
      state: 'CONFIRMED',
      txRef: null,
      explorerUrl: null,
      occurredAt: p.occurredAt,
      person: p.person,
      requested: false,
    }));
    const own = ops.flatMap((op): SavingsHistoryEntry[] => op.verb === 'MOVE' ? [] : [{
      id: op.id,
      providerId: this.id,
      verb: op.verb,
      amountUnits: op.verb === 'ADD' || op.verb === 'EARN_ON' ? op.amountUnits : op.quotedOutUnits,
      decimals: op.decimals,
      state: op.state,
      txRef: op.destinationTxHash ?? op.intentHash,
      explorerUrl: op.destinationTxHash ? `https://bscscan.com/tx/${op.destinationTxHash}` : null,
      occurredAt: op.occurredAt,
      person: names.get(op.id) ?? null,
      requested: false,
    }]);
    return [...own, ...received].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt)).slice(0, Math.max(1, limit));
  }

  async readStatement(ctx: SavingsContext, account: SavingsAccountDescriptor, from: Date, to: Date, limit: number): Promise<SavingsStatement> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer || signer.signerId !== account.accountRef) throw new SavingsError('ACCOUNT_NOT_READY', 'no account');
    const { old } = await this.store.keyState(ctx.uid);
    const held = await this.fetchHoldings(signer.signerId);
    const moves = await this.store.listMoves(ctx.uid);
    const book = statementOf(moves, from, to);
    const settled = old.every((o) => o.emptiedAt !== null);
    const emptySince = signer.emptyAt === null ? null : Date.parse(signer.emptyAt);
    const proven = held.ok
      ? BigInt(held.units(PRIVATE_USDC_ASSET_ID)) === book.now.balance && BigInt(held.units(defaultEarnInstrument().assetId)) === book.now.shares
      : emptySince !== null && book.now.balance === 0n && book.now.shares === 0n && moves.every((m) => Date.parse(m.at) <= emptySince);
    return {
      decimals: PRODUCT_DECIMALS,
      complete: settled && proven && book.provable,
      openingUnits: book.opening.balance.toString(),
      closingUnits: book.closing.balance.toString(),
      rows: book.rows.slice(0, limit + 1),
    };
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
    request: SavingsOperationRequest,
  ): Promise<SavingsOperationHandle> {
    assertPersonalScope(ctx);
    if (request.verb !== 'SEND' || !request.recipientAccountRef) throw new SavingsError('UNSUPPORTED_VERB', 'use savings earn quote and withdrawal operations');
    const prepared = await this.prepareSend(ctx, { recipientRef: request.recipientAccountRef, amountUnits: request.amountUnits, requestKey: request.requestKey, moneyRequestId: request.moneyRequestId });
    return {
      providerId: this.id,
      operationId: prepared.operationId,
      state: prepared.state,
      verb: 'SEND',
      amountUnits: prepared.amountIn,
      decimals: PRODUCT_DECIMALS,
      requiresDeviceAuthorization: true,
      deviceFlow: NEAR_CONFIDENTIAL_DEVICE_FLOW,
      txRef: null,
      explorerUrl: null,
    };
  }

  async resolveRecipient(ctx: SavingsContext, query: string): Promise<SavingsRecipientResolution> {
    assertPersonalScope(ctx);
    const found = this.sendsEnabled ? await this.store.findRecipient(ctx.uid, { query }).catch(() => null) : null;
    const own = found?.uid === ctx.uid;
    const ready = Boolean(found?.ref && found.signerId && !own);
    return {
      providerId: this.id,
      accountRef: ready ? found!.ref : null,
      handle: found?.handle ?? null,
      displayName: found?.displayName ?? null,
      ready,
      unavailableReason: ready ? null : !this.sendsEnabled ? 'not_configured' : own ? 'own_account' : found ? 'recipient_setup' : 'unknown_recipient',
    };
  }

  async prepareSend(ctx: SavingsContext, input: { recipientRef: string; amountUnits: string; requestKey: string; moneyRequestId?: string | null; pendingPaymentId?: string | null }): Promise<EarnWithdrawalPrepared> {
    assertPersonalScope(ctx);
    if (!this.sendsEnabled) throw new SavingsError('PROVIDER_NOT_CONFIGURED', 'sending is disabled');
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    if (!/^[1-9]\d*$/.test(input.amountUnits) || BigInt(input.amountUnits) < DUST.BALANCE) throw new SavingsError('UNSUPPORTED_VERB', 'invalid amount');
    if ((await this.store.keyState(ctx.uid)).due) throw new SavingsError('ACCOUNT_NOT_READY', 'the signing key must be replaced first');
    const to = await this.store.findRecipient(ctx.uid, { ref: input.recipientRef });
    if (!to || !to.signerId || to.uid === ctx.uid || to.senderHeld) throw new SavingsError('ACCOUNT_NOT_READY', 'recipient cannot receive');
    const wanted = this.newReservation(ctx.uid, {
      requestKey: input.requestKey,
      verb: 'SEND',
      originKey: 'BALANCE',
      originAssetId: PRIVATE_USDC_ASSET_ID,
      destinationAssetId: PRIVATE_USDC_ASSET_ID,
      amountUnits: input.amountUnits,
      decimals: PRODUCT_DECIMALS,
      recipientAddress: to.signerId,
      refundAddress: signer.signerId,
      requestedDeadline: new Date(this.now() + QUOTE_REQUEST_TTL_MS).toISOString(),
    }, to.uid);
    const prepared = await this.prepareSigned(ctx.uid, signer.signerId, wanted);
    const linked = (!input.moneyRequestId || (await this.store.linkRequest(ctx.uid, input.moneyRequestId, prepared.operationId))) &&
      (!input.pendingPaymentId || (await this.store.linkPending(ctx.uid, input.pendingPaymentId, prepared.operationId)));
    if (!linked) {
      const op = await this.store.getOperation(ctx.uid, prepared.operationId);
      if (op) await this.move(ctx.uid, op, ['AWAITING_AUTHORIZATION'], { state: 'SUPERSEDED', reason: 'request_closed' });
      throw new SavingsError('OPERATION_IN_PROGRESS', 'request cannot be paid');
    }
    return prepared;
  }

  async holdSend(ctx: SavingsContext, input: HoldSendInput): Promise<HeldSend> {
    assertPersonalScope(ctx);
    if (!this.sendsEnabled) throw new SavingsError('PROVIDER_NOT_CONFIGURED', 'sending is disabled');
    if (!(await this.store.getSigner(ctx.uid))) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    if (BigInt(input.units) < DUST.BALANCE) throw new SavingsError('UNSUPPORTED_VERB', 'invalid amount');
    return this.store.holdSend(ctx.uid, input);
  }

  async pendingAuthorization(ctx: SavingsContext): Promise<SavingsAuthorizationChallenge | null> {
    assertPersonalScope(ctx);
    const ops = await this.store.listOperations(ctx.uid, 20);
    const now = this.now();
    const pending = ops.find((op) => (op.verb === 'WITHDRAW' || op.verb === 'SEND') && op.state === 'AWAITING_AUTHORIZATION' && op.authExpiresAt && Date.parse(op.authExpiresAt) > now);
    if (!pending || !pending.intentPayloadJson || !pending.authExpiresAt) return null;
    return {
      providerId: this.id,
      requestId: pending.id,
      digest: pending.id,
      stage: pending.verb === 'SEND' ? 'send_intent' : 'withdraw_intent',
      expiresAt: pending.authExpiresAt,
      payload: {
        intentStandard: 'raw_ed25519',
        intentPayload: pending.intentPayloadJson,
        destinationAddress: pending.recipientAddress,
        destinationKey: pending.originKey,
        quotedOutUnits: pending.quotedOutUnits,
        minOutUnits: pending.minOutUnits,
        ...(pending.verb === 'SEND' ? { signedQuote: pending.signedQuoteJson, amountUnits: pending.amountUnits } : {}),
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
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) return false;
    const { old } = await this.store.keyState(ctx.uid);
    return [signer.signerId, ...old.map((o) => o.signerId)].map((id) => this.sessions.delete(id)).some(Boolean);
  }

  async issueSignerChallenge(ctx: SavingsContext, publicKey: string): Promise<{ challenge: string; expiresAt: string }> {
    assertPersonalScope(ctx);
    if (!this.enabled) throw new SavingsError('PROVIDER_NOT_CONFIGURED', 'earn is disabled');
    const signerId = deriveEd25519SignerId(publicKey);
    if (!signerId) throw new SavingsError('ACCOUNT_NOT_READY', 'invalid signer public key');
    const existing = await this.store.getSigner(ctx.uid);
    if (existing && !(await this.store.keyState(ctx.uid)).due) throw new SavingsError('ILLEGAL_TRANSITION', 'signer already registered');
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
    const kitCopy = input.kitCopy ?? null;
    if (input.passkeyCopy.kind !== 'passkey' || (kitCopy && kitCopy.kind !== 'kit')) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'a passkey copy is required');
    }
    for (const copy of kitCopy ? [input.passkeyCopy, kitCopy] : [input.passkeyCopy]) {
      assertNonEmptyOpaque(copy.copyId, 'copyId');
      assertNonEmptyOpaque(copy.refId, 'refId');
      assertNonEmptyOpaque(copy.wrappedKey, 'wrappedKey');
      assertNonEmptyOpaque(copy.wrapIv, 'wrapIv');
    }
    if (kitCopy) {
      assertNonEmptyOpaque(kitCopy.ephemeralPub ?? '', 'ephemeralPub');
      const activeKit = await this.store.getActiveRecoveryKitPublicKey(ctx.uid);
      if (!activeKit || kitCopy.refId !== activeKit) {
        throw new SavingsError('ACCOUNT_NOT_READY', 'recovery kit copy must match active kit');
      }
    }
    this.challenges.delete(ctx.uid);
    const nowIso = new Date(this.now()).toISOString();
    const created = await this.store.createSignerWithCopies(
      ctx.uid,
      { uid: ctx.uid, publicKey: input.publicKey, signerId, earnOn: false, emptyAt: null, createdAt: nowIso },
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
        ...(kitCopy
          ? [
              {
                uid: ctx.uid,
                copyId: kitCopy.copyId,
                kind: 'kit' as const,
                refId: kitCopy.refId,
                wrappedKey: kitCopy.wrappedKey,
                wrapIv: kitCopy.wrapIv,
                ephemeralPub: kitCopy.ephemeralPub ?? null,
                createdAt: nowIso,
              },
            ]
          : []),
      ],
    );
    if (!created) throw new SavingsError('ILLEGAL_TRANSITION', 'signer already registered');
    return { publicKey: input.publicKey, signerId };
  }

  async readSignerRecord(ctx: SavingsContext): Promise<{ signer: StoredEarnSigner | null; copies: StoredEarnKeyCopy[]; keys: EarnKeyState }> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) return { signer: null, copies: [], keys: { due: false, old: [] } };
    const copies = await this.store.listKeyCopies(ctx.uid);
    return { signer, copies, keys: await this.store.keyState(ctx.uid) };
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
      const signer = await this.store.getSigner(ctx.uid);
      if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
      const held = await this.fetchHoldings(signer.signerId);
      if (!held.ok) throw new SavingsError('BALANCE_UNAVAILABLE', 'cannot remove last key copy while balance is unknown');
      if (!held.empty) throw new SavingsError('ILLEGAL_TRANSITION', 'cannot remove last key copy while balance is positive');
      outcome = await this.store.removeKeyCopy(ctx.uid, copyId, true);
    }
    if (outcome === 'unfinished') throw new SavingsError('ILLEGAL_TRANSITION', 'cannot remove last key copy with unfinished operation');
    return outcome === 'deleted';
  }

  private async keyInUse(uid: string, signer: StoredEarnSigner, signedData: unknown): Promise<{ publicKey: string; signerId: string }> {
    const claimed = signedData && typeof signedData === 'object' ? (signedData as { public_key?: unknown }).public_key : null;
    if (claimed === signer.publicKey) return signer;
    return (await this.store.keyState(uid)).old.find((o) => o.publicKey === claimed) ?? signer;
  }

  async authenticateSession(ctx: SavingsContext, signedData: unknown): Promise<{ authenticated: boolean; expiresAt: string }> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    const key = await this.keyInUse(ctx.uid, signer, signedData);
    const checked = validateRawEd25519MultiPayload(signedData, {
      signerId: key.signerId,
      verifyingContract: 'intents.near',
      emptyIntents: true,
    });
    if (!checked.ok) throw new SavingsError('ACCOUNT_NOT_READY', `invalid session signature (${checked.reason})`);
    if (checked.payload.public_key !== key.publicKey) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'signer public key mismatch');
    }
    if (!verifyEd25519Signature(key.publicKey, checked.payload.payload, checked.payload.signature)) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'invalid ed25519 signature');
    }
    const auth = await this.client.authenticate(checked.payload);
    const expiresAtMs = this.now() + Math.max(60, auth.expiresIn) * 1000;
    this.sessions.set(key.signerId, {
      signerId: key.signerId,
      accessToken: auth.accessToken,
      expiresAtMs,
    });
    void this.recoverOperations(ctx).catch(() => undefined);
    return { authenticated: true, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  private async assertDepositKeyBackupsReady(uid: string): Promise<void> {
    if (!passkeyReady(await this.store.listKeyCopies(uid))) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'a passkey copy is required before depositing');
    }
  }

  private newReservation(
    uid: string,
    fields: Pick<
      StoredEarnOperation,
      'requestKey' | 'verb' | 'originKey' | 'originAssetId' | 'destinationAssetId' | 'amountUnits' | 'decimals' | 'recipientAddress' | 'refundAddress' | 'requestedDeadline'
    >,
    counterpartyUid: string | null = null,
  ): StoredEarnOperation {
    const nowIso = new Date(this.now()).toISOString();
    return {
      ...fields,
      counterpartyUid,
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
        throw new SavingsError('ACCOUNT_NOT_READY', 'a passkey copy is required before depositing');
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
      op.originAssetId === wanted.originAssetId &&
      op.destinationAssetId === wanted.destinationAssetId &&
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
    if ((await this.store.keyState(ctx.uid)).due) throw new SavingsError('ACCOUNT_NOT_READY', 'the signing key must be replaced first');
    if (!input.dry && !input.requestKey) throw new SavingsError('UNSUPPORTED_VERB', 'requestKey is required');

    const origin = findSavingsRoute(input.originKey);
    if (!origin) throw new SavingsError('UNSUPPORTED_VERB', 'unsupported deposit origin');
    if (!/^[1-9]\d*$/.test(input.amountUnits)) throw new SavingsError('UNSUPPORTED_VERB', 'invalid amount');
    if (!validRefundAddress(origin.chain, input.refundAddress) || (origin.key === PUBLIC_BALANCE_KEY && input.refundAddress !== (await this.store.publicAccount(ctx.uid)))) {
      throw new SavingsError('UNSUPPORTED_VERB', 'invalid refund address');
    }

    const into = placeAsset(input.into ?? 'EARN');
    const requestedDeadline = new Date(this.now() + QUOTE_REQUEST_TTL_MS).toISOString();
    const body = buildConfidentialEarnDepositQuote({
      dry: input.dry,
      originAssetId: origin.assetId,
      amount: input.amountUnits,
      refundAddress: input.refundAddress,
      confidentialRecipient: signer.signerId,
      deadlineIso: requestedDeadline,
      destinationAssetId: into,
      confidentiality: 'basic',
      ...(origin.depositMode ? { depositMode: origin.depositMode } : {}),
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
      destinationAssetId: into,
      amountUnits: input.amountUnits,
      decimals: origin.decimals,
      recipientAddress: signer.signerId,
      refundAddress: input.refundAddress,
      requestedDeadline,
    });
    const replayed = await this.store.findOperationByRequestKey(ctx.uid, wanted.requestKey);
    if (!replayed && !this.activeSession(signer.signerId)) throw new SavingsError('NEEDS_UNLOCK', 'unlock before adding money');
    const existing = replayed ?? (await this.reserve(ctx.uid, wanted, true));
    const op = existing
      ? await this.replayable(ctx.uid, existing, wanted)
      : await this.fill(ctx.uid, wanted, async () => {
          const held = await this.fetchHoldings(signer.signerId);
          if (!held.ok) {
            throw new SavingsError(held.reason === 'needs_unlock' ? 'NEEDS_UNLOCK' : 'BALANCE_UNAVAILABLE', 'starting balance is unknown');
          }
          const { res, quoteDeadline } = await requestQuote();
          return {
            quotedOutUnits: String(res.quote.amountOut),
            minOutUnits: String(res.quote.minAmountOut),
            depositAddress: String(res.quote.depositAddress),
            depositMemo: res.quote.depositMemo ? String(res.quote.depositMemo) : null,
            signedQuoteJson: JSON.stringify(res),
            quoteDeadline,
            preBalanceShares: held.units(into),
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
    const own = input.destinationKey === PUBLIC_BALANCE_KEY;
    const dest = own ? findSavingsRoute(PUBLIC_BALANCE_KEY) : findBnbConfidentialOrigin(input.destinationKey);
    if (!dest) throw new SavingsError('UNSUPPORTED_VERB', 'unsupported destination asset');
    if (!/^[1-9]\d*$/.test(input.shareAmountUnits)) throw new SavingsError('UNSUPPORTED_VERB', 'invalid amount');
    if (own ? input.destinationAddress !== (await this.store.publicAccount(ctx.uid)) : !validRefundAddress('evm', input.destinationAddress)) {
      throw new SavingsError('UNSUPPORTED_VERB', 'invalid destination address');
    }

    const requestedDeadline = new Date(this.now() + QUOTE_REQUEST_TTL_MS).toISOString();
    const wanted = this.newReservation(ctx.uid, {
      requestKey: input.requestKey,
      verb: 'WITHDRAW',
      originKey: dest.key,
      originAssetId: placeAsset(input.from ?? 'EARN'),
      destinationAssetId: dest.assetId,
      amountUnits: input.shareAmountUnits,
      decimals: dest.decimals,
      recipientAddress: input.destinationAddress,
      refundAddress: signer.signerId,
      requestedDeadline,
    });
    return this.prepareSigned(ctx.uid, signer.signerId, wanted);
  }

  async prepareSwitch(ctx: SavingsContext, input: EarnSwitchInput): Promise<EarnWithdrawalPrepared> {
    assertPersonalScope(ctx);
    if (input.on && !this.enabled) throw new SavingsError('PROVIDER_NOT_CONFIGURED', 'earn is disabled');
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    if (!/^[1-9]\d*$/.test(input.amountUnits)) throw new SavingsError('UNSUPPORTED_VERB', 'invalid amount');
    if (input.on && BigInt(input.amountUnits) < EARN_ON_MINIMUM) throw new SavingsError('UNSUPPORTED_VERB', 'amount below the earn minimum');
    const wanted = this.newReservation(ctx.uid, {
      requestKey: input.requestKey,
      verb: input.on ? 'EARN_ON' : 'EARN_OFF',
      originKey: input.on ? 'BALANCE' : 'EARN',
      originAssetId: placeAsset(input.on ? 'BALANCE' : 'EARN'),
      destinationAssetId: placeAsset(input.on ? 'EARN' : 'BALANCE'),
      amountUnits: input.amountUnits,
      decimals: PRODUCT_DECIMALS,
      recipientAddress: signer.signerId,
      refundAddress: signer.signerId,
      requestedDeadline: new Date(this.now() + QUOTE_REQUEST_TTL_MS).toISOString(),
    });
    return this.prepareSigned(ctx.uid, signer.signerId, wanted);
  }

  async replaceSigner(
    ctx: SavingsContext,
    input: { publicKey: string; challenge: string; signature: string; previousSignature: string; passkeyCopy: EarnKeyCopyInput },
  ): Promise<{ publicKey: string; signerId: string }> {
    assertPersonalScope(ctx);
    const current = await this.store.getSigner(ctx.uid);
    if (!current) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    const pending = this.challenges.get(ctx.uid);
    if (!pending || pending.expiresAtMs <= this.now() || pending.challenge !== input.challenge || pending.publicKey !== input.publicKey) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'invalid or expired signer challenge');
    }
    this.challenges.delete(ctx.uid);
    const signerId = deriveEd25519SignerId(input.publicKey);
    if (!signerId || signerId === current.signerId) throw new SavingsError('ACCOUNT_NOT_READY', 'invalid signer public key');
    if (!verifyEd25519Signature(input.publicKey, input.challenge, input.signature) || !verifyEd25519Signature(current.publicKey, input.challenge, input.previousSignature)) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'invalid signer signature');
    }
    const copy = input.passkeyCopy;
    if (copy.kind !== 'passkey') throw new SavingsError('ACCOUNT_NOT_READY', 'a passkey copy is required');
    for (const [value, field] of [[copy.copyId, 'copyId'], [copy.refId, 'refId'], [copy.wrappedKey, 'wrappedKey'], [copy.wrapIv, 'wrapIv']] as const) assertNonEmptyOpaque(value, field);
    const nowIso = new Date(this.now()).toISOString();
    const outcome = await this.store.replaceSigner(
      ctx.uid,
      { uid: ctx.uid, publicKey: input.publicKey, signerId, earnOn: current.earnOn, emptyAt: null, createdAt: nowIso },
      { uid: ctx.uid, copyId: copy.copyId, kind: 'passkey', refId: copy.refId, wrappedKey: copy.wrappedKey, wrapIv: copy.wrapIv, ephemeralPub: null, createdAt: nowIso },
      this.config.RECOVERY_DESKS !== undefined,
    );
    if (outcome === 'busy') throw new SavingsError('OPERATION_IN_PROGRESS', 'another operation is in progress');
    if (outcome !== 'replaced') throw new SavingsError('ILLEGAL_TRANSITION', `signer was not replaced (${outcome})`);
    return { publicKey: input.publicKey, signerId };
  }

  async prepareMove(ctx: SavingsContext, input: { fromPublicKey: string; place: EarnPlace; requestKey: string }): Promise<EarnWithdrawalPrepared | null> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    const from = (await this.store.keyState(ctx.uid)).old.find((o) => o.publicKey === input.fromPublicKey);
    if (!signer || !from) throw new SavingsError('ACCOUNT_NOT_READY', 'key not found');
    const held = await this.fetchHoldings(from.signerId);
    if (!held.ok) throw new SavingsError(held.reason === 'needs_unlock' ? 'NEEDS_UNLOCK' : 'BALANCE_UNAVAILABLE', 'balance is unknown');
    const units = held.units(placeAsset(input.place));
    if (BigInt(units) < DUST[input.place]) return null;
    const wanted = this.newReservation(ctx.uid, {
      requestKey: input.requestKey,
      verb: 'MOVE',
      originKey: input.place,
      originAssetId: placeAsset(input.place),
      destinationAssetId: placeAsset(input.place),
      amountUnits: units,
      decimals: input.place === 'EARN' ? 18 : PRODUCT_DECIMALS,
      recipientAddress: signer.signerId,
      refundAddress: from.signerId,
      requestedDeadline: new Date(this.now() + QUOTE_REQUEST_TTL_MS).toISOString(),
    });
    return this.prepareSigned(ctx.uid, from.signerId, wanted);
  }

  async finishMove(ctx: SavingsContext, fromPublicKey: string): Promise<boolean> {
    assertPersonalScope(ctx);
    const from = (await this.store.keyState(ctx.uid)).old.find((o) => o.publicKey === fromPublicKey);
    if (!from) throw new SavingsError('ACCOUNT_NOT_READY', 'key not found');
    const held = await this.fetchHoldings(from.signerId);
    if (!held.ok) return false;
    const left = (['BALANCE', 'EARN'] as const).some((place) => BigInt(held.units(placeAsset(place))) >= DUST[place]);
    return left ? false : this.store.markOldSigner(ctx.uid, from.signerId, new Date(this.now()).toISOString());
  }

  async setEarnOn(ctx: SavingsContext, on: boolean): Promise<boolean> {
    assertPersonalScope(ctx);
    if (on && !this.enabled) throw new SavingsError('PROVIDER_NOT_CONFIGURED', 'earn is disabled');
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    if (on && !(await this.hasEarnMoney(signer))) throw new SavingsError('ILLEGAL_TRANSITION', 'no money in earn');
    await this.store.setEarnOn(ctx.uid, on);
    return on;
  }

  private async hasEarnMoney(signer: StoredEarnSigner): Promise<boolean> {
    const moves = await this.store.listOperations(signer.uid, 25);
    if (moves.some((op) => op.verb === 'EARN_ON' && ON_THE_WAY.has(op.state))) return true;
    const held = await this.fetchHoldings(signer.signerId);
    return held.ok && BigInt(held.units(placeAsset('EARN'))) >= DUST.EARN;
  }

  async readPosition(ctx: SavingsContext): Promise<EarnPosition> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    const unknown = { on: signer?.earnOn ?? false, decimals: PRODUCT_DECIMALS, balanceUnits: null, earningUnits: null, earningShares: null };
    if (!signer) return { ...unknown, needsUnlock: false };
    const held = await this.valuedHoldings(signer);
    if (!held.ok) return { ...unknown, needsUnlock: held.reason === 'needs_unlock' };
    return {
      on: signer.earnOn,
      decimals: PRODUCT_DECIMALS,
      balanceUnits: held.balance.toString(),
      earningUnits: held.earning === null ? null : held.earning.toString(),
      earningShares: held.shares,
      needsUnlock: false,
    };
  }

  private async prepareSigned(uid: string, signerId: string, wanted: StoredEarnOperation): Promise<EarnWithdrawalPrepared> {
    const existing = await this.reserve(uid, wanted, false);
    const op = existing
      ? await this.replayable(uid, existing, wanted)
      : await this.fill(uid, wanted, () => this.prepareWithdrawalIntent(signerId, wanted.destinationAssetId, wanted));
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
      signedQuote: op.signedQuoteJson,
      obibaFeeBps: chargedBps((JSON.parse(op.signedQuoteJson) as QuoteResponse).quoteRequest),
    };
  }

  private async prepareWithdrawalIntent(
    signerId: string,
    destinationAssetId: string,
    op: StoredEarnOperation,
  ): Promise<Omit<OperationPatch, 'updatedAt'>> {
    const fee = await this.feeFor(op.originKey === PUBLIC_BALANCE_KEY ? 'MOVE' : op.verb);
    const body = buildConfidentialEarnRedeemQuote({
      dry: false,
      earnAssetId: op.originAssetId,
      destinationAssetId,
      amount: op.amountUnits,
      confidentialAccountId: signerId,
      recipient: op.recipientAddress,
      recipientType: op.verb === 'WITHDRAW' ? 'DESTINATION_CHAIN' : 'CONFIDENTIAL_INTENTS',
      deadlineIso: op.requestedDeadline,
      confidentiality: 'basic',
      ...(op.verb === 'SEND' ? { slippageBps: 0 } : {}),
      ...appFeesOf(fee),
    });
    const res = await this.client.quote(body);
    this.verifiedQuote(res, body, [op.originAssetId], false);
    if (((op.verb === 'MOVE' || op.verb === 'SEND') && String(res.quote.amountOut) !== op.amountUnits) || (op.verb === 'SEND' && String(res.quote.minAmountOut) !== op.amountUnits)) throw new SavingsError('ILLEGAL_TRANSITION', 'the full amount must arrive');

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
      earnAssetId: op.originAssetId,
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
      recipientType: op.verb === 'WITHDRAW' ? 'DESTINATION_CHAIN' : 'CONFIDENTIAL_INTENTS',
      confidentiality: 'basic',
      ...(op.verb === 'WITHDRAW' ? { appFees: parsed.quoteRequest?.appFees as QuoteRequest['appFees'] } : {}),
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
    if (!op || op.verb === 'ADD') throw new SavingsError('ACCOUNT_NOT_READY', 'operation not found');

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

    const from = op.verb === 'MOVE' ? (await this.store.keyState(ctx.uid)).old.find((o) => o.signerId === op.refundAddress) : signer;
    if (!from || (op.verb === 'MOVE' && op.recipientAddress !== signer.signerId)) throw new SavingsError('ACCOUNT_NOT_READY', 'operation belongs to another key');
    const checked = validateRawEd25519MultiPayload(signedData, {
      signerId: from.signerId,
      verifyingContract: 'intents.far',
    });
    if (!checked.ok) throw new SavingsError('ACCOUNT_NOT_READY', `invalid signature payload (${checked.reason})`);
    if (checked.payload.public_key !== from.publicKey) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'signer public key mismatch');
    }
    if (checked.payload.payload !== op.intentPayloadJson) {
      throw new SavingsError('ILLEGAL_TRANSITION', 'signed payload does not match stored intent');
    }
    if (!verifyEd25519Signature(from.publicKey, op.intentPayloadJson, checked.payload.signature)) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'invalid ed25519 signature');
    }
    this.verifyStoredWithdrawalQuote(op, from.signerId);
    if (op.verb === 'SEND' && !(await this.sendAllowed(ctx.uid, op))) {
      await this.move(ctx.uid, op, ['AWAITING_AUTHORIZATION'], { state: 'FAILED', reason: 'recipient_changed' });
      throw new SavingsError('ACCOUNT_NOT_READY', 'recipient cannot receive');
    }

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

  private async sendAllowed(uid: string, op: StoredEarnOperation): Promise<boolean> {
    if (!this.sendsEnabled || (await this.store.keyState(uid)).due) return false;
    const to = await this.store.findRecipient(uid, { uid: op.counterpartyUid! });
    return to !== null && !to.senderHeld && to.uid === op.counterpartyUid && to.signerId === op.recipientAddress;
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
      if (op.verb !== 'ADD') return close('FAILED', 'not_submitted');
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
      await this.store.markEmpty(ctx.uid, null);
      await this.store.markOldSigner(ctx.uid, accountOfOperation(op), null);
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
    const arrived = statusRes.swapDetails?.amountOut;
    const settledUnits = typeof arrived === 'string' && /^[1-9]\d{0,38}$/.test(arrived) ? arrived : undefined;

    if (current.verb === 'ADD') {
      const held = await this.fetchHoldings(accountOfOperation(current));
      if (!held.ok) return waiting(held.reason);
      const confirmed = await this.store.confirmDeposit(ctx.uid, current.id, held.units(current.destinationAssetId), new Date(this.now()).toISOString(), settledUnits);
      return confirmed ? settled(confirmed) : waiting('awaiting_confidential_balance');
    }

    if (current.verb !== 'WITHDRAW') {
      const moved = await this.move(ctx.uid, current, ['SUBMITTED'], { state: 'CONFIRMED', reason: null, settledUnits });
      return moved ? settled(moved) : waiting('state_changed');
    }

    if (current.originKey === PUBLIC_BALANCE_KEY) {
      const details = statusRes.swapDetails as { destinationChainTxHashes?: Array<{ hash?: unknown }>; nearTxHashes?: unknown[] } | undefined;
      const hashes = [...(details?.destinationChainTxHashes ?? []).map((h) => h.hash), ...(details?.nearTxHashes ?? [])].filter((h): h is string => typeof h === 'string');
      const arrivedTx = await this.store.publicArrival(ctx.uid, hashes, current.minOutUnits);
      if (!arrivedTx) return waiting('awaiting_public_balance');
      const moved = await this.move(ctx.uid, current, ['SUBMITTED'], { state: 'CONFIRMED', reason: null, destinationTxHash: arrivedTx, settledUnits });
      return moved ? settled(moved) : waiting('state_changed');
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
    const confirmed = await this.move(ctx.uid, current, ['SUBMITTED'], { state: 'CONFIRMED', reason: null, destinationTxHash: destTx, settledUnits });
    return confirmed ? settled(confirmed) : waiting('state_changed');
  }
}
