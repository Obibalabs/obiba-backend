import { createHash } from 'node:crypto';
import { Address, Asset, Keypair, StrKey, Transaction, nativeToScVal } from '@stellar/stellar-sdk';
import type { Pool, PoolClient } from 'pg';
import { BusinessError, suspicious } from '../business/errors';
import type { VerifiedCaller } from '../business/identity';
import { RelayRejected, type Relayer } from '../relayer';
import type { InvocationRequest } from '../soroban';
import { InvalidPayment, checkShield } from './validate';
import { type WalletAsset, type WalletChain, type WalletSnapshot, spendableNative, trustlineReserve } from './wallet-chain';

export const WALLET_SCHEMA = `
CREATE TABLE IF NOT EXISTS wallet_usdc (
  account TEXT PRIMARY KEY CHECK (account ~ '^G[A-Z2-7]{55}$'),
  uid TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('provisioning', 'trustline_pending', 'submitted', 'verified', 'failed')),
  asset TEXT NOT NULL,
  reserve_hash TEXT,
  reserve_envelope TEXT,
  trust_hash TEXT,
  trust_envelope TEXT,
  trust_expires_at TIMESTAMPTZ,
  failure TEXT,
  attempts INT NOT NULL DEFAULT 0,
  next_run_at TIMESTAMPTZ NOT NULL,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS wallet_usdc_due ON wallet_usdc (next_run_at) WHERE state <> 'verified';
CREATE TABLE IF NOT EXISTS wallet_cursors (
  account TEXT PRIMARY KEY,
  cursor TEXT NOT NULL,
  scanned_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS wallet_incoming (
  op_id TEXT PRIMARY KEY CHECK (op_id ~ '^[0-9]{1,30}$'),
  account TEXT NOT NULL,
  uid TEXT NOT NULL,
  tx_hash TEXT NOT NULL CHECK (tx_hash ~ '^[0-9a-f]{64}$'),
  closed_at TIMESTAMPTZ NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('usdc', 'xlm', 'other')),
  asset TEXT NOT NULL,
  units NUMERIC(39, 0) NOT NULL CHECK (units > 0),
  sender TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('received', 'shielding', 'shielded', 'held')),
  shield_operation TEXT UNIQUE,
  shield_tx TEXT,
  failure TEXT,
  attempts INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK ((state IN ('received', 'shielding', 'shielded')) = (kind = 'usdc'))
);
ALTER TABLE wallet_incoming ADD COLUMN IF NOT EXISTS auto_route BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE wallet_incoming ADD COLUMN IF NOT EXISTS route_state TEXT CHECK (route_state IN ('quoted', 'submitted', 'routed', 'refunded', 'failed'));
ALTER TABLE wallet_incoming ADD COLUMN IF NOT EXISTS route_deposit_id TEXT;
ALTER TABLE wallet_incoming ADD COLUMN IF NOT EXISTS route_attempt INT NOT NULL DEFAULT 0;
ALTER TABLE wallet_incoming ADD COLUMN IF NOT EXISTS route_address TEXT;
ALTER TABLE wallet_incoming ADD COLUMN IF NOT EXISTS route_memo TEXT;
ALTER TABLE wallet_incoming ADD COLUMN IF NOT EXISTS route_units NUMERIC(39, 0);
ALTER TABLE wallet_incoming ADD COLUMN IF NOT EXISTS route_tx TEXT;
ALTER TABLE wallet_incoming ADD COLUMN IF NOT EXISTS route_expires_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS wallet_incoming_route_deposit ON wallet_incoming (route_deposit_id) WHERE route_deposit_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS wallet_incoming_by_uid ON wallet_incoming (uid, closed_at DESC);
CREATE INDEX IF NOT EXISTS wallet_incoming_shielding ON wallet_incoming (updated_at) WHERE state = 'shielding';
`;

export type UsdcState = 'provisioning' | 'trustline_pending' | 'submitted' | 'verified' | 'failed';
export type IncomingKind = 'usdc' | 'xlm' | 'other';
export type IncomingState = 'received' | 'shielding' | 'shielded' | 'held';
export type RouteState = 'quoted' | 'submitted' | 'routed' | 'refunded' | 'failed';

export interface WalletStatusView {
  state: UsdcState;
  address: string | null;
  assetCode: string;
  assetIssuer: string;
  failure: string | null;
  needsSignature: boolean;
}

export interface TrustlineDraft {
  envelope: string;
  networkPassphrase: string;
}

export interface IncomingView {
  id: string;
  kind: IncomingKind;
  asset: string;
  units: string;
  sender: string;
  txHash: string;
  state: IncomingState;
  shieldTx: string | null;
  closedAt: number;
  autoRoute: boolean;
  routeState: RouteState | null;
  routeDepositId: string | null;
  routeTx: string | null;
}

export interface RouteCandidate {
  id: string;
  account: string;
  units: bigint;
  attempt: number;
  routeState: RouteState | null;
  routeDepositId: string | null;
  routeExpiresAt: number | null;
}

export interface RouteQuote {
  depositId: string;
  address: string;
  memo: string;
  units: bigint;
  expiresAt: number;
}

export interface ShieldDraft {
  id: string;
  contract: string;
  args: string[];
  auth: string;
  units: string;
  latestLedger: number;
}

export interface PaymentRecord {
  id: string;
  paging_token: string;
  type: string;
  transaction_successful?: boolean;
  transaction_hash: string;
  created_at: string;
  from?: string;
  to?: string;
  funder?: string;
  account?: string;
  amount?: string;
  starting_balance?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  asset_balance_changes?: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string; type: string; from?: string; to?: string; amount: string }>;
}

export interface PaymentFeed {
  page(account: string, cursor: string | null, limit: number): Promise<{ records: PaymentRecord[]; missing: boolean }>;
}

export interface Incoming {
  opId: string;
  txHash: string;
  closedAt: number;
  kind: IncomingKind;
  asset: string;
  units: bigint;
  sender: string;
}

export interface WalletOptions {
  token: string;
  passphrase: string;
  asset: WalletAsset;
  now: () => number;
  system: string[];
  maxAttempts: number;
  trustTtlSeconds: number;
  maxFeeStroops: number;
  pageSize: number;
  maxPages: number;
}

export const WALLET_DEFAULTS = { maxAttempts: 8, trustTtlSeconds: 600, maxFeeStroops: 100_000, pageSize: 200, maxPages: 5 };

const MAX_LIMIT = '922337203685.4775807';
const OP_ID = /^[0-9]{1,30}$/;

export function stroops(amount: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(amount);
  if (!m) throw new InvalidPayment('malformed amount');
  return BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? '').padEnd(7, '0'));
}

export function assetId(asset: WalletAsset): string {
  return `${asset.code}:${asset.issuer}`;
}

function classify(assetType: string | undefined, code: string | undefined, issuer: string | undefined, usdc: WalletAsset): { kind: IncomingKind; asset: string } {
  if (assetType === 'native') return { kind: 'xlm', asset: 'native' };
  const id = `${code ?? ''}:${issuer ?? ''}`;
  return { kind: code === usdc.code && issuer === usdc.issuer ? 'usdc' : 'other', asset: id };
}

export function parseIncoming(account: string, r: PaymentRecord, usdc: WalletAsset, system: ReadonlySet<string>): Incoming | null {
  if (r.transaction_successful === false || !OP_ID.test(r.id) || !/^[0-9a-f]{64}$/.test(r.transaction_hash)) return null;
  const closedAt = Math.floor(Date.parse(r.created_at) / 1000);
  if (!Number.isFinite(closedAt)) return null;
  const base = { opId: r.id, txHash: r.transaction_hash, closedAt };
  if (r.type === 'create_account') {
    if (r.account !== account || !r.funder || system.has(r.funder) || !r.starting_balance) return null;
    return { ...base, kind: 'xlm', asset: 'native', units: stroops(r.starting_balance), sender: r.funder };
  }
  if (r.type === 'payment' || r.type === 'path_payment_strict_receive' || r.type === 'path_payment_strict_send') {
    if (r.to !== account || !r.from || r.from === account || system.has(r.from) || !r.amount) return null;
    const units = stroops(r.amount);
    if (units <= 0n) return null;
    return { ...base, ...classify(r.asset_type, r.asset_code, r.asset_issuer, usdc), units, sender: r.from };
  }
  if (r.type === 'invoke_host_function') {
    const hit = (r.asset_balance_changes ?? []).find((c) => c.type === 'transfer' && c.to === account && c.from && c.from !== account && StrKey.isValidEd25519PublicKey(c.from) && !system.has(c.from));
    if (!hit) return null;
    const units = stroops(hit.amount);
    if (units <= 0n) return null;
    return { ...base, ...classify(hit.asset_type, hit.asset_code, hit.asset_issuer, usdc), units, sender: hit.from! };
  }
  return null;
}

export class HorizonFeed implements PaymentFeed {
  constructor(private readonly base: string, private readonly fetchImpl: typeof fetch = fetch) {}

  async page(account: string, cursor: string | null, limit: number): Promise<{ records: PaymentRecord[]; missing: boolean }> {
    const q = new URLSearchParams({ order: 'asc', limit: String(limit), include_failed: 'false' });
    if (cursor) q.set('cursor', cursor);
    const res = await this.fetchImpl(`${this.base.replace(/\/$/, '')}/accounts/${account}/payments?${q}`, { headers: { accept: 'application/json' } });
    if (res.status === 404) return { records: [], missing: true };
    if (!res.ok) throw new Error(`horizon ${res.status}`);
    const body = (await res.json()) as { _embedded?: { records?: PaymentRecord[] } };
    return { records: body._embedded?.records ?? [], missing: false };
  }
}

function shieldOperation(opId: string, attempt: number): string {
  return `sh-${createHash('sha256').update(`shield:${opId}:${attempt}`).digest('hex').slice(0, 40)}`;
}

const pending = () => new BusinessError('NOT_READY', 'Your wallet is still being set up');

export class StellarWallets {
  private readonly system: Set<string>;

  constructor(
    private readonly db: Pool,
    private readonly chain: WalletChain,
    private readonly opts: WalletOptions,
    private readonly relayer: Relayer | null = null,
    private readonly feed: PaymentFeed | null = null,
    private readonly canFund = false,
  ) {
    this.system = new Set(opts.system);
  }

  get asset(): WalletAsset {
    return this.opts.asset;
  }

  async enroll(): Promise<number> {
    const now = this.opts.now();
    const res = await this.db.query(
      `INSERT INTO wallet_usdc (account, uid, state, asset, next_run_at, created_at, updated_at)
       SELECT account, uid, 'provisioning', $1, to_timestamp($2), to_timestamp($2), to_timestamp($2) FROM personal_accounts WHERE state <> 'failed'
       ON CONFLICT DO NOTHING`,
      [assetId(this.opts.asset), now],
    );
    return res.rowCount ?? 0;
  }

  async sweep(limit = 10): Promise<number> {
    await this.enroll();
    const now = this.opts.now();
    const { rows } = await this.db.query(
      `UPDATE wallet_usdc SET next_run_at = to_timestamp($2 + 60)
        WHERE account IN (SELECT account FROM wallet_usdc WHERE state <> 'verified' AND next_run_at <= to_timestamp($2)
                           ORDER BY next_run_at FOR UPDATE SKIP LOCKED LIMIT $1)
        RETURNING account, uid, state, reserve_hash, reserve_envelope, trust_hash, trust_envelope, extract(epoch from trust_expires_at) AS trust_expires_at, attempts`,
      [limit, now],
    );
    for (const row of rows) {
      try {
        await this.advance(row);
      } catch {
        const attempts = Number(row.attempts) + 1;
        const failed = attempts >= this.opts.maxAttempts;
        await this.db.query(
          `UPDATE wallet_usdc SET attempts = $2, state = CASE WHEN $3 THEN 'failed' ELSE state END, failure = CASE WHEN $3 THEN 'network' ELSE failure END,
                  next_run_at = to_timestamp($4), updated_at = to_timestamp($5) WHERE account = $1`,
          [row.account, attempts, failed, this.opts.now() + Math.min(900, 5 * 2 ** attempts), this.opts.now()],
        );
      }
    }
    return rows.length;
  }

  private async set(account: string, fields: Record<string, unknown>, delay: number): Promise<void> {
    const keys = Object.keys(fields);
    const assignments = keys.map((k, i) => `${k} = $${i + 4}`);
    await this.db.query(
      `UPDATE wallet_usdc SET ${[...assignments, 'next_run_at = to_timestamp($2::bigint + $3::int)', 'updated_at = to_timestamp($2)'].join(', ')} WHERE account = $1`,
      [account, this.opts.now(), delay, ...keys.map((k) => fields[k])],
    );
  }

  private async verified(account: string): Promise<void> {
    await this.db.query(
      `UPDATE wallet_usdc SET state = 'verified', failure = NULL, attempts = 0, trust_envelope = NULL, reserve_envelope = NULL,
              verified_at = to_timestamp($2), updated_at = to_timestamp($2) WHERE account = $1`,
      [account, this.opts.now()],
    );
  }

  private async advance(row: Record<string, any>): Promise<void> {
    const account: string = row.account;
    const snap = await this.chain.snapshot(account, this.opts.asset);
    if (!snap.exists) return this.set(account, { state: 'provisioning' }, 30);
    if (snap.trustline && snap.authorized) return this.verified(account);
    let note: string | null = null;
    if (row.state === 'submitted' && row.trust_hash) {
      const outcome = await this.chain.outcome(row.trust_hash);
      const expired = row.trust_expires_at !== null && this.opts.now() > Number(row.trust_expires_at) + 30;
      if (outcome === 'pending' && !expired) {
        if (row.trust_envelope) await this.chain.send(row.trust_envelope);
        return this.set(account, {}, 5);
      }
      const failure = outcome === 'failed' ? 'trustline_failed' : outcome === 'success' ? 'trustline_missing' : 'expired';
      await this.set(account, { state: 'trustline_pending', trust_hash: null, trust_envelope: null, trust_expires_at: null, failure }, 0);
      row.state = 'trustline_pending';
      note = failure;
    }
    if (row.reserve_hash) {
      const outcome = await this.chain.outcome(row.reserve_hash);
      if (outcome === 'pending') {
        const sent = row.reserve_envelope ? await this.chain.send(row.reserve_envelope) : 'rejected';
        if (sent !== 'rejected') return this.set(account, {}, 5);
      }
      await this.set(account, { reserve_hash: null, reserve_envelope: null }, 0);
      if (outcome === 'success') return this.set(account, { state: 'trustline_pending', failure: null }, 2);
    }
    const shortfall = trustlineReserve(snap) - snap.native;
    if (shortfall > 0n) {
      if (!this.canFund) return this.set(account, { state: 'trustline_pending', failure: 'reserve' }, 60);
      const prepared = await this.chain.prepareTopUp(account, shortfall);
      await this.set(account, { state: 'trustline_pending', reserve_hash: prepared.hash, reserve_envelope: prepared.envelope }, 5);
      const sent = await this.chain.send(prepared.envelope);
      if (sent === 'rejected') {
        await this.set(account, { state: 'failed', reserve_hash: null, reserve_envelope: null, failure: 'reserve' }, 60);
      }
      return;
    }
    if (row.state === 'submitted') return this.set(account, {}, 5);
    await this.set(account, { state: 'trustline_pending', failure: note, attempts: 0 }, 120);
  }

  private async row(uid: string): Promise<Record<string, any> | null> {
    const { rows } = await this.db.query(
      `SELECT w.*, extract(epoch from w.trust_expires_at) AS trust_expires_epoch FROM wallet_usdc w WHERE w.uid = $1`,
      [uid],
    );
    if (rows[0]) return rows[0];
    const acct = await this.db.query("SELECT account FROM personal_accounts WHERE uid = $1 AND state <> 'failed'", [uid]);
    if (!acct.rows[0]) return null;
    await this.enroll();
    return (await this.db.query(`SELECT w.*, extract(epoch from w.trust_expires_at) AS trust_expires_epoch FROM wallet_usdc w WHERE w.uid = $1`, [uid])).rows[0] ?? null;
  }

  private async refresh(row: Record<string, any>): Promise<{ state: UsdcState; snap: WalletSnapshot }> {
    const snap = await this.chain.snapshot(row.account, this.opts.asset);
    if (snap.trustline && snap.authorized) {
      if (row.state !== 'verified') await this.verified(row.account);
      return { state: 'verified', snap };
    }
    if (row.state === 'verified') {
      await this.set(row.account, { state: 'trustline_pending', failure: 'trustline_missing' }, 0);
      return { state: 'trustline_pending', snap };
    }
    return { state: row.state as UsdcState, snap };
  }

  private view(row: Record<string, any>, state: UsdcState, snap: WalletSnapshot | null): WalletStatusView {
    const reserveReady = snap !== null && snap.exists && snap.native >= trustlineReserve(snap);
    return {
      state,
      address: state === 'verified' ? row.account : null,
      assetCode: this.opts.asset.code,
      assetIssuer: this.opts.asset.issuer,
      failure: state === 'verified' ? null : (row.failure ?? null),
      needsSignature: (state === 'trustline_pending' || state === 'failed') && reserveReady,
    };
  }

  async status(caller: VerifiedCaller): Promise<WalletStatusView | null> {
    const row = await this.row(caller.uid);
    if (!row) return null;
    const { state, snap } = await this.refresh(row);
    return this.view({ ...row, state }, state, snap);
  }

  async prepareTrustline(caller: VerifiedCaller): Promise<TrustlineDraft | null> {
    const row = await this.row(caller.uid);
    if (!row) throw pending();
    const { state, snap } = await this.refresh(row);
    if (state === 'verified') return null;
    if (state === 'submitted') throw new BusinessError('IN_PROGRESS', 'Your wallet setup is already on its way');
    if (!snap.exists || snap.native < trustlineReserve(snap)) throw pending();
    const draft = await this.chain.prepareTrustline(row.account, this.opts.asset, this.opts.trustTtlSeconds);
    return { envelope: draft.envelope, networkPassphrase: this.opts.passphrase };
  }

  private checkTrustline(account: string, envelope: string): { hash: string; expiresAt: number } {
    let tx: Transaction;
    try {
      tx = new Transaction(envelope, this.opts.passphrase);
    } catch {
      throw suspicious(4241);
    }
    if (tx.source !== account || tx.operations.length !== 1) throw suspicious(4242);
    const op = tx.operations[0]!;
    if (op.type !== 'changeTrust' || (op.source && op.source !== account)) throw suspicious(4243);
    const line = op.line;
    if (!(line instanceof Asset) || line.getCode() !== this.opts.asset.code || line.getIssuer() !== this.opts.asset.issuer || op.limit !== MAX_LIMIT) throw suspicious(4244);
    if (Number(tx.fee) > this.opts.maxFeeStroops) throw suspicious(4245);
    const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
    const now = this.opts.now();
    if (!maxTime || maxTime < now || maxTime > now + this.opts.trustTtlSeconds + 60) throw new BusinessError('EXPIRED', 'This setup expired, please try again');
    const hash = tx.hash();
    const signer = Keypair.fromPublicKey(account);
    if (tx.signatures.length !== 1 || !signer.verify(Buffer.from(hash), Buffer.from(tx.signatures[0]!.signature.toBytes()))) throw suspicious(4246);
    return { hash: Buffer.from(hash).toString('hex'), expiresAt: maxTime };
  }

  async submitTrustline(caller: VerifiedCaller, envelope: string): Promise<WalletStatusView> {
    const row = await this.row(caller.uid);
    if (!row) throw pending();
    const checked = this.checkTrustline(row.account, envelope);
    const claimed = await this.db.query(
      `UPDATE wallet_usdc SET state = 'submitted', trust_hash = $2, trust_envelope = $3, trust_expires_at = to_timestamp($4), failure = NULL,
              next_run_at = to_timestamp($5 + 5), updated_at = to_timestamp($5)
        WHERE uid = $1 AND (state IN ('provisioning', 'trustline_pending', 'failed') OR (state = 'submitted' AND trust_hash = $2))
        RETURNING account`,
      [caller.uid, checked.hash, envelope, checked.expiresAt, this.opts.now()],
    );
    if (!claimed.rows[0]) {
      const current = await this.status(caller);
      if (current?.state === 'verified') return current;
      throw new BusinessError('IN_PROGRESS', 'Your wallet setup is already on its way');
    }
    const sent = await this.chain.send(envelope);
    if (sent === 'rejected') {
      await this.set(row.account, { state: 'trustline_pending', trust_hash: null, trust_envelope: null, trust_expires_at: null, failure: 'rejected' }, 0);
      throw new BusinessError('REJECTED', 'The network did not accept this setup');
    }
    for (let i = 0; i < 8; i++) {
      const outcome = await this.chain.outcome(checked.hash);
      if (outcome !== 'pending') break;
      await new Promise((r) => setTimeout(r, 1_000));
    }
    return (await this.status(caller))!;
  }

  async incoming(limit = 25): Promise<number> {
    if (!this.feed) return 0;
    const { rows } = await this.db.query(
      `SELECT p.uid, p.account, c.cursor FROM personal_accounts p LEFT JOIN wallet_cursors c ON c.account = p.account
        WHERE p.state <> 'failed' ORDER BY c.scanned_at NULLS FIRST LIMIT $1`,
      [limit],
    );
    let found = 0;
    let failed: unknown = null;
    for (const row of rows) {
      try {
        found += await this.scanWallet(row as { uid: string; account: string; cursor: string | null });
      } catch (error) {
        failed = error;
      }
    }
    if (failed && found === 0) throw failed;
    return found;
  }

  private async scanWallet(row: { uid: string; account: string; cursor: string | null }): Promise<number> {
    let found = 0;
    let cursor: string | null = row.cursor ?? null;
    for (let page = 0; page < this.opts.maxPages; page++) {
      const got = await this.feed!.page(row.account, cursor, this.opts.pageSize);
      const items = got.records.map((r) => parseIncoming(row.account, r, this.opts.asset, this.system)).filter((x): x is Incoming => x !== null);
      const next = got.records.length ? got.records[got.records.length - 1]!.paging_token : cursor;
      await this.tx(async (c) => {
        for (const it of items) {
          const refund = it.kind === 'xlm'
            && (await c.query('SELECT 1 FROM wallet_incoming WHERE account = $1 AND route_address = $2 LIMIT 1', [row.account, it.sender])).rows.length > 0;
          const res = await c.query(
            `INSERT INTO wallet_incoming (op_id, account, uid, tx_hash, closed_at, kind, asset, units, sender, state, auto_route, created_at, updated_at)
             VALUES ($1, $2, $3, $4, to_timestamp($5), $6, $7, $8, $9, $10, $11, to_timestamp($12), to_timestamp($12)) ON CONFLICT (op_id) DO NOTHING`,
            [it.opId, row.account, row.uid, it.txHash, it.closedAt, it.kind, it.asset, it.units.toString(), it.sender, it.kind === 'usdc' ? 'received' : 'held', it.kind === 'xlm' && !refund, this.opts.now()],
          );
          found += res.rowCount ?? 0;
        }
        await c.query(
          `INSERT INTO wallet_cursors (account, cursor, scanned_at) VALUES ($1, $2, to_timestamp($3))
           ON CONFLICT (account) DO UPDATE SET cursor = EXCLUDED.cursor, scanned_at = EXCLUDED.scanned_at`,
          [row.account, next ?? '0', this.opts.now()],
        );
      });
      cursor = next;
      if (got.missing || got.records.length < this.opts.pageSize) break;
    }
    return found;
  }

  async watching(caller: VerifiedCaller, seconds: number): Promise<boolean | null> {
    const { rows } = await this.db.query(
      `SELECT c.scanned_at > to_timestamp($2) - make_interval(secs => $3) AS live
         FROM personal_accounts p LEFT JOIN wallet_cursors c ON c.account = p.account WHERE p.uid = $1 AND p.state <> 'failed'`,
      [caller.uid, this.opts.now(), seconds],
    );
    return rows[0] ? rows[0].live === true : null;
  }

  async deposits(caller: VerifiedCaller, limit = 20): Promise<IncomingView[]> {
    const { rows } = await this.db.query(
      `SELECT op_id, kind, asset, units, sender, tx_hash, state, shield_tx, extract(epoch from closed_at) AS closed_at, auto_route, route_state, route_deposit_id, route_tx
         FROM wallet_incoming WHERE uid = $1 ORDER BY closed_at DESC, op_id DESC LIMIT $2`,
      [caller.uid, Math.max(1, Math.min(50, limit))],
    );
    return rows.map((r) => ({
      id: r.op_id, kind: r.kind, asset: r.asset, units: String(r.units), sender: r.sender, txHash: r.tx_hash, state: r.state, shieldTx: r.shield_tx ?? null, closedAt: Number(r.closed_at),
      autoRoute: Boolean(r.auto_route), routeState: r.route_state ?? null, routeDepositId: r.route_deposit_id ?? null, routeTx: r.route_tx ?? null,
    }));
  }

  private async received(uid: string, id: string): Promise<{ account: string; units: bigint; state: IncomingState; attempts: number }> {
    if (!OP_ID.test(id)) throw suspicious(4251);
    const { rows } = await this.db.query(
      `SELECT i.account, i.units, i.state, i.kind, i.attempts FROM wallet_incoming i JOIN personal_accounts p ON p.account = i.account AND p.uid = i.uid
        WHERE i.op_id = $1 AND i.uid = $2 AND p.state = 'active'`,
      [id, uid],
    );
    const r = rows[0];
    if (!r || r.kind !== 'usdc') throw new BusinessError('NOT_FOUND', 'This deposit was not found');
    return { account: r.account, units: BigInt(r.units), state: r.state, attempts: Number(r.attempts) };
  }

  async prepareShield(caller: VerifiedCaller, id: string): Promise<ShieldDraft | null> {
    const item = await this.received(caller.uid, id);
    if (item.state !== 'received') return null;
    const snap = await this.chain.snapshot(item.account, this.opts.asset);
    if (!snap.trustline || snap.usdc < item.units) throw new BusinessError('NOT_AVAILABLE', 'These funds are no longer in your wallet');
    const [auth, latestLedger] = await Promise.all([this.chain.shieldAuth(item.account, this.opts.token, item.units), this.chain.latestLedger()]);
    const holder = new Address(item.account).toScVal().toXDR('base64');
    return { id, contract: this.opts.token, args: [holder, holder, nativeToScVal(item.units, { type: 'i128' }).toXDR('base64')], auth, units: item.units.toString(), latestLedger };
  }

  async submitShield(caller: VerifiedCaller, id: string, request: InvocationRequest): Promise<IncomingView> {
    if (!this.relayer) throw new BusinessError('UNAVAILABLE', 'Private balances are not available right now');
    const item = await this.received(caller.uid, id);
    const operation = shieldOperation(id, item.attempts);
    if (item.state === 'received') {
      const latestLedger = await this.chain.latestLedger();
      try {
        checkShield(request, { token: this.opts.token, underlying: this.opts.asset.sac, units: item.units, account: item.account, latestLedger, passphrase: this.opts.passphrase });
      } catch (error) {
        if (error instanceof InvalidPayment) throw suspicious(4252);
        throw error;
      }
      const claimed = await this.db.query(
        `UPDATE wallet_incoming SET state = 'shielding', shield_operation = $3, failure = NULL, updated_at = to_timestamp($4)
          WHERE op_id = $1 AND uid = $2 AND state = 'received' RETURNING op_id`,
        [id, caller.uid, operation, this.opts.now()],
      );
      if (claimed.rows[0]) {
        try {
          await this.relayer.submit(operation, request, { kind: 'user', id: caller.uid, account: item.account });
        } catch (error) {
          await this.db.query(
            "UPDATE wallet_incoming SET state = 'received', shield_operation = NULL, failure = 'relay', updated_at = to_timestamp($2) WHERE op_id = $1 AND state = 'shielding'",
            [id, this.opts.now()],
          );
          if (error instanceof RelayRejected) throw new BusinessError('REJECTED', 'This deposit cannot be added right now');
          throw error;
        }
      }
    }
    await this.settleShields(5);
    return (await this.deposits(caller, 50)).find((d) => d.id === id)!;
  }

  async routeCandidate(caller: VerifiedCaller, id: string): Promise<RouteCandidate | null> {
    if (!OP_ID.test(id)) throw suspicious(4261);
    const { rows } = await this.db.query(
      `SELECT i.account, i.units, i.kind, i.auto_route, i.route_state, i.route_deposit_id, i.route_attempt, extract(epoch from i.route_expires_at) AS route_expires_at
         FROM wallet_incoming i JOIN personal_accounts p ON p.account = i.account AND p.uid = i.uid
        WHERE i.op_id = $1 AND i.uid = $2 AND p.state = 'active'`,
      [id, caller.uid],
    );
    const r = rows[0];
    if (!r || r.kind !== 'xlm') throw new BusinessError('NOT_FOUND', 'This deposit was not found');
    if (!r.auto_route || r.route_state === 'submitted' || r.route_state === 'routed' || r.route_state === 'refunded') return null;
    const units = BigInt(r.units);
    const snap = await this.chain.snapshot(r.account, this.opts.asset);
    if (spendableNative(snap) < units) throw new BusinessError('NOT_AVAILABLE', 'These funds are no longer in your wallet');
    return {
      id, account: r.account, units, attempt: Number(r.route_attempt), routeState: r.route_state ?? null, routeDepositId: r.route_deposit_id ?? null,
      routeExpiresAt: r.route_expires_at === null ? null : Number(r.route_expires_at),
    };
  }

  async prepareRoute(caller: VerifiedCaller, candidate: RouteCandidate, quote: RouteQuote): Promise<TrustlineDraft> {
    if (!StrKey.isValidEd25519PublicKey(quote.address) || !/^\d{1,20}$/.test(quote.memo) || quote.units !== candidate.units) throw new BusinessError('UNAVAILABLE', 'This deposit cannot be converted right now');
    const now = this.opts.now();
    const ttl = Math.min(this.opts.trustTtlSeconds, quote.expiresAt - now - 60);
    if (ttl < 60) throw new BusinessError('EXPIRED', 'This conversion expired, please try again');
    const claimed = await this.db.query(
      `UPDATE wallet_incoming SET route_state = 'quoted', route_deposit_id = $3, route_address = $4, route_memo = $5, route_units = $6, route_expires_at = to_timestamp($7),
              route_attempt = $8, failure = NULL, updated_at = to_timestamp($9)
        WHERE op_id = $1 AND uid = $2 AND auto_route AND (route_state IS NULL OR route_state IN ('quoted', 'failed')) RETURNING op_id`,
      [candidate.id, caller.uid, quote.depositId, quote.address, quote.memo, quote.units.toString(), quote.expiresAt, candidate.attempt, now],
    );
    if (!claimed.rows[0]) throw new BusinessError('IN_PROGRESS', 'This deposit is already being converted');
    const draft = await this.chain.preparePayment(candidate.account, quote.address, quote.units, quote.memo, ttl);
    return { envelope: draft.envelope, networkPassphrase: this.opts.passphrase };
  }

  async submitRoute(caller: VerifiedCaller, id: string, envelope: string): Promise<IncomingView> {
    if (!OP_ID.test(id)) throw suspicious(4262);
    const { rows } = await this.db.query(
      `SELECT account, route_state, route_address, route_memo, route_units, extract(epoch from route_expires_at) AS route_expires_at FROM wallet_incoming WHERE op_id = $1 AND uid = $2`,
      [id, caller.uid],
    );
    const r = rows[0];
    if (!r || !r.route_address) throw new BusinessError('NOT_FOUND', 'This deposit was not found');
    let tx: Transaction;
    try {
      tx = new Transaction(envelope, this.opts.passphrase);
    } catch {
      throw suspicious(4263);
    }
    const op = tx.operations[0];
    if (tx.source !== r.account || tx.operations.length !== 1 || !op || op.type !== 'payment' || (op.source && op.source !== r.account)) throw suspicious(4264);
    if (!op.asset.isNative() || op.destination !== r.route_address || stroops(op.amount) !== BigInt(r.route_units)) throw suspicious(4265);
    if (tx.memo.type !== 'id' || String(tx.memo.value) !== r.route_memo || Number(tx.fee) > this.opts.maxFeeStroops) throw suspicious(4266);
    const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
    if (!maxTime || maxTime < this.opts.now() || maxTime > Number(r.route_expires_at)) throw new BusinessError('EXPIRED', 'This conversion expired, please try again');
    const hash = tx.hash();
    if (tx.signatures.length !== 1 || !Keypair.fromPublicKey(r.account).verify(Buffer.from(hash), Buffer.from(tx.signatures[0]!.signature.toBytes()))) throw suspicious(4267);
    const hex = Buffer.from(hash).toString('hex');
    const claimed = await this.db.query(
      `UPDATE wallet_incoming SET route_state = 'submitted', route_tx = $3, updated_at = to_timestamp($4)
        WHERE op_id = $1 AND uid = $2 AND (route_state = 'quoted' OR (route_state = 'submitted' AND route_tx = $3)) RETURNING op_id`,
      [id, caller.uid, hex, this.opts.now()],
    );
    if (!claimed.rows[0]) throw new BusinessError('IN_PROGRESS', 'This deposit is already being converted');
    const sent = await this.chain.send(envelope);
    if (sent === 'rejected') {
      await this.db.query(
        "UPDATE wallet_incoming SET route_state = 'failed', route_tx = NULL, failure = 'route_rejected', route_attempt = route_attempt + 1, updated_at = to_timestamp($2) WHERE op_id = $1 AND route_state = 'submitted'",
        [id, this.opts.now()],
      );
      throw new BusinessError('REJECTED', 'The network did not accept this payment');
    }
    return (await this.deposits(caller, 50)).find((d) => d.id === id)!;
  }

  async routeOutcome(caller: VerifiedCaller, id: string, outcome: 'routed' | 'refunded' | 'failed'): Promise<void> {
    await this.db.query(
      `UPDATE wallet_incoming SET route_state = $3, route_attempt = route_attempt + CASE WHEN $3 = 'failed' THEN 1 ELSE 0 END,
              failure = CASE WHEN $3 = 'routed' THEN NULL ELSE $3 END, updated_at = to_timestamp($4)
        WHERE op_id = $1 AND uid = $2 AND route_state IN ('quoted', 'submitted')`,
      [id, caller.uid, outcome, this.opts.now()],
    );
  }

  async settleShields(limit = 20): Promise<number> {
    if (!this.relayer) return 0;
    const { rows } = await this.db.query(
      "SELECT op_id, account, shield_operation, attempts FROM wallet_incoming WHERE state = 'shielding' ORDER BY updated_at LIMIT $1",
      [limit],
    );
    let done = 0;
    for (const r of rows) {
      const job = await this.relayer.job(r.shield_operation);
      if (job?.state === 'confirmed' && job.txHash) {
        const seen = await this.db.query(
          'SELECT 1 FROM chain_events WHERE contract = $1 AND tx_hash = $2 AND topics @> jsonb_build_array($3::text) LIMIT 1',
          [this.opts.token, job.txHash, new Address(r.account).toScVal().toXDR('base64')],
        );
        if (!seen.rows[0]) continue;
        const res = await this.db.query(
          "UPDATE wallet_incoming SET state = 'shielded', shield_tx = $2, updated_at = to_timestamp($3) WHERE op_id = $1 AND state = 'shielding'",
          [r.op_id, job.txHash, this.opts.now()],
        );
        done += res.rowCount ?? 0;
      } else if (job?.state === 'failed') {
        await this.db.query(
          `UPDATE wallet_incoming SET state = 'received', shield_operation = NULL, failure = 'shield_failed', attempts = attempts + 1, updated_at = to_timestamp($2)
            WHERE op_id = $1 AND state = 'shielding'`,
          [r.op_id, this.opts.now()],
        );
      }
    }
    return done;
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
