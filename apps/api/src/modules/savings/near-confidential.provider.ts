import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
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

export interface NearConfidentialEarnStore {
  getSigner(uid: string): Promise<StoredEarnSigner | null>;
  createSignerWithCopies(uid: string, signer: StoredEarnSigner, copies: readonly StoredEarnKeyCopy[]): Promise<boolean>;
  listKeyCopies(uid: string): Promise<StoredEarnKeyCopy[]>;
  upsertKeyCopy(uid: string, copy: StoredEarnKeyCopy): Promise<void>;
  deleteKeyCopy(uid: string, copyId: string): Promise<boolean>;
  getActiveRecoveryKitPublicKey(uid: string): Promise<string | null>;
  getOperation(uid: string, id: string): Promise<StoredEarnOperation | null>;
  findOperationByRequestKey(uid: string, requestKey: string): Promise<StoredEarnOperation | null>;
  saveOperation(uid: string, op: StoredEarnOperation): Promise<void>;
  listOperations(uid: string, limit: number): Promise<StoredEarnOperation[]>;
  hasUnfinishedOperations(uid: string): Promise<boolean>;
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

  async upsertKeyCopy(uid: string, copy: StoredEarnKeyCopy): Promise<void> {
    await withUserTx(this.pool, uid, async (c) => {
      await c.query(
        `insert into ops.savings_earn_key_copies(uid, copy_id, kind, ref_id, wrapped_key, wrap_iv, ephemeral_pub)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (uid, copy_id) do update
           set ref_id = excluded.ref_id, wrapped_key = excluded.wrapped_key, wrap_iv = excluded.wrap_iv,
               ephemeral_pub = excluded.ephemeral_pub, updated_at = now()`,
        [uid, copy.copyId, copy.kind, copy.refId, copy.wrappedKey, copy.wrapIv, copy.ephemeralPub],
      );
    });
  }

  async deleteKeyCopy(uid: string, copyId: string): Promise<boolean> {
    return withUserTx(this.pool, uid, async (c) => {
      const res = await c.query('delete from ops.savings_earn_key_copies where uid = $1 and copy_id = $2', [uid, copyId]);
      return (res.rowCount ?? 0) > 0;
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
      preBalanceShares: r.pre_balance_shares ? String(r.pre_balance_shares) : null,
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

  async saveOperation(uid: string, op: StoredEarnOperation): Promise<void> {
    await withUserTx(this.pool, uid, async (c) => {
      await c.query(
        `insert into ops.savings_earn_operations(
          id, uid, request_key, verb, state, origin_key, origin_asset_id, destination_asset_id,
          amount_units, quoted_out_units, min_out_units, decimals, recipient_address, refund_address,
          deposit_address, deposit_memo, signed_quote_json, requested_deadline, quote_deadline,
          auth_expires_at, intent_payload_json, intent_hash, destination_tx_hash, pre_balance_shares,
          occurred_at, updated_at
        ) values (
          $1, $2, $3, $4, $5, $6, $7, $8,
          $9, $10, $11, $12, $13, $14,
          $15, $16, $17, $18, $19,
          $20, $21, $22, $23, $24,
          $25, $26
        ) on conflict (id) do update set
          state = excluded.state,
          auth_expires_at = excluded.auth_expires_at,
          intent_payload_json = excluded.intent_payload_json,
          intent_hash = excluded.intent_hash,
          destination_tx_hash = excluded.destination_tx_hash,
          pre_balance_shares = excluded.pre_balance_shares,
          updated_at = excluded.updated_at`,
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
          op.depositAddress,
          op.depositMemo,
          op.signedQuoteJson,
          op.requestedDeadline,
          op.quoteDeadline,
          op.authExpiresAt,
          op.intentPayloadJson,
          op.intentHash,
          op.destinationTxHash,
          op.preBalanceShares,
          op.occurredAt,
          op.updatedAt,
        ],
      );
    });
  }

  async listOperations(uid: string, limit: number): Promise<StoredEarnOperation[]> {
    return withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<Record<string, unknown>>(
        'select * from ops.savings_earn_operations where uid = $1 order by occurred_at desc limit $2',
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

  async upsertKeyCopy(uid: string, copy: StoredEarnKeyCopy): Promise<void> {
    let map = this.copies.get(uid);
    if (!map) {
      map = new Map();
      this.copies.set(uid, map);
    }
    map.set(copy.copyId, copy);
  }

  async deleteKeyCopy(uid: string, copyId: string): Promise<boolean> {
    return this.copies.get(uid)?.delete(copyId) ?? false;
  }

  async getActiveRecoveryKitPublicKey(uid: string): Promise<string | null> {
    return this.kits.get(uid) ?? null;
  }

  async getOperation(uid: string, id: string): Promise<StoredEarnOperation | null> {
    const op = this.ops.get(id);
    return op && op.uid === uid ? op : null;
  }

  async findOperationByRequestKey(uid: string, requestKey: string): Promise<StoredEarnOperation | null> {
    for (const op of this.ops.values()) {
      if (op.uid === uid && op.requestKey === requestKey) return op;
    }
    return null;
  }

  async saveOperation(uid: string, op: StoredEarnOperation): Promise<void> {
    if (op.uid !== uid) throw new SavingsError('SCOPE_MISMATCH', 'operation owner mismatch');
    this.ops.set(op.id, { ...op });
  }

  async listOperations(uid: string, limit: number): Promise<StoredEarnOperation[]> {
    return [...this.ops.values()]
      .filter((op) => op.uid === uid)
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))
      .slice(0, Math.max(1, limit));
  }

  async hasUnfinishedOperations(uid: string): Promise<boolean> {
    for (const op of this.ops.values()) {
      if (
        op.uid === uid &&
        ['PREPARED', 'AWAITING_AUTHORIZATION', 'AUTHORIZED', 'SUBMITTED', 'SUBMISSION_UNKNOWN'].includes(op.state)
      ) {
        return true;
      }
    }
    return false;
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

function transition(op: StoredEarnOperation, next: SavingsOperationState, nowIso: string): void {
  if (op.state === next) return;
  if (!canTransitionSavingsOperation(op.state, next)) {
    throw new SavingsError('ILLEGAL_TRANSITION', `cannot transition from ${op.state} to ${next}`);
  }
  op.state = next;
  op.updatedAt = nowIso;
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

  async saveKeyCopy(ctx: SavingsContext, input: EarnKeyCopyInput): Promise<boolean> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    assertNonEmptyOpaque(input.copyId, 'copyId');
    assertNonEmptyOpaque(input.refId, 'refId');
    assertNonEmptyOpaque(input.wrappedKey, 'wrappedKey');
    assertNonEmptyOpaque(input.wrapIv, 'wrapIv');
    if (input.kind === 'kit') {
      assertNonEmptyOpaque(input.ephemeralPub ?? '', 'ephemeralPub');
      const activeKit = await this.store.getActiveRecoveryKitPublicKey(ctx.uid);
      if (!activeKit || input.refId !== activeKit) {
        throw new SavingsError('ACCOUNT_NOT_READY', 'recovery kit copy must match active kit');
      }
    }
    await this.store.upsertKeyCopy(ctx.uid, {
      uid: ctx.uid,
      copyId: input.copyId,
      kind: input.kind,
      refId: input.refId,
      wrappedKey: input.wrappedKey,
      wrapIv: input.wrapIv,
      ephemeralPub: input.kind === 'kit' ? (input.ephemeralPub ?? null) : null,
      createdAt: new Date(this.now()).toISOString(),
    });
    return true;
  }

  async deleteKeyCopy(ctx: SavingsContext, copyId: string): Promise<boolean> {
    assertPersonalScope(ctx);
    const copies = await this.store.listKeyCopies(ctx.uid);
    const target = copies.find((c) => c.copyId === copyId);
    if (!target) return false;
    const remainingSameKind = copies.filter((c) => c.copyId !== copyId && c.kind === target.kind);
    const activeKit = await this.store.getActiveRecoveryKitPublicKey(ctx.uid);
    const removingActiveKit = target.kind === 'kit' && activeKit !== null && target.refId === activeKit && !remainingSameKind.some((c) => c.refId === activeKit);
    const removingLastPasskey = target.kind === 'passkey' && remainingSameKind.length === 0;
    if (removingLastPasskey || removingActiveKit) {
      const unfinished = await this.store.hasUnfinishedOperations(ctx.uid);
      if (unfinished) throw new SavingsError('ILLEGAL_TRANSITION', 'cannot remove last key copy with unfinished operation');
      const shares = await this.fetchRawEarnShares(ctx.uid);
      if (!shares.ok) throw new SavingsError('BALANCE_UNAVAILABLE', 'cannot remove last key copy while balance is unknown');
      if (BigInt(shares.shares) > 0n) throw new SavingsError('ILLEGAL_TRANSITION', 'cannot remove last key copy while balance is positive');
    }
    return this.store.deleteKeyCopy(ctx.uid, copyId);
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
    return { authenticated: true, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  private async assertDepositKeyBackupsReady(uid: string): Promise<void> {
    const [copies, activeKit] = await Promise.all([
      this.store.listKeyCopies(uid),
      this.store.getActiveRecoveryKitPublicKey(uid),
    ]);
    const hasPasskey = copies.some((c) => c.kind === 'passkey');
    const hasActiveKitCopy = Boolean(activeKit && copies.some((c) => c.kind === 'kit' && c.refId === activeKit));
    if (!hasPasskey || !hasActiveKitCopy) {
      throw new SavingsError('ACCOUNT_NOT_READY', 'passkey and active recovery kit backup are required before depositing');
    }
  }

  async quoteEarnDeposit(ctx: SavingsContext, input: EarnDepositQuoteInput): Promise<EarnDepositQuoteResult> {
    assertPersonalScope(ctx);
    if (!this.enabled) throw new SavingsError('PROVIDER_NOT_CONFIGURED', 'earn is disabled');
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');
    await this.assertDepositKeyBackupsReady(ctx.uid);

    if (!input.dry && input.requestKey) {
      const existing = await this.store.findOperationByRequestKey(ctx.uid, input.requestKey);
      if (existing) {
        return {
          operationId: existing.id,
          originKey: existing.originKey,
          amountIn: existing.amountUnits,
          quotedOutUnits: existing.quotedOutUnits,
          minOutUnits: existing.minOutUnits,
          depositAddress: existing.depositAddress,
          depositMemo: existing.depositMemo,
          deadline: existing.quoteDeadline,
          dry: false,
        };
      }
    }

    const origin = findBnbConfidentialOrigin(input.originKey);
    if (!origin) throw new SavingsError('UNSUPPORTED_VERB', 'unsupported deposit origin');
    if (!/^\d+$/.test(input.amountUnits) || BigInt(input.amountUnits) <= 0n) {
      throw new SavingsError('UNSUPPORTED_VERB', 'invalid amount');
    }
    if (!validRefundAddress('evm', input.refundAddress)) {
      throw new SavingsError('UNSUPPORTED_VERB', 'invalid refund address');
    }

    const gt = defaultEarnInstrument();
    const nowMs = this.now();
    const requestedDeadline = new Date(nowMs + QUOTE_REQUEST_TTL_MS).toISOString();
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
    const res = await this.client.quote(body);
    const quoteKey = this.config.ONECLICK_QUOTE_PUBLIC_KEY ?? ONECLICK_QUOTE_KEY;
    const sig = checkSignedQuote(res, body, origin, quoteKey, { dry: input.dry });
    if (!sig.ok) throw new SavingsError('ILLEGAL_TRANSITION', `quote verification failed (${sig.reason})`);

    const q = res.quote;
    const amountIn = String(q.amountIn ?? input.amountUnits);
    const quotedOutUnits = String(q.amountOut ?? '0');
    const minOutUnits = String(q.minAmountOut ?? quotedOutUnits);
    const depositAddress = q.depositAddress ? String(q.depositAddress) : null;
    const depositMemo = q.depositMemo ? String(q.depositMemo) : null;
    const quoteDeadline = q.deadline ? String(q.deadline) : requestedDeadline;
    if (!Number.isFinite(Date.parse(quoteDeadline)) || Date.parse(quoteDeadline) <= nowMs) {
      throw new SavingsError('ILLEGAL_TRANSITION', 'quote expired');
    }

    let operationId: string | null = null;
    if (!input.dry) {
      const pre = await this.fetchRawEarnShares(ctx.uid);
      operationId = randomUUID();
      const nowIso = new Date(nowMs).toISOString();
      await this.store.saveOperation(ctx.uid, {
        id: operationId,
        uid: ctx.uid,
        requestKey: input.requestKey ?? randomUUID(),
        verb: 'ADD',
        state: 'PREPARED',
        originKey: origin.key,
        originAssetId: origin.assetId,
        destinationAssetId: gt.assetId,
        amountUnits: amountIn,
        quotedOutUnits,
        minOutUnits,
        decimals: origin.decimals,
        recipientAddress: signer.signerId,
        refundAddress: input.refundAddress,
        depositAddress,
        depositMemo,
        signedQuoteJson: JSON.stringify(res),
        requestedDeadline,
        quoteDeadline,
        authExpiresAt: null,
        intentPayloadJson: null,
        intentHash: null,
        destinationTxHash: null,
        preBalanceShares: pre.ok ? pre.shares : null,
        occurredAt: nowIso,
        updatedAt: nowIso,
      });
    }

    return {
      operationId,
      originKey: origin.key,
      amountIn,
      quotedOutUnits,
      minOutUnits,
      depositAddress,
      depositMemo,
      deadline: quoteDeadline,
      dry: input.dry,
    };
  }

  async prepareEarnWithdrawal(ctx: SavingsContext, input: EarnWithdrawalPrepareInput): Promise<EarnWithdrawalPrepared> {
    assertPersonalScope(ctx);
    const signer = await this.store.getSigner(ctx.uid);
    if (!signer) throw new SavingsError('ACCOUNT_NOT_READY', 'signer not registered');

    const existing = await this.store.findOperationByRequestKey(ctx.uid, input.requestKey);
    if (existing) {
      if (existing.verb !== 'WITHDRAW' || !existing.intentPayloadJson || !existing.authExpiresAt) {
        throw new SavingsError('ILLEGAL_TRANSITION', 'requestKey already used');
      }
      return {
        operationId: existing.id,
        state: existing.state,
        destinationKey: existing.originKey,
        destinationAddress: existing.recipientAddress,
        amountIn: existing.amountUnits,
        quotedOutUnits: existing.quotedOutUnits,
        minOutUnits: existing.minOutUnits,
        authExpiresAt: existing.authExpiresAt,
        quoteDeadline: existing.quoteDeadline,
        intentStandard: 'raw_ed25519',
        intentPayload: existing.intentPayloadJson,
      };
    }

    const dest = findBnbConfidentialOrigin(input.destinationKey);
    if (!dest) throw new SavingsError('UNSUPPORTED_VERB', 'unsupported destination asset');
    if (!/^\d+$/.test(input.shareAmountUnits) || BigInt(input.shareAmountUnits) <= 0n) {
      throw new SavingsError('UNSUPPORTED_VERB', 'invalid amount');
    }
    if (!validRefundAddress('evm', input.destinationAddress)) {
      throw new SavingsError('UNSUPPORTED_VERB', 'invalid destination address');
    }

    const gt = defaultEarnInstrument();
    const nowMs = this.now();
    const requestedDeadline = new Date(nowMs + QUOTE_REQUEST_TTL_MS).toISOString();
    const body = buildConfidentialEarnRedeemQuote({
      dry: false,
      earnAssetId: gt.assetId,
      destinationAssetId: dest.assetId,
      amount: input.shareAmountUnits,
      confidentialAccountId: signer.signerId,
      recipient: input.destinationAddress,
      recipientType: 'DESTINATION_CHAIN',
      deadlineIso: requestedDeadline,
      confidentiality: 'basic',
      appFees: this.appFees(),
    });
    const res = await this.client.quote(body);
    const quoteKey = this.config.ONECLICK_QUOTE_PUBLIC_KEY ?? ONECLICK_QUOTE_KEY;
    const sig = checkSignedQuote(res, body, { signedAssetIds: [gt.assetId] }, quoteKey, { dry: false });
    if (!sig.ok) throw new SavingsError('ILLEGAL_TRANSITION', `quote verification failed (${sig.reason})`);

    const q = res.quote;
    const depositAddress = String(q.depositAddress ?? '');
    const amountIn = String(q.amountIn ?? input.shareAmountUnits);
    const quotedOutUnits = String(q.amountOut ?? '0');
    const minOutUnits = String(q.minAmountOut ?? quotedOutUnits);
    const quoteDeadline = q.deadline ? String(q.deadline) : '';
    const quoteDeadlineMs = Date.parse(quoteDeadline);
    if (!depositAddress || !Number.isFinite(quoteDeadlineMs) || quoteDeadlineMs <= nowMs) {
      throw new SavingsError('ILLEGAL_TRANSITION', 'invalid withdrawal quote');
    }
    if (quoteDeadlineMs > Date.parse(requestedDeadline) + MAX_QUOTE_DEADLINE_EXTENSION_MS) {
      throw new SavingsError('ILLEGAL_TRANSITION', 'withdrawal quote deadline exceeds maximum');
    }
    const authExpiresAt = computeWithdrawalAuthExpiry(nowMs, quoteDeadline, MAX_WITHDRAWAL_AUTH_WINDOW_MS);
    if (!authExpiresAt) throw new SavingsError('ILLEGAL_TRANSITION', 'withdrawal quote expired');

    const generated = await this.client.generateIntent({
      type: 'swap_transfer',
      standard: 'raw_ed25519',
      signerId: signer.signerId,
      depositAddress,
    });
    if (generated.intent.standard !== 'raw_ed25519' || typeof generated.intent.payload !== 'string') {
      throw new SavingsError('ILLEGAL_TRANSITION', 'unexpected intent standard');
    }
    const intentCheck = validateWithdrawalIntentPayload(generated.intent.payload, {
      signerId: signer.signerId,
      depositAddress,
      earnAssetId: gt.assetId,
      amountUnits: amountIn,
      quoteDeadline,
      requestedDeadline,
    });
    if (!intentCheck.ok) {
      throw new SavingsError('ILLEGAL_TRANSITION', `withdrawal intent rejected (${intentCheck.reason})`);
    }

    const operationId = randomUUID();
    const nowIso = new Date(nowMs).toISOString();
    await this.store.saveOperation(ctx.uid, {
      id: operationId,
      uid: ctx.uid,
      requestKey: input.requestKey,
      verb: 'WITHDRAW',
      state: 'AWAITING_AUTHORIZATION',
      originKey: dest.key,
      originAssetId: gt.assetId,
      destinationAssetId: dest.assetId,
      amountUnits: amountIn,
      quotedOutUnits,
      minOutUnits,
      decimals: dest.decimals,
      recipientAddress: input.destinationAddress,
      refundAddress: signer.signerId,
      depositAddress,
      depositMemo: null,
      signedQuoteJson: JSON.stringify(res),
      requestedDeadline,
      quoteDeadline,
      authExpiresAt,
      intentPayloadJson: generated.intent.payload,
      intentHash: null,
      destinationTxHash: null,
      preBalanceShares: null,
      occurredAt: nowIso,
      updatedAt: nowIso,
    });

    return {
      operationId,
      state: 'AWAITING_AUTHORIZATION',
      destinationKey: dest.key,
      destinationAddress: input.destinationAddress,
      amountIn,
      quotedOutUnits,
      minOutUnits,
      authExpiresAt,
      quoteDeadline,
      intentStandard: 'raw_ed25519',
      intentPayload: generated.intent.payload,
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
    if (op.state === 'SUBMISSION_UNKNOWN') {
      const checked = await this.reconcile(ctx, op.id);
      if (checked.reconciled) {
        return { operationId: op.id, state: checked.state, intentHash: checked.txRef };
      }
      const latest = await this.store.getOperation(ctx.uid, op.id);
      if (latest && latest.state === 'SUBMITTED') {
        return { operationId: latest.id, state: latest.state, intentHash: latest.intentHash };
      }
      throw new SavingsError('ILLEGAL_TRANSITION', 'withdrawal status is still unknown; check status before retrying');
    }
    if (op.state !== 'AWAITING_AUTHORIZATION' || !op.intentPayloadJson || !op.authExpiresAt) {
      throw new SavingsError('ILLEGAL_TRANSITION', 'operation is not awaiting authorization');
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    if (nowMs > Date.parse(op.authExpiresAt)) {
      transition(op, 'EXPIRED', nowIso);
      await this.store.saveOperation(ctx.uid, op);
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

    transition(op, 'AUTHORIZED', nowIso);
    await this.store.saveOperation(ctx.uid, op);

    try {
      const submitted = await this.client.submitIntent({ type: 'swap_transfer', signedData: checked.payload });
      transition(op, 'SUBMITTED', new Date(this.now()).toISOString());
      op.intentHash = submitted.intentHash;
      await this.store.saveOperation(ctx.uid, op);
      return { operationId: op.id, state: op.state, intentHash: op.intentHash };
    } catch (err) {
      const errIso = new Date(this.now()).toISOString();
      if (err instanceof OneClickError && err.code === 'ONECLICK_UNAVAILABLE') {
        transition(op, 'SUBMISSION_UNKNOWN', errIso);
      } else {
        transition(op, 'FAILED', errIso);
      }
      await this.store.saveOperation(ctx.uid, op);
      throw err;
    }
  }

  async reconcile(ctx: SavingsContext, operationId: string): Promise<SavingsReconciliation> {
    assertPersonalScope(ctx);
    const op = await this.store.getOperation(ctx.uid, operationId);
    if (!op) return { reconciled: false, operationId, retryable: false, reason: 'not_found' };
    if (op.state === 'CONFIRMED' || op.state === 'FAILED' || op.state === 'EXPIRED') {
      return { reconciled: true, operationId: op.id, state: op.state, txRef: op.destinationTxHash ?? op.intentHash };
    }
    if (!op.depositAddress) {
      return { reconciled: false, operationId: op.id, retryable: false, reason: 'missing_deposit_address' };
    }
    let statusRes;
    try {
      statusRes = await this.client.status(op.depositAddress, op.depositMemo);
    } catch {
      return { reconciled: false, operationId: op.id, retryable: true, reason: 'status_unavailable' };
    }

    const nowIso = new Date(this.now()).toISOString();
    if (statusRes.status === 'FAILED' || statusRes.status === 'REFUNDED' || statusRes.status === 'INCOMPLETE_DEPOSIT') {
      transition(op, 'FAILED', nowIso);
      await this.store.saveOperation(ctx.uid, op);
      return { reconciled: true, operationId: op.id, state: op.state, txRef: op.destinationTxHash ?? op.intentHash };
    }
    if (
      (statusRes.status === 'KNOWN_DEPOSIT_TX' || statusRes.status === 'PROCESSING' || statusRes.status === 'SUCCESS') &&
      (op.state === 'PREPARED' || op.state === 'SUBMISSION_UNKNOWN')
    ) {
      transition(op, 'SUBMITTED', nowIso);
      await this.store.saveOperation(ctx.uid, op);
    }

    if (statusRes.status !== 'SUCCESS') {
      return { reconciled: false, operationId: op.id, retryable: true, reason: statusRes.status };
    }

    if (op.verb === 'ADD') {
      const shares = await this.fetchRawEarnShares(ctx.uid);
      if (!shares.ok) {
        return { reconciled: false, operationId: op.id, retryable: true, reason: shares.reason };
      }
      const current = BigInt(shares.shares);
      const baseline = op.preBalanceShares && /^\d+$/.test(op.preBalanceShares) ? BigInt(op.preBalanceShares) : 0n;
      const expectedMin = BigInt(op.minOutUnits);
      if (current < baseline + expectedMin) {
        return { reconciled: false, operationId: op.id, retryable: true, reason: 'awaiting_confidential_balance' };
      }
      transition(op, 'CONFIRMED', nowIso);
      await this.store.saveOperation(ctx.uid, op);
      return { reconciled: true, operationId: op.id, state: op.state, txRef: op.intentHash };
    }

    const destTx = statusRes.swapDetails?.destinationChainTxHashes?.[0]?.hash ?? op.destinationTxHash;
    if (!destTx) {
      return { reconciled: false, operationId: op.id, retryable: true, reason: 'awaiting_bsc_tx_hash' };
    }
    const dest = findBnbConfidentialOrigin(op.originKey);
    if (!dest) {
      return { reconciled: false, operationId: op.id, retryable: false, reason: 'unknown_destination' };
    }
    const receiptCheck = await verifyEvmTransfer(this.bscRpc, {
      txHash: destTx,
      token: dest.tokenAddress,
      recipient: op.recipientAddress,
      minAmount: BigInt(op.minOutUnits),
      confirmations: dest.confirmations,
    });
    if (!receiptCheck.ok) {
      if (receiptCheck.final && receiptCheck.reason !== 'not_found') {
        transition(op, 'FAILED', nowIso);
        await this.store.saveOperation(ctx.uid, op);
        return { reconciled: true, operationId: op.id, state: op.state, txRef: destTx };
      }
      return { reconciled: false, operationId: op.id, retryable: true, reason: `bsc_${receiptCheck.reason}` };
    }
    op.destinationTxHash = destTx;
    transition(op, 'CONFIRMED', nowIso);
    await this.store.saveOperation(ctx.uid, op);
    return { reconciled: true, operationId: op.id, state: op.state, txRef: destTx };
  }
}
