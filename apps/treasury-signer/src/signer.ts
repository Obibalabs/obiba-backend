import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { IntentsPayoutLine, TreasuryOrder } from '@obiba/domain';
import type { QuoteResponse, RawEd25519SignedPayload } from '@obiba/intents';
import type { SignerChain } from './chain';
import type { SignerKeys } from './keys';
import { auditSummary, record } from './log';
import type { QuoteStatusReader } from './status';
import {
  SignerRefused,
  verifyAuthPayload,
  verifyChainOrder,
  verifyLineQuoteAndPayload,
  verifyOrderAndRun,
  verifyPayroll,
  verifyReturnQuoteAndPayload,
  verifyShieldQuoteAndPayload,
  type CheckedIntent,
  type VerifyPolicy,
} from './verify';

const RELEASE_GRACE_MS = 15 * 60_000;

interface ActiveRow {
  id: string;
  deposit_address: string;
  deposit_memo: string | null;
  payload: string;
  signature: string;
  public_key: string;
  expires_at: Date;
  amount_in: string;
}

type ReleaseDecision = { next: 'REFUNDED' | 'EXPIRED_UNDEPOSITED' | 'SETTLED'; oneClickStatus: string } | null;

export interface SignerOptions extends VerifyPolicy {
  now?: () => number;
}

export interface RunRequest {
  business: string;
  order: TreasuryOrder;
  salt: string;
  lines: IntentsPayoutLine[];
  run: number;
  quote: QuoteResponse;
  payload: string;
}

export interface LineRequest extends RunRequest {
  index: number;
}

export interface ReturnRequest extends RunRequest {
  amount: string;
}

export interface AuthRequest {
  business: string;
  orderId: string;
  run: number;
  payload: string;
}

export interface SignedResult {
  signedData: RawEd25519SignedPayload;
  reused: boolean;
}

function runLockId(business: string, orderId: string, run: number): string {
  const h = createHash('sha256').update(`run-lock|${business}|${orderId}|${run}`).digest();
  return h.readBigInt64BE(0).toString();
}

export class TreasurySignerService {
  private readonly now: () => number;

  constructor(
    private readonly pool: Pool,
    private readonly keys: SignerKeys,
    private readonly chain: SignerChain,
    private readonly statuses: QuoteStatusReader,
    private readonly opts: SignerOptions,
  ) {
    this.now = opts.now ?? (() => Date.now());
  }

  identity() {
    return {
      network: this.opts.networkId,
      treasury: this.opts.treasury,
      quoteKey: this.opts.quoteKey,
      auditKey: this.keys.auditKey.publicKey,
      maxLineFeeUnits: this.opts.maxLineFeeUnits.toString(),
      maxReturnFeeUnits: this.opts.maxReturnFeeUnits.toString(),
      maxShieldFeeUnits: this.opts.maxShieldFeeUnits.toString(),
      maxSlippageBps: this.opts.maxSlippageBps,
    };
  }

  accounts(business: string, orderId: string, count: number): { accounts: string[] } {
    try {
      return { accounts: this.keys.accounts(business, orderId, count) };
    } catch {
      throw new SignerRefused('bad_request');
    }
  }

  async audit() {
    return auditSummary(this.pool, this.keys.auditKey.publicKey);
  }

  async signAuth(req: AuthRequest): Promise<SignedResult> {
    let runKey;
    try {
      runKey = this.keys.runKey(req.business, req.orderId, req.run);
    } catch {
      throw new SignerRefused('bad_request');
    }
    const payload = verifyAuthPayload(req.payload, runKey.accountId, this.now());
    return { signedData: runKey.signRaw(payload), reused: false };
  }

  async signShield(req: RunRequest): Promise<SignedResult> {
    const now = this.now();
    const runKey = this.keyFor(req.business, req.order?.order_id, req.run);
    verifyOrderAndRun(this.opts, req.business, req.order, req.run, runKey.accountId);
    verifyPayroll(req.order, req.salt, req.lines);
    const chain = await this.readChain(req.business, req.order.order_id);
    verifyChainOrder(chain, this.opts, req.business, req.order, req.run, 'shield');
    const checked = verifyShieldQuoteAndPayload(this.opts, req.order, runKey.accountId, req.quote, req.payload, now);
    return this.issue({
      kind: 'shield',
      business: req.business,
      order: req.order,
      run: req.run,
      lineIndex: null,
      payload: req.payload,
      checked,
      runKey,
      allowSettledRelease: false,
      checkBudget: false,
      now,
    });
  }

  async signLine(req: LineRequest): Promise<SignedResult> {
    const now = this.now();
    const runKey = this.keyFor(req.business, req.order?.order_id, req.run);
    verifyOrderAndRun(this.opts, req.business, req.order, req.run, runKey.accountId);
    verifyPayroll(req.order, req.salt, req.lines);
    if (!Number.isInteger(req.index) || req.index < 0 || req.index >= req.lines.length) {
      throw new SignerRefused('bad_request');
    }
    const chain = await this.readChain(req.business, req.order.order_id);
    verifyChainOrder(chain, this.opts, req.business, req.order, req.run, 'spend');
    const checked = verifyLineQuoteAndPayload(this.opts, req.order, runKey.accountId, req.lines[req.index]!, req.quote, req.payload, now);
    return this.issue({
      kind: 'line',
      business: req.business,
      order: req.order,
      run: req.run,
      lineIndex: req.index,
      payload: req.payload,
      checked,
      runKey,
      allowSettledRelease: false,
      checkBudget: true,
      now,
    });
  }

  async signReturn(req: ReturnRequest): Promise<SignedResult> {
    const now = this.now();
    const runKey = this.keyFor(req.business, req.order?.order_id, req.run);
    verifyOrderAndRun(this.opts, req.business, req.order, req.run, runKey.accountId);
    verifyPayroll(req.order, req.salt, req.lines);
    const chain = await this.readChain(req.business, req.order.order_id);
    if (chain || !(await this.wasShielded(req))) verifyChainOrder(chain, this.opts, req.business, req.order, req.run, 'return');
    const checked = verifyReturnQuoteAndPayload(this.opts, req.business, req.order, runKey.accountId, req.amount, req.quote, req.payload, now);
    return this.issue({
      kind: 'return',
      business: req.business,
      order: req.order,
      run: req.run,
      lineIndex: null,
      payload: req.payload,
      checked,
      runKey,
      allowSettledRelease: true,
      checkBudget: true,
      now,
    });
  }

  private keyFor(business: string, orderId: string, run: number) {
    try {
      return this.keys.runKey(business, orderId, run);
    } catch {
      throw new SignerRefused('bad_request');
    }
  }

  private async readChain(business: string, orderId: string) {
    let state;
    try {
      state = await Promise.all([this.chain.paused(), this.chain.order(business, orderId)]);
    } catch {
      throw new SignerRefused('unavailable');
    }
    const [paused, order] = state;
    if (paused) throw new SignerRefused('treasury_paused');
    return order;
  }

  private async wasShielded(req: RunRequest): Promise<boolean> {
    const r = await this.pool.query(
      `select 1 from signed_intents
       where business = $1 and order_id = $2 and run = $3 and kind = 'shield' and status in ('ACTIVE', 'SETTLED') and asset_id = $4 and amount_in = $5`,
      [req.business, req.order.order_id, req.run, `nep141:${req.order.token}`, req.order.total],
    );
    return r.rowCount !== 0;
  }

  private async findBlocking(
    q: Pool | PoolClient,
    kind: 'shield' | 'line' | 'return',
    business: string,
    orderId: string,
    run: number,
    lineIndex: number | null,
  ): Promise<ActiveRow | null> {
    if (kind === 'return') {
      const r = await q.query<ActiveRow>(
        `select id, deposit_address, deposit_memo, payload, signature, public_key, expires_at, amount_in::text
         from signed_intents
         where business = $1 and order_id = $2 and run = $3 and kind = 'return' and status = 'ACTIVE'
         limit 1`,
        [business, orderId, run],
      );
      return r.rows[0] ?? null;
    }
    if (kind === 'shield') {
      const r = await q.query<ActiveRow>(
        `select id, deposit_address, deposit_memo, payload, signature, public_key, expires_at, amount_in::text
         from signed_intents
         where business = $1 and order_id = $2 and run = $3 and kind = 'shield' and status in ('ACTIVE', 'SETTLED')
         limit 1`,
        [business, orderId, run],
      );
      return r.rows[0] ?? null;
    }
    const r = await q.query<ActiveRow>(
      `select id, deposit_address, deposit_memo, payload, signature, public_key, expires_at, amount_in::text
       from signed_intents
       where business = $1 and order_id = $2 and run = $3 and kind = 'line' and line_index = $4 and status in ('ACTIVE', 'SETTLED')
       limit 1`,
      [business, orderId, run, lineIndex],
    );
    return r.rows[0] ?? null;
  }

  private async checkRelease(prev: ActiveRow, allowSettledRelease: boolean, now: number): Promise<ReleaseDecision> {
    let statusRes;
    try {
      statusRes = await this.statuses.status(prev.deposit_address, prev.deposit_memo);
    } catch {
      throw new SignerRefused('unavailable');
    }
    const oneClickStatus = String(statusRes?.status ?? '');
    if (oneClickStatus === 'REFUNDED') return { next: 'REFUNDED', oneClickStatus };
    if (oneClickStatus === 'PENDING_DEPOSIT' && now > prev.expires_at.getTime() + RELEASE_GRACE_MS) {
      return { next: 'EXPIRED_UNDEPOSITED', oneClickStatus };
    }
    if (allowSettledRelease && oneClickStatus === 'SUCCESS') {
      return { next: 'SETTLED', oneClickStatus };
    }
    return null;
  }

  private async freedBudget(
    args: { business: string; order: TreasuryOrder; run: number; checked: CheckedIntent; now: number },
    ownId: string | null,
  ): Promise<Array<{ id: string; release: NonNullable<ReleaseDecision> }>> {
    const { rows } = await this.pool.query<ActiveRow & { status: string }>(
      `select id, deposit_address, deposit_memo, payload, signature, public_key, expires_at, amount_in::text, status
       from signed_intents
       where business = $1 and order_id = $2 and run = $3 and kind in ('line', 'return') and status in ('ACTIVE', 'SETTLED') and id is distinct from $4`,
      [args.business, args.order.order_id, args.run, ownId],
    );
    let over = rows.reduce((sum, row) => sum + BigInt(row.amount_in), BigInt(args.checked.amountIn)) - BigInt(args.order.total);
    const freed: Array<{ id: string; release: NonNullable<ReleaseDecision> }> = [];
    for (const row of rows) {
      if (over <= 0n) break;
      if (row.status !== 'ACTIVE') continue;
      const release = await this.checkRelease(row, false, args.now);
      if (!release) continue;
      freed.push({ id: row.id, release });
      over -= BigInt(row.amount_in);
    }
    return freed;
  }

  private async issue(args: {
    kind: 'shield' | 'line' | 'return';
    business: string;
    order: TreasuryOrder;
    run: number;
    lineIndex: number | null;
    payload: string;
    checked: CheckedIntent;
    runKey: ReturnType<SignerKeys['runKey']>;
    allowSettledRelease: boolean;
    checkBudget: boolean;
    now: number;
  }): Promise<SignedResult> {
    const pre = await this.findBlocking(this.pool, args.kind, args.business, args.order.order_id, args.run, args.lineIndex);
    if (pre && pre.deposit_address === args.checked.depositAddress && pre.payload === args.payload) {
      return {
        signedData: { standard: 'raw_ed25519', payload: pre.payload, public_key: pre.public_key, signature: pre.signature },
        reused: true,
      };
    }
    let release: ReleaseDecision = null;
    if (pre) {
      release = await this.checkRelease(pre, args.allowSettledRelease, args.now);
      if (!release) throw new SignerRefused('already_signed');
    }

    const freed = args.checkBudget ? await this.freedBudget(args, pre?.id ?? null) : [];

    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock($1::bigint)', [runLockId(args.business, args.order.order_id, args.run)]);
      const current = await this.findBlocking(client, args.kind, args.business, args.order.order_id, args.run, args.lineIndex);
      if (current && current.deposit_address === args.checked.depositAddress && current.payload === args.payload) {
        await client.query('commit');
        return {
          signedData: { standard: 'raw_ed25519', payload: current.payload, public_key: current.public_key, signature: current.signature },
          reused: true,
        };
      }
      if (current) {
        if (!pre || current.id !== pre.id || !release) throw new SignerRefused('already_signed');
        await client.query(
          'update signed_intents set status = $1, last_oneclick_status = $2, updated_at = $3 where id = $4',
          [release.next, release.oneClickStatus, new Date(args.now), current.id],
        );
      }
      for (const row of freed) {
        await client.query("update signed_intents set status = $1, last_oneclick_status = $2, updated_at = $3 where id = $4 and status = 'ACTIVE'", [
          row.release.next,
          row.release.oneClickStatus,
          new Date(args.now),
          row.id,
        ]);
      }
      if (args.checkBudget) {
        const sumRow = await client.query<{ used: string }>(
          `select coalesce(sum(amount_in), 0)::text as used
           from signed_intents
           where business = $1 and order_id = $2 and run = $3 and kind in ('line', 'return') and status in ('ACTIVE', 'SETTLED')`,
          [args.business, args.order.order_id, args.run],
        );
        const used = BigInt(sumRow.rows[0]?.used ?? '0');
        if (used + BigInt(args.checked.amountIn) > BigInt(args.order.total)) {
          throw new SignerRefused('budget_exceeded');
        }
      }
      const signedData = args.runKey.signRaw(args.payload);
      await client.query(
        `insert into signed_intents(
          id, business, order_id, run, kind, line_index, deposit_address, deposit_memo,
          asset_id, amount_in, amount_out, payload, signature, public_key, expires_at, status, created_at, updated_at
        ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'ACTIVE',$16,$16)`,
        [
          randomUUID(),
          args.business,
          args.order.order_id,
          args.run,
          args.kind,
          args.lineIndex,
          args.checked.depositAddress,
          args.checked.depositMemo,
          args.checked.assetId,
          args.checked.amountIn,
          args.checked.amountOut,
          signedData.payload,
          signedData.signature,
          signedData.public_key,
          new Date(args.checked.expiresAtMs),
          new Date(args.now),
        ],
      );
      const detail: Record<string, string> = {
        kind: args.kind,
        business: args.business,
        order_id: args.order.order_id,
        run: String(args.run),
      };
      if (args.lineIndex !== null) detail.line_index = String(args.lineIndex);
      if (release) detail.replaced = release.next;
      await record(client, this.keys.auditKey, args.now, 'signed', detail);
      await client.query('commit');
      return { signedData, reused: false };
    } catch (err) {
      await client.query('rollback').catch(() => {});
      if ((err as { code?: string }).code === '23505') throw new SignerRefused('already_signed');
      throw err;
    } finally {
      client.release();
    }
  }
}
