import { randomBytes, randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { Pool, PoolClient } from 'pg';
import { publishUserEvents, type EventPublisher, type IntentsPayoutLine, type PasskeyApproval, type TreasuryOrder } from '@obiba/domain';
import {
  checkSignedQuote, confidentialImtAssetId, INTENTS_NEAR_SALT_HEX, OneClickError,
  type OneClickClient, type QuoteRequest, type QuoteResponse, type RawEd25519SignedPayload,
} from '@obiba/intents';
import { SignerRefusal, type TreasuryChain, type TreasurySigner } from './treasury-clients';

type OrderState = 'READY' | 'FUNDING' | 'SHIELDING' | 'PAYING' | 'RETURNING' | 'CLOSING' | 'DONE' | 'VOID' | 'REVIEW';
type MoveKind = 'shield' | 'line' | 'return';
type Step = 'settled' | 'waiting' | 'released' | 'review';

interface OrderRow {
  order_id: string;
  business_id: string;
  chain_id: string;
  body: TreasuryOrder;
  digest: string;
  salt: string;
  total: string;
  state: OrderState;
  attempts: number;
}

interface LineRow {
  line_index: number;
  state: 'WAITING' | 'PAID' | 'FAILED' | 'SKIPPED';
  line: IntentsPayoutLine;
  recipient_uid: string;
  payout_id: string;
}

interface MoveRow {
  id: string;
  state: 'QUOTED' | 'SIGNED' | 'SENT' | 'SETTLED' | 'RELEASED';
  quote: QuoteResponse;
  payload: string;
  signed: RawEd25519SignedPayload | null;
  deposit_address: string;
  deposit_memo: string | null;
  amount_in: string;
  amount_out: string;
  expires_at: Date;
  sent_at: Date | null;
}

export interface TreasuryRunOptions {
  chain: TreasuryChain;
  signer: TreasurySigner;
  oneclick: Pick<OneClickClient, 'quote' | 'status' | 'generateIntent' | 'submitIntent' | 'authenticate' | 'accountBalances'>;
  quoteKey: string;
  treasury: string;
  token: string;
  paused: () => Promise<boolean>;
  publisher?: EventPublisher;
  now?: () => number;
  quoteWindowMs?: number;
  dustUnits?: bigint;
  returnSlippageBps?: number;
  depositEveryMs?: number;
}

const LOCK = 'obiba:treasury-runs';
const RELEASE_GRACE_MS = 16 * 60_000;
const END_MARGIN_MS = 5 * 60_000;
const RESEND_MS = 60_000;
const MAX_REFUNDS = 3;
const LINES_AT_ONCE = 4;
const RETRY_SECONDS = 15;
const DISCARD = new Set(['bad_quote', 'bad_payload', 'fee_too_high', 'budget_exceeded']);
const WAIT = new Set(['treasury_paused', 'unavailable', 'order_not_active', 'run_not_funded', 'chain_mismatch']);

class Hold extends Error {
  constructor(
    readonly note: string,
    readonly seconds = RETRY_SECONDS,
  ) {
    super(note);
  }
}

class NeedsReview extends Error {}

export function authPayload(signerId: string, nowMs: number): string {
  const deadlineMs = nowMs + 4 * 60_000;
  const nonce = randomBytes(32);
  Buffer.from('5628f6c6', 'hex').copy(nonce, 0);
  nonce[4] = 0;
  Buffer.from(INTENTS_NEAR_SALT_HEX, 'hex').copy(nonce, 5);
  nonce.writeBigUInt64LE(BigInt(deadlineMs) * 1_000_000n, 9);
  nonce.writeBigUInt64LE(BigInt(nowMs) * 1_000_000n, 17);
  return JSON.stringify({ signer_id: signerId, verifying_contract: 'intents.near', deadline: new Date(deadlineMs).toISOString(), nonce: nonce.toString('base64'), intents: [] });
}

export class TreasuryRuns {
  private depositsAt = 0;

  constructor(
    private readonly pool: Pool,
    private readonly log: Logger,
    private readonly opts: TreasuryRunOptions,
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private get asset(): string {
    return `nep141:${this.opts.token}`;
  }

  async run(): Promise<number> {
    const c = await this.pool.connect();
    try {
      const got = await c.query<{ ok: boolean }>('select pg_try_advisory_lock(hashtextextended($1, 0)) as ok', [LOCK]);
      if (!got.rows[0]?.ok) return 0;
      try {
        await this.register(c);
        const changed = await this.orders(c);
        await this.deposits(c);
        return changed;
      } finally {
        await c.query('select pg_advisory_unlock(hashtextextended($1, 0))', [LOCK]);
      }
    } finally {
      c.release();
    }
  }

  private async register(c: PoolClient): Promise<void> {
    const { rows } = await c.query<{ business_id: string; chain_id: string; founder_key: string; salt: string }>(
      "select business_id, chain_id, founder_key, salt from ops.treasury_businesses where state = 'REGISTERING' order by created_at limit 10",
    );
    for (const row of rows) {
      try {
        if (!(await this.opts.chain.business(row.chain_id))) await this.opts.chain.call({ method: 'register_business', args: { founder: row.founder_key, salt: row.salt } });
        const live = await this.opts.chain.business(row.chain_id);
        if (live?.members.some((m) => m.key === row.founder_key)) {
          await c.query("update ops.treasury_businesses set state = 'ACTIVE', policy_version = $2, updated_at = now() where business_id = $1", [row.business_id, live.policy_version]);
        }
      } catch (err) {
        this.log.warn({ err: brief(err) }, 'treasury registration deferred');
      }
    }
  }

  private async orders(c: PoolClient): Promise<number> {
    const { rows } = await c.query<OrderRow>(
      `select o.order_id, o.business_id, t.chain_id, o.body, o.digest, o.salt, o.total_units::text as total, o.state, o.attempts
         from ops.treasury_orders o join ops.treasury_businesses t on t.business_id = o.business_id
        where o.state in ('READY', 'FUNDING', 'SHIELDING', 'PAYING', 'RETURNING', 'CLOSING') and o.next_at <= to_timestamp($1)
        order by o.next_at, o.order_id limit 20`,
      [this.now() / 1000],
    );
    let changed = 0;
    for (const o of rows) {
      try {
        const next = await this.advance(c, o);
        if (next !== o.state) changed += 1;
      } catch (err) {
        if (err instanceof NeedsReview) {
          await this.set(c, o, 'REVIEW', err.message);
          this.log.error({ orderId: o.order_id, note: err.message }, 'payroll order needs review');
          continue;
        }
        const note = err instanceof Hold ? err.note : 'service_unavailable';
        const seconds = err instanceof Hold ? err.seconds : Math.min(RETRY_SECONDS * 2 ** Math.min(o.attempts, 5), 300);
        if (!(err instanceof Hold)) this.log.warn({ orderId: o.order_id, state: o.state, err: brief(err) }, 'payroll order deferred');
        await c.query('update ops.treasury_orders set attempts = attempts + 1, note = $2, next_at = to_timestamp($3), updated_at = now() where order_id = $1', [o.order_id, note, this.now() / 1000 + seconds]);
      }
    }
    return changed;
  }

  private async set(c: PoolClient, o: OrderRow, state: OrderState, note: string | null = null, funded?: boolean): Promise<OrderState> {
    await c.query(
      'update ops.treasury_orders set state = $2, note = $3, funded = coalesce($4, funded), attempts = 0, next_at = to_timestamp($5), updated_at = now() where order_id = $1',
      [o.order_id, state, note, funded ?? null, this.now() / 1000],
    );
    return state;
  }

  private async halted(): Promise<boolean> {
    return (await this.opts.paused()) || (await this.opts.chain.paused());
  }

  private async advance(c: PoolClient, o: OrderRow): Promise<OrderState> {
    switch (o.state) {
      case 'READY':
        if (await this.halted()) throw new Hold('payments_paused', 60);
        return (await c.query<{ s: OrderState }>('select ops.start_treasury_order($1) as s', [o.order_id])).rows[0]!.s;
      case 'FUNDING':
        return this.fund(c, o);
      case 'SHIELDING': {
        const step = await this.move(c, o, 'shield', null);
        if (step === 'released' && (await this.refunds(c, o, 'shield', null)) >= MAX_REFUNDS) throw new NeedsReview('shield_refunded');
        if (step !== 'settled') throw new Hold('preparing', 5);
        return this.set(c, o, 'PAYING');
      }
      case 'PAYING':
        return this.payLines(c, o);
      case 'RETURNING':
        return this.giveBack(c, o);
      case 'CLOSING':
        return this.close(c, o);
      default:
        return o.state;
    }
  }

  private async fund(c: PoolClient, o: OrderRow): Promise<OrderState> {
    const ref = { business: o.chain_id, order_id: o.order_id };
    const view = await this.opts.chain.order(o.chain_id, o.order_id);
    const ended = BigInt(this.now() - END_MARGIN_MS) * 1_000_000n >= BigInt(o.body.end_at_ns);
    if (view && view.digest !== o.digest) throw new NeedsReview('order_mismatch');
    if (view?.run) {
      const left = BigInt(view.run.remaining);
      if (view.run.inflight !== 0) throw new Hold('funding', 5);
      if (left === 0n) return this.set(c, o, 'SHIELDING', null, true);
      if (left !== BigInt(o.total)) throw new NeedsReview('partly_funded');
      if (view.state === 'cancelled') return this.closeUnfunded(c, o, ref);
    } else if (view && view.runs > 0) {
      if (view.state === 'active' && !ended && (await this.opts.chain.business(o.chain_id))?.policy_version === o.body.policy_version) return this.set(c, o, 'SHIELDING', null, true);
      throw new NeedsReview('run_closed_early');
    } else if (view?.state === 'cancelled' || ended) {
      return this.set(c, o, 'CLOSING', 'not_funded', false);
    }
    if (view?.state === 'paused') throw new Hold('order_paused', 60);
    if (await this.halted()) throw new Hold('payments_paused', 60);
    if (!view) {
      const approvals = await this.approvals(c, o);
      if (!approvals) return this.set(c, o, 'CLOSING', 'approval_not_valid', false);
      const guardian = (await c.query<{ guardian_sig: string | null }>('select guardian_sig from ops.treasury_orders where order_id = $1', [o.order_id])).rows[0]?.guardian_sig;
      if (!guardian) return this.set(c, o, 'CLOSING', 'approval_not_valid', false);
      await this.act(o, { method: 'approve_order', args: { business: o.chain_id, order: o.body, approvals, guardian_sig: guardian } });
      throw new Hold('funding', 1);
    }
    const refused = await this.act(o, { method: view.run ? 'fund_run' : 'open_run', args: ref }, view.run ? ['ERR_EXPIRED', 'ERR_STALE_POLICY'] : ['ERR_STALE_POLICY']);
    if (refused) return view.run ? this.closeUnfunded(c, o, ref) : this.set(c, o, 'CLOSING', 'not_funded', false);
    throw new Hold('funding', 1);
  }

  private async act(o: OrderRow, call: Parameters<TreasuryChain['call']>[0], final: string[] = []): Promise<string | null> {
    const { refused } = await this.opts.chain.call(call);
    if (!refused) return null;
    if (final.includes(refused)) return refused;
    this.log.warn({ orderId: o.order_id, method: call.method, refused }, 'treasury contract refused a payroll step');
    throw new Hold('contract_refused', Math.min(30 * 2 ** Math.min(o.attempts, 6), 1800));
  }

  private async approvals(c: PoolClient, o: OrderRow): Promise<PasskeyApproval[] | null> {
    const live = await this.opts.chain.business(o.chain_id);
    if (!live) throw new Hold('treasury_not_ready', 60);
    if (live.recovery_at_ns !== null) throw new Hold('treasury_recovering', 300);
    if (live.policy_version !== o.body.policy_version) return null;
    const { rows } = await c.query<{ key: string; approval: PasskeyApproval }>('select key, approval from ops.treasury_order_approvals where order_id = $1 order by approved_at', [o.order_id]);
    const able = new Set(live.members.filter((m) => (m.roles & 1) !== 0).map((m) => m.key));
    const valid = rows.filter((r) => able.has(r.key)).slice(0, live.threshold);
    return valid.length >= live.threshold ? valid.map((r) => r.approval) : null;
  }

  private async closeUnfunded(c: PoolClient, o: OrderRow, ref: { business: string; order_id: string }): Promise<OrderState> {
    const { refused } = await this.opts.chain.call({ method: 'close_run', args: ref });
    if (refused) throw new Hold('contract_refused', 300);
    return this.set(c, o, 'CLOSING', 'not_funded', false);
  }

  private async lines(c: PoolClient, o: OrderRow): Promise<LineRow[]> {
    return (await c.query<LineRow>('select line_index, state, line, recipient_uid, payout_id from ops.treasury_order_lines where order_id = $1 order by line_index', [o.order_id])).rows;
  }

  private async payLines(c: PoolClient, o: OrderRow): Promise<OrderState> {
    const open = (await this.lines(c, o)).filter((l) => l.state === 'WAITING');
    let live = 0;
    let trouble: unknown = null;
    for (const l of open) {
      if (live >= LINES_AT_ONCE) break;
      let step: Step;
      try {
        step = await this.move(c, o, 'line', l);
      } catch (err) {
        if (err instanceof NeedsReview) throw err;
        trouble = err;
        live += 1;
        continue;
      }
      if (step === 'settled') await this.settle(c, o, l);
      else if (step === 'released' && (await this.refunds(c, o, 'line', l.line_index)) >= MAX_REFUNDS) {
        await c.query("update ops.treasury_order_lines set state = 'FAILED' where order_id = $1 and line_index = $2 and state = 'WAITING'", [o.order_id, l.line_index]);
      } else live += 1;
    }
    if ((await this.lines(c, o)).some((l) => l.state === 'WAITING')) {
      if (trouble) throw trouble;
      throw new Hold('paying', 3);
    }
    return this.set(c, o, (await this.unspent(c, o)) > (this.opts.dustUnits ?? 10_000n) ? 'RETURNING' : 'CLOSING');
  }

  private async settle(c: PoolClient, o: OrderRow, l: LineRow): Promise<void> {
    const { rows } = await c.query<{ s: string }>('select ops.settle_treasury_line($1, $2) as s', [o.order_id, l.line_index]);
    if (rows[0]?.s !== 'OK') throw new NeedsReview('line_not_booked');
    if (this.opts.publisher) {
      await publishUserEvents(this.opts.publisher, [{ uid: l.recipient_uid, kind: 'balance', id: l.payout_id, status: 'SAVINGS' }]).catch(() => undefined);
    }
  }

  private async unspent(c: PoolClient, o: OrderRow): Promise<bigint> {
    const { rows } = await c.query<{ used: string }>("select coalesce(sum(amount_in), 0)::text as used from ops.treasury_moves where order_id = $1 and kind = 'line' and state = 'SETTLED'", [o.order_id]);
    return BigInt(o.total) - BigInt(rows[0]!.used);
  }

  private async giveBack(c: PoolClient, o: OrderRow): Promise<OrderState> {
    const step = await this.move(c, o, 'return', null);
    if (step === 'released' && (await this.refunds(c, o, 'return', null)) >= MAX_REFUNDS) throw new NeedsReview('return_refunded');
    if (step !== 'settled') throw new Hold('returning_change', 5);
    await c.query(
      "update ops.treasury_orders set returned_units = (select amount_out from ops.treasury_moves where order_id = $1 and kind = 'return' and state = 'SETTLED') where order_id = $1",
      [o.order_id],
    );
    return this.set(c, o, 'CLOSING');
  }

  private async close(c: PoolClient, o: OrderRow): Promise<OrderState> {
    const view = await this.opts.chain.order(o.chain_id, o.order_id);
    if (view?.run) {
      const { refused } = await this.opts.chain.call({ method: 'close_run', args: { business: o.chain_id, order_id: o.order_id } });
      if (refused && refused !== 'ERR_NO_RUN') throw new Hold('contract_refused', 300);
    }
    const { rows } = await c.query<{ s: string }>('select ops.finish_treasury_order($1) as s', [o.order_id]);
    if (rows[0]?.s !== 'OK') throw new NeedsReview('close_not_booked');
    return 'DONE';
  }

  private async refunds(c: PoolClient, o: OrderRow, kind: MoveKind, index: number | null): Promise<number> {
    const { rows } = await c.query<{ n: number }>(
      "select count(*)::integer as n from ops.treasury_moves where order_id = $1 and kind = $2 and line_index is not distinct from $3 and state = 'RELEASED' and reason in ('refunded', 'refused')",
      [o.order_id, kind, index],
    );
    return rows[0]!.n;
  }

  private async live(c: PoolClient, o: OrderRow, kind: MoveKind, index: number | null): Promise<MoveRow | null> {
    const { rows } = await c.query<MoveRow>(
      `select id, state, quote, payload, signed, deposit_address, deposit_memo, amount_in::text, amount_out::text, expires_at, sent_at
         from ops.treasury_moves where order_id = $1 and kind = $2 and line_index is not distinct from $3 and state <> 'RELEASED'`,
      [o.order_id, kind, index],
    );
    return rows[0] ?? null;
  }

  private async move(c: PoolClient, o: OrderRow, kind: MoveKind, line: LineRow | null): Promise<Step> {
    const index = line?.line_index ?? null;
    let m = await this.live(c, o, kind, index);
    if (m?.state === 'SETTLED') return 'settled';
    if (m && m.state !== 'QUOTED') {
      const seen = await this.watch(c, m);
      if (seen) return seen;
    }
    if (await this.halted()) throw new Hold('payments_paused', 60);
    if (!m) m = await this.prepare(c, o, kind, line);
    if (m.state === 'QUOTED') {
      const signed = await this.sign(c, o, kind, index, m);
      if (!signed) return 'released';
      m = { ...m, state: 'SIGNED', signed };
    }
    if (this.now() >= m.expires_at.getTime()) return 'waiting';
    if (m.sent_at && this.now() - m.sent_at.getTime() < RESEND_MS) return 'waiting';
    const res = await this.opts.oneclick.submitIntent({ type: 'swap_transfer', signedData: m.signed! });
    await c.query("update ops.treasury_moves set state = 'SENT', intent_hash = $2, sent_at = to_timestamp($3), updated_at = now() where id = $1", [m.id, res.intentHash ?? null, this.now() / 1000]);
    return 'waiting';
  }

  private async watch(c: PoolClient, m: MoveRow): Promise<Step | null> {
    const s = await this.opts.oneclick.status(m.deposit_address, m.deposit_memo);
    switch (s.status) {
      case 'SUCCESS': {
        const out = s.swapDetails?.amountOut;
        if (out !== undefined && !/^[1-9]\d*$/.test(out)) throw new NeedsReview('bad_status');
        await c.query("update ops.treasury_moves set state = 'SETTLED', amount_out = coalesce($2, amount_out), updated_at = now() where id = $1", [m.id, out ?? null]);
        return 'settled';
      }
      case 'REFUNDED':
        await this.release(c, m, 'refunded');
        return 'released';
      case 'PENDING_DEPOSIT':
        if (this.now() > m.expires_at.getTime() + RELEASE_GRACE_MS) {
          await this.release(c, m, 'expired');
          return 'released';
        }
        return null;
      case 'KNOWN_DEPOSIT_TX':
      case 'PROCESSING':
        return 'waiting';
      default:
        throw new NeedsReview('transfer_unclear');
    }
  }

  private async release(c: PoolClient, m: MoveRow, reason: string): Promise<void> {
    await c.query("update ops.treasury_moves set state = 'RELEASED', reason = $2, updated_at = now() where id = $1", [m.id, reason]);
  }

  private async prepare(c: PoolClient, o: OrderRow, kind: MoveKind, line: LineRow | null): Promise<MoveRow> {
    const account = o.body.accounts[0]!;
    const amount = kind === 'shield' ? o.total : kind === 'line' ? line!.line.amount : (await this.returnable(c, o)).toString();
    const inside = kind === 'shield' ? 'INTENTS' : 'CONFIDENTIAL_INTENTS';
    const sent: QuoteRequest = {
      dry: false,
      swapType: 'EXACT_INPUT',
      slippageTolerance: kind === 'return' ? this.opts.returnSlippageBps ?? 0 : 0,
      originAsset: this.asset,
      depositType: inside,
      destinationAsset: kind === 'line' ? line!.line.destinationAsset : this.asset,
      amount,
      refundTo: account,
      refundType: inside,
      recipient: kind === 'shield' ? account : kind === 'line' ? line!.line.recipient : this.opts.treasury,
      recipientType: kind === 'return' ? 'DESTINATION_CHAIN' : 'CONFIDENTIAL_INTENTS',
      deadline: new Date(this.now() + (this.opts.quoteWindowMs ?? 10 * 60_000)).toISOString(),
      confidentiality: line?.line.confidentiality ?? 'basic',
      ...(kind === 'return' ? { customRecipientMsg: `business:${o.chain_id}` } : {}),
    };
    let quote: QuoteResponse;
    try {
      quote = await this.opts.oneclick.quote(sent);
    } catch (err) {
      if (err instanceof OneClickError && err.code !== 'ONECLICK_UNAVAILABLE') throw new Hold('quote_refused', Math.min(60 * 2 ** Math.min(o.attempts, 5), 1800));
      throw err;
    }
    const check = checkSignedQuote(quote, sent, { signedAssetIds: [this.asset] }, this.opts.quoteKey);
    if (!check.ok) throw new Hold('quote_rejected', 60);
    const address = String(quote.quote.depositAddress);
    const generated = await this.opts.oneclick.generateIntent({ type: 'swap_transfer', standard: 'raw_ed25519', signerId: account, depositAddress: address });
    if (generated.intent.standard !== 'raw_ed25519' || typeof generated.intent.payload !== 'string') throw new Hold('quote_rejected', 60);
    const expires = new Date(String(quote.quote.deadline ?? sent.deadline));
    const row = {
      id: randomUUID(), state: 'QUOTED' as const, quote, payload: generated.intent.payload, signed: null, deposit_address: address,
      deposit_memo: quote.quote.depositMemo === undefined ? null : String(quote.quote.depositMemo),
      amount_in: String(quote.quote.amountIn), amount_out: String(quote.quote.amountOut), expires_at: expires, sent_at: null,
    };
    await c.query(
      `insert into ops.treasury_moves(id, order_id, kind, line_index, quote, payload, deposit_address, deposit_memo, amount_in, amount_out, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [row.id, o.order_id, kind, line?.line_index ?? null, JSON.stringify(quote), row.payload, address, row.deposit_memo, row.amount_in, row.amount_out, expires],
    );
    return row;
  }

  private async sign(c: PoolClient, o: OrderRow, kind: MoveKind, index: number | null, m: MoveRow): Promise<RawEd25519SignedPayload | null> {
    try {
      const signed = await this.opts.signer.sign(kind, {
        business: o.chain_id, order: o.body, salt: o.salt, lines: (await this.lines(c, o)).map((l) => l.line), run: 0, quote: m.quote, payload: m.payload,
        ...(index === null ? {} : { index }), ...(kind === 'return' ? { amount: m.amount_in } : {}),
      });
      await c.query("update ops.treasury_moves set state = 'SIGNED', signed = $2, updated_at = now() where id = $1", [m.id, JSON.stringify(signed)]);
      return signed;
    } catch (err) {
      if (!(err instanceof SignerRefusal)) throw err;
      if (DISCARD.has(err.reason)) {
        await this.release(c, m, 'refused');
        return null;
      }
      if (WAIT.has(err.reason)) throw new Hold(err.reason, 30);
      throw new NeedsReview(err.reason);
    }
  }

  private async returnable(c: PoolClient, o: OrderRow): Promise<bigint> {
    const signerId = o.body.accounts[0]!;
    const signed = await this.opts.signer.signAuth({ business: o.chain_id, orderId: o.order_id, run: 0, payload: authPayload(signerId, this.now()) });
    const session = await this.opts.oneclick.authenticate(signed);
    const tokenId = confidentialImtAssetId(this.asset);
    const { balances } = await this.opts.oneclick.accountBalances(session.accessToken, [tokenId]);
    const held = balances.filter((b) => b.tokenId === tokenId || b.tokenId === this.asset).reduce((sum, b) => sum + BigInt(b.available), 0n);
    const expected = await this.unspent(c, o);
    if (held > expected) throw new NeedsReview('unexpected_balance');
    if (held <= (this.opts.dustUnits ?? 10_000n)) throw new Hold('waiting_for_refund', 30);
    if (held < expected) this.log.warn({ orderId: o.order_id }, 'payroll change is lower than expected');
    return held;
  }

  private async deposits(c: PoolClient): Promise<void> {
    if (this.now() - this.depositsAt < (this.opts.depositEveryMs ?? 0)) return;
    this.depositsAt = this.now();
    const { rows } = await c.query<{ business_id: string; chain_id: string; expected: string }>(
      `select t.business_id, t.chain_id, t.chain_units::text as expected from ops.treasury_businesses t
        where t.state = 'ACTIVE' and not exists (select 1 from ops.treasury_orders o where o.business_id = t.business_id
          and o.state in ('FUNDING', 'SHIELDING', 'PAYING', 'RETURNING', 'CLOSING', 'REVIEW'))
        order by t.updated_at limit 50`,
    );
    for (const row of rows) {
      try {
        const held = await this.opts.chain.balance(row.chain_id);
        const { rows: out } = await c.query<{ s: string }>('select ops.credit_near_treasury($1, $2, $3) as s', [row.business_id, row.expected, held.toString()]);
        if (out[0]?.s === 'SHORT') this.log.error({ businessId: row.business_id }, 'treasury contract holds less than the record; new payrolls wait');
      } catch (err) {
        this.log.warn({ err: brief(err) }, 'treasury balance check deferred');
      }
    }
  }
}

function brief(err: unknown): string {
  return String((err as Error)?.message ?? err).slice(0, 120);
}
