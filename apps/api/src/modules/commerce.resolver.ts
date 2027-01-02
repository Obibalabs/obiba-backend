import { randomBytes, randomInt } from 'node:crypto';
import { Inject } from '@nestjs/common';
import { Args, Context, Mutation, Query, Resolver } from '@nestjs/graphql';
import type Redis from 'ioredis';
import type { Pool, PoolClient } from 'pg';
import { withTx, withUserTx } from '@obiba/db';
import { emailJob, enqueueEmail, newHexId, publishUserEvents, type BusinessRole } from '@obiba/domain';
import { appError } from '../errors';
import {
  BusinessCommerceView,
  BusinessMemberView,
  BusinessMembershipView,
  BusinessView,
  CommerceBalance,
  CommercePayoutResult,
  PaymentApproval,
  CheckoutItemView,
  CheckoutPaymentView,
  CheckoutPayResult,
  CheckoutView,
  CommerceView,
  CreateBusinessInput,
  CreatePaymentLinkInput,
  PublicCheckoutView,
} from '../graphql/types';
import { APP_CONFIG, type AppConfig } from '../config';
import { AuditService } from '../infra/audit';
import { FeeEngine } from '../infra/fees';
import { formatUsdUnits, notifyUser } from '../infra/notify';
import { Approvals } from '../security/approvals';
import { FxRates } from '../infra/fx';
import { PG_POOL, REDIS } from '../infra/tokens';
import { AddsMoney, Public, RateLimit, RequireFreshSession } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import { activeAccount } from './payments.resolver';

export const QUOTE_SECONDS = 600;
const SETTLE_SECONDS = 3;
const REFUND_SECONDS = 5;
const MAX_AMOUNT = 5_000_000n;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const EXPIRY_MINUTES = new Set([30, 1440, 10080]);
const CATEGORIES = new Set(['Food and drink', 'Retail', 'Health and pharmacy', 'Services', 'Education', 'Transport', 'Other']);
const WALLETS = new Set(['Meteor Wallet', 'MyNearWallet', 'HERE Wallet', 'Intear Wallet', 'Sender']);
const REFUND_REASONS = new Set(['Customer request', 'Item unavailable', 'Order cancelled', 'Late or failed delivery', 'Duplicate payment', 'Other']);
const REPORT_REASONS = new Set([
  'I didn\u2019t receive what I paid for',
  'I was charged the wrong amount',
  'I don\u2019t recognise this business',
  'The business looked different from what I expected',
  'Something else',
]);
const CHECKOUT_ID = /^[0-9a-f]{24}$/;
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHECKOUT_KEY = /^([0-9a-f]{24}|[A-HJ-NP-Z2-9]{6})$/;
const REFERENCE = /^[A-Z0-9-]{1,24}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const MONEY = /^(\d{1,9})(?:\.(\d{1,2}))?$/;
const BUSINESS_ID = /^[0-9a-f]{24}$/;
const CREATION_KEY = /^[0-9a-f]{32}$/;
const HANDLE = /^[a-z0-9_]{3,24}$/;
const ROLES = new Set<BusinessRole>(['admin', 'payroll_maker', 'payroll_checker', 'treasury_operator', 'viewer']);
const BUSINESS_ERRORS: Record<string, [Parameters<typeof appError>[0], string]> = {
  BUSINESS_FORBIDDEN: ['FORBIDDEN', 'business'],
  BUSINESS_LIMIT: ['CONFLICT', 'businessLimit'],
  BUSINESS_MEMBER_UNKNOWN: ['NOT_FOUND', 'handle'],
  BUSINESS_MEMBER_INACTIVE: ['BAD_INPUT', 'handle'],
  BUSINESS_OWNER_ADMIN: ['CONFLICT', 'owner'],
  BUSINESS_LAST_ADMIN: ['CONFLICT', 'lastAdmin'],
  BUSINESS_ROLE_INVALID: ['BAD_INPUT', 'role'],
  BUSINESS_PRIVACY_INVALID: ['BAD_INPUT', 'privacyMode'],
  COMMERCE_NO_ACCOUNT: ['FORBIDDEN', 'account'],
};

type Json = Record<string, unknown>;

const PAYOUT_CLIENT_ID = /^[A-Za-z0-9_-]{16,64}$/;
const PAYOUT_UNITS = /^[1-9]\d{0,12}$/;

function payoutInput(businessId: string, units: string): void {
  if (!BUSINESS_ID.test(businessId)) throw appError('BAD_INPUT', 'businessId');
  if (!PAYOUT_UNITS.test(units)) throw appError('BAD_INPUT', 'units');
}

function payoutBinding(businessId: string, units: string): string {
  return `commerce_payout:${businessId}:treasury:${units}`;
}

function checkoutBinding(checkoutId: string, sourceAccountId: string, usdc: string): string {
  return `checkout:${checkoutId}:${sourceAccountId}:${usdc}`;
}

async function primaryPublicAccount(c: PoolClient, uid: string): Promise<string | null> {
  const r = await c.query<{ id: string }>(
    "select id from identity.personal_accounts where uid = $1 and account_type = 'PUBLIC' and status = 'ACTIVE' order by slot asc limit 1",
    [uid],
  );
  return r.rows[0]?.id ?? null;
}

function hex24(): string {
  return randomBytes(12).toString('hex');
}

function code(): string {
  return Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
}

function receipt(): string {
  const part = () => randomBytes(2).toString('hex').toUpperCase();
  return `OB-${part()}-${part()}`;
}

function txRef(): string {
  const chars = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  return Array.from({ length: 44 }, () => chars[randomInt(chars.length)]).join('');
}

function pesewas(value: string, field: string): bigint {
  const m = MONEY.exec(value.trim().replace(/,/g, ''));
  if (!m) throw appError('BAD_INPUT', field);
  const v = BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
  if (v <= 0n) throw appError('BAD_INPUT', field);
  return v;
}

function cedis(p: bigint): string {
  return `${p / 100n}.${(p % 100n).toString().padStart(2, '0')}`;
}

function rateMicro(rate: string): bigint {
  const [w, f = ''] = rate.split('.');
  return BigInt(w || '0') * 1_000_000n + BigInt(f.slice(0, 6).padEnd(6, '0'));
}

function usdcFor(p: bigint, rate: string): bigint {
  const r = rateMicro(rate);
  return (p * 10_000_000_000n + r - 1n) / r;
}

function clean(value: string | undefined | null, max: number): string {
  return (value ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
}

function iso(v: unknown): string {
  return new Date(String(v)).toISOString();
}

function items(v: unknown): CheckoutItemView[] {
  return (Array.isArray(v) ? v : []).map((i: Json) => ({ name: String(i.name), qty: Number(i.qty), unit: String(i.unit) }));
}

function business(b: Json): BusinessView {
  return {
    businessId: String(b.businessId),
    name: String(b.name),
    legalName: String(b.legalName),
    category: String(b.category),
    city: String(b.city),
    supportEmail: String(b.supportEmail),
    prefix: String(b.prefix),
    ownerAccount: String(b.ownerAccount),
    since: String(b.since),
    privacyMode: b.privacyMode === 'CONFIDENTIAL' ? 'CONFIDENTIAL' : 'PUBLIC',
    confidentialAccountRef: b.confidentialAccountRef == null ? null : String(b.confidentialAccountRef),
  };
}

function checkout(c: Json): CheckoutView {
  return {
    checkoutId: String(c.checkoutId),
    code: String(c.code),
    businessId: String(c.businessId),
    reference: String(c.reference),
    note: c.note == null ? null : String(c.note),
    items: items(c.items),
    amount: String(c.amount),
    rate: String(c.rate),
    usdc: String(c.usdc),
    quotedAt: iso(c.quotedAt),
    createdAt: iso(c.createdAt),
    expiresAt: iso(c.expiresAt),
    status: String(c.status),
    requested: c.requested === true,
    paymentId: c.paymentId == null ? null : String(c.paymentId),
    customer: c.customer ? { accountId: String((c.customer as Json).accountId), displayName: (c.customer as Json).displayName == null ? null : String((c.customer as Json).displayName), handle: (c.customer as Json).handle == null ? null : String((c.customer as Json).handle) } : null,
  };
}

function payment(p: Json): CheckoutPaymentView {
  return {
    paymentId: String(p.paymentId),
    receipt: String(p.receipt),
    checkoutId: String(p.checkoutId),
    businessId: String(p.businessId),
    reference: String(p.reference),
    items: items(p.items),
    amount: String(p.amount),
    rate: String(p.rate),
    usdc: String(p.usdc),
    fee: String(p.fee),
    method: String(p.method),
    wallet: p.wallet == null ? null : String(p.wallet),
    payerName: String(p.payerName),
    payerAccount: p.payerAccount == null ? null : String(p.payerAccount),
    mine: p.mine === true,
    txRef: String(p.txRef),
    createdAt: iso(p.createdAt),
    settlesAt: iso(p.settlesAt),
    refunds: (Array.isArray(p.refunds) ? p.refunds : []).map((r: Json) => ({ refundId: String(r.refundId), amount: String(r.amount), usdc: String(r.usdc), reason: String(r.reason), createdAt: iso(r.createdAt), completesAt: iso(r.completesAt) })),
    reports: (Array.isArray(p.reports) ? p.reports : []).map((r: Json) => ({ reportId: String(r.reportId), reason: String(r.reason), detail: String(r.detail), createdAt: iso(r.createdAt) })),
  };
}

function publicView(v: Json | null): PublicCheckoutView | null {
  if (!v) return null;
  return { checkout: checkout(v.checkout as Json), business: business(v.business as Json), own: v.own === true, forMe: v.forMe === true, payment: v.payment ? payment(v.payment as Json) : null };
}

function dbMessage(err: unknown): string {
  return (err as { message?: string }).message ?? '';
}

function businessError(err: unknown): never {
  const mapped = BUSINESS_ERRORS[dbMessage(err)];
  if (mapped) throw appError(mapped[0], mapped[1]);
  throw err;
}

function businessId(value: string): string {
  if (!BUSINESS_ID.test(value)) throw appError('NOT_FOUND', 'business');
  return value;
}

function membership(m: Json): BusinessMembershipView {
  return { business: business(m.business as Json), role: String(m.role), owner: m.owner === true, actions: (m.actions as string[]).map(String) };
}

function member(m: Json): BusinessMemberView {
  return { uid: String(m.uid), displayName: String(m.displayName), handle: m.handle ? String(m.handle) : null, role: String(m.role), owner: m.owner === true, addedAt: iso(m.addedAt) };
}

function uniqueOn(err: unknown, constraint: string): boolean {
  const e = err as { code?: string; constraint?: string };
  return e.code === '23505' && e.constraint === constraint;
}

@Resolver()
export class CommerceResolver {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly fx: FxRates,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly approvals: Approvals,
    private readonly fees: FeeEngine,
  ) {}

  private async rate(): Promise<string> {
    const r = await this.fx.usdGhs();
    if (!r) throw appError('SERVICE_PAUSED', 'rate');
    return r.rate;
  }

  private async load(c: PoolClient, key: string): Promise<PublicCheckoutView | null> {
    const r = await c.query<{ v: Json | null }>('select ops.public_checkout($1) as v', [key]);
    return publicView(r.rows[0]?.v ?? null);
  }

  private async ownerOf(c: PoolClient, businessId: string): Promise<string | null> {
    const r = await c.query<{ uid: string | null }>('select ops.commerce_business_owner($1) as uid', [businessId]);
    return r.rows[0]?.uid ?? null;
  }

  @Query(() => CommerceView)
  async commerce(@Context('req') req: ObibaRequest): Promise<CommerceView> {
    const { uid } = identityOf(req);
    const r = await withUserTx(this.pool, uid, (c) => c.query<{ v: Json }>('select ops.my_commerce() as v'));
    const v = r.rows[0]!.v;
    const rate = await this.fx.usdGhs();
    return {
      requests: (v.requests as Json[]).map(checkout),
      purchases: (v.purchases as Json[]).map(payment),
      merchants: (v.merchants as Json[]).map(business),
      rate: rate?.rate ?? null,
    };
  }

  @Query(() => [BusinessMembershipView])
  async myBusinesses(@Context('req') req: ObibaRequest): Promise<BusinessMembershipView[]> {
    const { uid } = identityOf(req);
    const r = await withUserTx(this.pool, uid, (c) => c.query<{ v: Json[] }>('select ops.my_businesses() as v'));
    return r.rows[0]!.v.map(membership);
  }

  @Query(() => BusinessCommerceView)
  async businessCommerce(@Context('req') req: ObibaRequest, @Args('businessId') id: string): Promise<BusinessCommerceView> {
    const { uid } = identityOf(req);
    const b = businessId(id);
    const v = await withUserTx(this.pool, uid, async (c) => {
      try {
        return (await c.query<{ v: Json }>('select ops.business_overview($1) as v', [b])).rows[0]!.v;
      } catch (err) {
        return businessError(err);
      }
    });
    const rate = v.payments ? await this.fx.usdGhs() : null;
    return {
      business: business(v.business as Json),
      links: v.links ? (v.links as Json[]).map(checkout) : null,
      payments: v.payments ? (v.payments as Json[]).map(payment) : null,
      rate: rate?.rate ?? null,
    };
  }

  @Query(() => [BusinessMemberView])
  async businessMembers(@Context('req') req: ObibaRequest, @Args('businessId') id: string): Promise<BusinessMemberView[]> {
    const { uid } = identityOf(req);
    const b = businessId(id);
    return withUserTx(this.pool, uid, async (c) => {
      try {
        return (await c.query<{ v: Json[] }>('select ops.business_members_view($1) as v', [b])).rows[0]!.v.map(member);
      } catch (err) {
        return businessError(err);
      }
    });
  }

  @Mutation(() => [BusinessMemberView])
  @RequireFreshSession()
  @RateLimit('commerce_write')
  async setBusinessMemberRole(
    @Context('req') req: ObibaRequest,
    @Args('businessId') id: string,
    @Args('handle') rawHandle: string,
    @Args('role', { type: () => String, nullable: true }) role: string | null,
  ): Promise<BusinessMemberView[]> {
    const { uid } = identityOf(req);
    const b = businessId(id);
    const handle = rawHandle.trim().replace(/^@/, '').toLowerCase();
    if (!HANDLE.test(handle)) throw appError('BAD_INPUT', 'handle');
    if (role !== null && !ROLES.has(role as BusinessRole)) throw appError('BAD_INPUT', 'role');
    return withUserTx(this.pool, uid, async (c) => {
      let changed: { uid: string; display_name: string; previous_role: string | null; business_name: string };
      try {
        changed = (await c.query('select * from ops.set_business_member($1, $2, $3)', [b, handle, role])).rows[0];
      } catch (err) {
        return businessError(err);
      }
      if (changed.previous_role !== role) {
        const change = role === null ? 'REMOVED' : changed.previous_role ? 'CHANGED' : 'ADDED';
        await this.audit.record({ actor: uid, action: `business.member.${change.toLowerCase()}`, target: b, outcome: 'ALLOWED', requestId: req.requestId, details: { member: changed.uid, role } }, c);
        if (changed.uid !== uid) {
          await enqueueEmail(c, emailJob('BUSINESS_ROLE_CHANGED', { uid: changed.uid }, `business-role:${b}:${newHexId()}`, { businessName: changed.business_name, memberName: null, role: role as BusinessRole | null, change }));
        }
      }
      return (await c.query<{ v: Json[] }>('select ops.business_members_view($1) as v', [b])).rows[0]!.v.map(member);
    });
  }

  @Query(() => PublicCheckoutView, { nullable: true })
  @Public()
  @RateLimit('checkout_view')
  async publicCheckout(@Context('req') req: ObibaRequest, @Args('key') key: string): Promise<PublicCheckoutView | null> {
    const k = key.trim();
    if (!CHECKOUT_KEY.test(k) && !CHECKOUT_KEY.test(k.toUpperCase())) throw appError('BAD_INPUT', 'key');
    const run = (c: PoolClient) => this.load(c, k);
    return req.identity ? withUserTx(this.pool, req.identity.uid, run) : withTx(this.pool, run);
  }

  @Mutation(() => BusinessMembershipView)
  @RateLimit('commerce_write')
  async createBusiness(@Context('req') req: ObibaRequest, @Args('input') input: CreateBusinessInput): Promise<BusinessMembershipView> {
    const { uid } = identityOf(req);
    if (!CREATION_KEY.test(input.creationKey)) throw appError('BAD_INPUT', 'creationKey');
    const name = clean(input.name, 48);
    const legal = clean(input.legalName, 80) || name;
    const city = clean(input.city, 40);
    const email = clean(input.supportEmail, 254);
    if (name.length < 2) throw appError('BAD_INPUT', 'name');
    if (city.length < 2) throw appError('BAD_INPUT', 'city');
    if (!CATEGORIES.has(input.category)) throw appError('BAD_INPUT', 'category');
    if (!EMAIL.test(email)) throw appError('BAD_INPUT', 'supportEmail');
    const rawPrivacy = (input.privacyMode ?? 'PUBLIC').trim().toUpperCase();
    if (rawPrivacy !== 'PUBLIC' && rawPrivacy !== 'CONFIDENTIAL') throw appError('BAD_INPUT', 'privacyMode');
    const words = name.split(' ').filter(Boolean);
    const prefix = (words.length > 1 ? words.slice(0, 2).map((w) => w[0]).join('') : name.slice(0, 2)).toUpperCase().replace(/[^A-Z0-9]/g, 'X').padEnd(2, 'X');
    const id = hex24();
    return withUserTx(this.pool, uid, async (c) => {
      await activeAccount(c, uid);
      let created: string;
      try {
        created = (
          await c.query<{ id: string }>(
            'select ops.create_business($1, $2, $3, $4, $5, $6, $7, $8, $9) as id',
            [id, input.creationKey, name, legal, input.category, city, email, prefix, rawPrivacy],
          )
        ).rows[0]!.id;
      } catch (err) {
        return businessError(err);
      }
      if (created === id) {
        await this.audit.record(
          { actor: uid, action: 'business.create', target: id, outcome: 'ALLOWED', requestId: req.requestId, details: { privacyMode: rawPrivacy } },
          c,
        );
        await enqueueEmail(
          c,
          emailJob('BUSINESS_CREATED', { uid }, `business:created:${id}`, {
            businessName: name.slice(0, 80),
            privacyMode: rawPrivacy as 'PUBLIC' | 'CONFIDENTIAL',
            at: new Date().toISOString(),
          }),
        );
      }
      const mine = (await c.query<{ v: Json[] }>('select ops.my_businesses() as v')).rows[0]!.v.map(membership);
      return mine.find((m) => m.business.businessId === created)!;
    });
  }

  @Mutation(() => CheckoutView)
  @RateLimit('commerce_write')
  @AddsMoney()
  async createPaymentLink(@Context('req') req: ObibaRequest, @Args('input') input: CreatePaymentLinkInput): Promise<CheckoutView> {
    const { uid } = identityOf(req);
    const b = businessId(input.businessId);
    const amount = pesewas(input.amount, 'amount');
    if (amount > MAX_AMOUNT) throw appError('BAD_INPUT', 'amount');
    const reference = clean(input.reference, 24).toUpperCase();
    if (!REFERENCE.test(reference)) throw appError('BAD_INPUT', 'reference');
    if (!EXPIRY_MINUTES.has(input.expiresInMinutes)) throw appError('BAD_INPUT', 'expiresInMinutes');
    const note = clean(input.note, 80) || null;
    const rate = await this.rate();
    const usdc = usdcFor(amount, rate);
    const lineItems = JSON.stringify([{ name: note ?? reference, qty: 1, unit: cedis(amount) }]);
    const expires = new Date(Date.now() + input.expiresInMinutes * 60_000).toISOString();
    const customerAccount = clean(input.customerAccount, 64) || null;
    return withUserTx(this.pool, uid, async (c) => {
      let customerUid: string | null = null;
      if (customerAccount) {
        customerUid = (await c.query<{ uid: string }>('select uid from ops.invoice_payer($1)', [customerAccount])).rows[0]?.uid ?? null;
        if (!customerUid || customerUid === uid) throw appError('BAD_INPUT', 'customerAccount');
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        const id = hex24();
        await c.query('savepoint link');
        try {
          await c.query('select ops.create_checkout($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11)', [b, id, code(), reference, note, lineItems, cedis(amount), rate, usdc.toString(), expires, customerUid]);
        } catch (err) {
          await c.query('rollback to savepoint link');
          if (uniqueOn(err, 'checkouts_code_key')) continue;
          if (dbMessage(err) === 'CHECKOUT_REFERENCE_TAKEN' || uniqueOn(err, 'checkouts_open_reference')) throw appError('CONFLICT', 'reference');
          if (dbMessage(err) === 'BUSINESS_FORBIDDEN') throw appError('FORBIDDEN', 'business');
          if (dbMessage(err) === 'CHECKOUT_CUSTOMER_INVALID') throw appError('BAD_INPUT', 'customerAccount');
          throw err;
        }
        await this.audit.record({ actor: uid, action: 'checkout.create', target: id, outcome: 'ALLOWED', requestId: req.requestId }, c);
        const view = await this.load(c, id);
        return view!.checkout;
      }
      throw appError('CONFLICT', 'code');
    });
  }

  @Mutation(() => String)
  @RateLimit('commerce_write')
  async cancelPaymentLink(@Context('req') req: ObibaRequest, @Args('checkoutId') checkoutId: string): Promise<string> {
    return this.close(req, checkoutId, 'CANCEL');
  }

  @Mutation(() => String)
  @RateLimit('commerce_write')
  async declineCheckout(@Context('req') req: ObibaRequest, @Args('checkoutId') checkoutId: string): Promise<string> {
    return this.close(req, checkoutId, 'DECLINE');
  }

  private async close(req: ObibaRequest, checkoutId: string, action: 'CANCEL' | 'DECLINE'): Promise<string> {
    const { uid } = identityOf(req);
    if (!CHECKOUT_ID.test(checkoutId)) throw appError('BAD_INPUT', 'checkoutId');
    return withUserTx(this.pool, uid, async (c) => {
      let status: string | null;
      try {
        status = (await c.query<{ s: string | null }>('select ops.close_checkout($1, $2) as s', [checkoutId, action])).rows[0]?.s ?? null;
      } catch (err) {
        if (dbMessage(err) === 'CHECKOUT_NOT_FOUND') throw appError('NOT_FOUND', 'checkoutId');
        throw err;
      }
      if (!status) throw appError('CONFLICT', 'checkoutId');
      await this.audit.record({ actor: uid, action: `checkout.${action.toLowerCase()}`, target: checkoutId, outcome: 'ALLOWED', requestId: req.requestId }, c);
      return status;
    });
  }

  @Mutation(() => PublicCheckoutView, { nullable: true })
  @Public()
  @RateLimit('checkout_view')
  async requoteCheckout(@Context('req') req: ObibaRequest, @Args('checkoutId') checkoutId: string): Promise<PublicCheckoutView | null> {
    if (!CHECKOUT_ID.test(checkoutId)) throw appError('BAD_INPUT', 'checkoutId');
    const rate = await this.rate();
    const run = async (c: PoolClient) => {
      const current = await this.load(c, checkoutId);
      if (!current) return null;
      const usdc = usdcFor(pesewas(current.checkout.amount, 'amount'), rate);
      await c.query('select ops.requote_checkout($1, $2, $3)', [checkoutId, rate, usdc.toString()]);
      return this.load(c, checkoutId);
    };
    return req.identity ? withUserTx(this.pool, req.identity.uid, run) : withTx(this.pool, run);
  }

  @Mutation(() => CheckoutPayResult)
  @RateLimit('checkout_pay')
  async payCheckout(
    @Context('req') req: ObibaRequest,
    @Args('checkoutId') checkoutId: string,
    @Args('sourceAccountId', { type: () => String, nullable: true }) sourceAccountId: string | null,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<CheckoutPayResult> {
    const { uid } = identityOf(req);
    if (!CHECKOUT_ID.test(checkoutId)) throw appError('BAD_INPUT', 'checkoutId');
    if (sourceAccountId != null && !ACCOUNT_ID.test(sourceAccountId)) throw appError('BAD_INPUT', 'sourceAccountId');
    const terms = await withUserTx(this.pool, uid, async (c) => {
      const source = sourceAccountId ?? (await primaryPublicAccount(c, uid));
      const view = await this.load(c, checkoutId);
      return { source, usdc: view?.checkout.usdc ?? null };
    });
    if (!terms.usdc) return { status: 'NOT_FOUND', payment: null };
    if (!terms.source) return { status: 'SOURCE_NOT_FOUND', payment: null };
    const source = terms.source;
    const usdc = terms.usdc;
    const fee = await this.fees.decide('BUSINESS_COLLECTION');
    await this.approvals.requirePayment(req, checkoutBinding(checkoutId, source, usdc), approvalJson ?? null, 'checkout.approve');
    const done = await withUserTx(this.pool, uid, async (c) => {
      const name = (await c.query<{ display_name: string | null }>('select display_name from identity.users where uid = $1', [uid])).rows[0]?.display_name ?? 'Obiba customer';
      const paymentId = hex24();
      const status = (
        await c.query<{ s: string }>('select ops.pay_checkout_from_account($1, $2, $3, $4, $5, $6, $7, $8) as s', [
          checkoutId,
          paymentId,
          receipt(),
          source,
          name.slice(0, 80),
          fee.bps,
          QUOTE_SECONDS,
          usdc,
        ])
      ).rows[0]!.s;
      await this.audit.record({ actor: uid, action: 'checkout.pay', target: checkoutId, outcome: status === 'OK' ? 'ALLOWED' : 'DENIED', requestId: req.requestId, details: { status, method: 'OBIBA' } }, c);
      const view = status === 'OK' || status === 'ALREADY_PAID' ? await this.load(c, checkoutId) : null;
      if (status === 'ALREADY_PAID') return { status: 'SUCCEEDED', payment: view?.payment ?? null, owner: null };
      if (status !== 'OK') return { status, payment: null, owner: null };
      const owner = view ? await this.ownerOf(c, view.checkout.businessId) : null;
      const payment = view?.payment ?? (await this.paymentById(c, paymentId));
      if (owner && payment) {
        const usd = formatUsdUnits(payment.usdc, 6);
        await notifyUser(c, owner, 'BUSINESS_PAYMENT_RECEIVED', payment.paymentId, false, {
          title: `Payment link paid (${usd})`,
          body: `${payment.payerName} paid your business payment link.`,
          href: '/business/payments',
          category: 'business',
          scope: 'business',
        });
      }
      return { status: 'SUCCEEDED', payment, owner };
    });
    if (done.owner && done.payment) {
      await publishUserEvents(this.redis, [
        { uid: done.owner, kind: 'invoice', id: done.payment.paymentId, status: 'PAID' },
        { uid: done.owner, kind: 'notification', id: done.payment.paymentId, status: 'BUSINESS_PAYMENT_RECEIVED' },
      ]);
    }
    return { status: done.status, payment: done.payment };
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginCheckoutApproval(@Context('req') req: ObibaRequest, @Args('checkoutId') checkoutId: string, @Args('sourceAccountId') sourceAccountId: string): Promise<PaymentApproval> {
    const { uid } = identityOf(req);
    if (!CHECKOUT_ID.test(checkoutId)) throw appError('BAD_INPUT', 'checkoutId');
    if (!ACCOUNT_ID.test(sourceAccountId)) throw appError('BAD_INPUT', 'sourceAccountId');
    const usdc = await withUserTx(this.pool, uid, async (c) => (await this.load(c, checkoutId))?.checkout.usdc ?? null);
    if (!usdc) throw appError('NOT_FOUND', 'checkoutId');
    return { optionsJson: await this.approvals.paymentOptions(req, checkoutBinding(checkoutId, sourceAccountId, usdc)) };
  }

  @Query(() => CommerceBalance)
  async commerceBalance(@Context('req') req: ObibaRequest, @Args('businessId') businessId: string): Promise<CommerceBalance> {
    const { uid } = identityOf(req);
    if (!BUSINESS_ID.test(businessId)) throw appError('BAD_INPUT', 'businessId');
    return withUserTx(this.pool, uid, async (c) => {
      try {
        type Row = { available: string; in_transit: string; transferred: string; payouts: Json[]; held: string; next_release_at: Date | null; released: string; refunding: string };
        const r = (await c.query<Row>('select available, in_transit, transferred, payouts, held, next_release_at, released, refunding from ops.commerce_balance($1)', [businessId])).rows[0]!;
        return {
          available: r.available,
          inTransit: r.in_transit,
          transferred: r.transferred,
          held: r.held,
          nextReleaseAt: r.next_release_at ? new Date(r.next_release_at).toISOString() : null,
          released: r.released,
          refunding: r.refunding,
          payouts: (r.payouts as Array<Record<string, string | null>>).map((x) => ({
            payoutId: x.payoutId!,
            units: x.units!,
            state: x.state!,
            failure: x.failure ?? null,
            createdAt: new Date(x.createdAt!).toISOString(),
            completedAt: x.completedAt ? new Date(x.completedAt).toISOString() : null,
            automatic: (x as Record<string, unknown>).automatic === true,
          })),
        };
      } catch (err) {
        if (dbMessage(err) === 'BUSINESS_FORBIDDEN') throw appError('FORBIDDEN', 'business');
        throw err;
      }
    });
  }

  @Mutation(() => PaymentApproval)
  @RateLimit('passkey_approval', 'passkey_options_ip')
  async beginCommercePayoutApproval(
    @Context('req') req: ObibaRequest,
    @Args('businessId') businessId: string,
    @Args('units') units: string,
  ): Promise<PaymentApproval> {
    const { uid } = identityOf(req);
    payoutInput(businessId, units);
    const allowed = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ ok: boolean }>("select ops.business_can($1, $2, 'treasury.manage') as ok", [businessId, uid])).rows[0]?.ok === true,
    ).catch(() => false);
    if (!allowed) throw appError('FORBIDDEN', 'businessId');
    return { optionsJson: await this.approvals.paymentOptions(req, payoutBinding(businessId, units)) };
  }

  @Mutation(() => CommercePayoutResult)
  @RateLimit('commerce_write')
  async payoutCommerceBalance(
    @Context('req') req: ObibaRequest,
    @Args('businessId') businessId: string,
    @Args('units') units: string,
    @Args('clientId') clientId: string,
    @Args('approvalJson', { type: () => String, nullable: true }) approvalJson: string | null,
  ): Promise<CommercePayoutResult> {
    const { uid } = identityOf(req);
    payoutInput(businessId, units);
    if (!PAYOUT_CLIENT_ID.test(clientId)) throw appError('BAD_INPUT', 'clientId');
    await this.approvals.requirePayment(req, payoutBinding(businessId, units), approvalJson ?? null, 'commerce.payout_approve');
    return withUserTx(this.pool, uid, async (c) => {
      const payoutId = hex24();
      const out = (await c.query<{ status: string; payout_id: string | null }>('select status, payout_id from ops.payout_commerce($1, $2, $3, $4)', [payoutId, businessId, clientId, units])).rows[0]!;
      await this.audit.record({ actor: uid, action: 'commerce.payout', target: businessId, outcome: out.status === 'OK' ? 'ALLOWED' : 'DENIED', requestId: req.requestId, details: { status: out.status } }, c);
      if (out.status !== 'OK') return { status: out.status, payoutId: null };
      return { status: 'SUCCEEDED', payoutId: out.payout_id };
    });
  }

  @Mutation(() => CheckoutPayResult)
  @Public()
  @RateLimit('checkout_pay')
  async payCheckoutWithWallet(@Context('req') req: ObibaRequest, @Args('checkoutId') checkoutId: string, @Args('wallet') wallet: string): Promise<CheckoutPayResult> {
    if (!CHECKOUT_ID.test(checkoutId)) throw appError('BAD_INPUT', 'checkoutId');
    if (!WALLETS.has(wallet)) throw appError('BAD_INPUT', 'wallet');
    if (!this.config.COMMERCE_WALLET_PAYMENTS) return { status: 'ROUTE_UNAVAILABLE', payment: null };
    const run =(c: PoolClient) => this.pay(c, req, req.identity?.uid ?? null, checkoutId, 'NEAR_WALLET', wallet, 'NEAR wallet', null);
    const done = req.identity ? await withUserTx(this.pool, req.identity.uid, run) : await withTx(this.pool, run);
    if (done.owner && done.payment) {
      await publishUserEvents(this.redis, [
        { uid: done.owner, kind: 'invoice', id: done.payment.paymentId, status: 'PAID' },
        { uid: done.owner, kind: 'notification', id: done.payment.paymentId, status: 'BUSINESS_PAYMENT_RECEIVED' },
      ]);
    }
    return { status: done.status, payment: done.payment };
  }

  private async pay(c: PoolClient, req: ObibaRequest, uid: string | null, checkoutId: string, method: 'OBIBA' | 'NEAR_WALLET', wallet: string | null, payerName: string, payerAccount: string | null) {
    const fee = await this.fees.decide('BUSINESS_COLLECTION');
    const paymentId = hex24();
    const status = (
      await c.query<{ s: string }>('select ops.pay_checkout($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) as s', [
        checkoutId,
        paymentId,
        receipt(),
        method,
        wallet,
        payerName.slice(0, 80),
        payerAccount,
        txRef(),
        fee.bps,
        QUOTE_SECONDS,
        SETTLE_SECONDS,
      ])
    ).rows[0]!.s;
    await this.audit.record({ actor: uid ?? 'public', action: 'checkout.pay', target: checkoutId, outcome: status === 'OK' ? 'ALLOWED' : 'DENIED', requestId: req.requestId, details: { status, method } }, c);
    if (status !== 'OK') return { status, payment: null, owner: null };
    const view = await this.load(c, checkoutId);
    const owner = view ? await this.ownerOf(c, view.checkout.businessId) : null;
    const paid = view?.payment ?? (await this.paymentById(c, paymentId));
    if (owner && paid) {
      const usd = formatUsdUnits(paid.usdc, 6);
      await notifyUser(c, owner, 'BUSINESS_PAYMENT_RECEIVED', paid.paymentId, false, {
        title: `Payment link paid (${usd})`,
        body: `${paid.payerName} paid your business payment link.`,
        href: '/business/payments',
        category: 'business',
        scope: 'business',
      });
    }
    return { status: 'SUCCEEDED', payment: paid, owner };
  }

  private async paymentById(c: PoolClient, paymentId: string): Promise<CheckoutPaymentView | null> {
    const r = await c.query<{ v: Json | null }>('select ops.commerce_payment($1) as v', [paymentId]);
    return r.rows[0]?.v ? payment(r.rows[0].v) : null;
  }

  @Mutation(() => CheckoutPayResult)
  @RateLimit('commerce_write')
  async refundCheckoutPayment(
    @Context('req') req: ObibaRequest,
    @Args('paymentId') paymentId: string,
    @Args('amount') amount: string,
    @Args('reason') reason: string,
  ): Promise<CheckoutPayResult> {
    const { uid } = identityOf(req);
    if (!CHECKOUT_ID.test(paymentId)) throw appError('BAD_INPUT', 'paymentId');
    if (!REFUND_REASONS.has(reason)) throw appError('BAD_INPUT', 'reason');
    const value = pesewas(amount, 'amount');
    return withUserTx(this.pool, uid, async (c) => {
      const status = (await c.query<{ s: string }>('select ops.refund_checkout_payment($1, $2, $3, $4, $5) as s', [hex24(), paymentId, cedis(value), reason, REFUND_SECONDS])).rows[0]!.s;
      await this.audit.record({ actor: uid, action: 'checkout.refund', target: paymentId, outcome: status === 'OK' || status === 'PENDING' ? 'ALLOWED' : 'DENIED', requestId: req.requestId, details: { status, amount: cedis(value) } }, c);
      if (status === 'PENDING') return { status: 'REFUND_PENDING', payment: await this.paymentById(c, paymentId) };
      if (status !== 'OK') return { status, payment: null };
      const refunded = await this.paymentById(c, paymentId);
      if (refunded) {
        await notifyUser(c, uid, 'BUSINESS_REFUND_ISSUED', paymentId, false, {
          title: 'Business refund completed',
          body: `Refunded payment to ${refunded.payerName}.`,
          href: '/business/payments',
          category: 'business',
          scope: 'business',
        });
      }
      return { status: 'REFUNDED', payment: refunded };
    });
  }

  @Mutation(() => String)
  @RateLimit('commerce_write')
  async reportCheckoutPayment(@Context('req') req: ObibaRequest, @Args('paymentId') paymentId: string, @Args('reason') reason: string, @Args('detail') detail: string): Promise<string> {
    const { uid } = identityOf(req);
    if (!CHECKOUT_ID.test(paymentId)) throw appError('BAD_INPUT', 'paymentId');
    if (!REPORT_REASONS.has(reason)) throw appError('BAD_INPUT', 'reason');
    const id = `CS-${randomBytes(3).toString('hex').toUpperCase()}`;
    const ok = await withUserTx(this.pool, uid, async (c) => (await c.query<{ ok: boolean }>('select ops.report_checkout_payment($1, $2, $3, $4) as ok', [id, paymentId, reason, clean(detail, 600)])).rows[0]?.ok === true);
    if (!ok) throw appError('NOT_FOUND', 'paymentId');
    return id;
  }

}
