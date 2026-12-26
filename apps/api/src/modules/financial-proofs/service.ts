import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import { withTx, withUserTx } from '@obiba/db';
import { APP_CONFIG, appOrigin, type AppConfig } from '../../config';
import { appError } from '../../errors';
import { AuditService } from '../../infra/audit';
import { PG_POOL } from '../../infra/tokens';
import { Approvals } from '../../security/approvals';
import { identityOf, type ObibaRequest } from '../../security/request';
import { claimProblem, evaluateClaim, type ClaimFailure, type ClaimPeriod, type IncomeDetail } from './claims';
import { CredentialIssuer, linkHash, type CredentialBody } from './credential';
import { SalaryEvidence } from './evidence';

export const VALID_DAYS = [7, 30, 90] as const;
const LINK_KEY = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECIPIENT = /^[^\x00-\x1f\x7f<>\u200b-\u200f\u2028-\u202e\u2066-\u2069]{2,60}$/u;

export interface ProofRequest {
  claim: string;
  months: number | null;
  minimum: number | null;
  preparedFor: string;
  validDays: number;
  employers?: string[] | null;
}

export interface SalaryEmployer {
  id: string;
  name: string;
  legalName: string;
}

export type ReviewFailure = ClaimFailure | 'EMPLOYER_NOT_CONFIRMED' | 'OWN_BUSINESS' | 'STILL_PROCESSING';

export interface ProofReview {
  verified: boolean;
  reason: ReviewFailure | null;
  statement: string | null;
  basis: string | null;
  period: string | null;
  name: string;
  tag: string | null;
  preparedFor: string;
  validDays: number;
  detail: IncomeDetail | null;
  reviewHash: string | null;
}

interface Prepared {
  review: ProofReview;
  period: ClaimPeriod | null;
  payoutIds: string[];
  wallets: string[];
}

export type PublicProofState = 'VALID' | 'EXPIRED' | 'REVOKED' | 'NOT_FOUND';

export interface PublicProof {
  state: PublicProofState;
  payload: string | null;
  signature: string | null;
  publicKey: string | null;
}

const closed = (state: PublicProofState): PublicProof => ({ state, payload: null, signature: null, publicKey: null });

@Injectable()
export class FinancialProofs {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly evidence: SalaryEvidence,
    private readonly issuer: CredentialIssuer,
    private readonly approvals: Approvals,
    private readonly audit: AuditService,
  ) {}

  get enabled(): boolean {
    return this.issuer.enabled;
  }

  private clean(input: ProofRequest): ProofRequest {
    const request = { claim: input.claim, months: input.months ?? null, minimum: input.minimum ?? null, preparedFor: input.preparedFor.normalize('NFKC').replace(/\s+/g, ' ').trim(), validDays: input.validDays, employers: input.employers ?? null };
    const problem = claimProblem(request);
    if (problem) throw appError('BAD_INPUT', problem);
    if (!RECIPIENT.test(request.preparedFor)) throw appError('BAD_INPUT', 'preparedFor');
    if (!(VALID_DAYS as readonly number[]).includes(request.validDays)) throw appError('BAD_INPUT', 'validDays');
    return request;
  }

  private async prepare(req: ObibaRequest, request: ProofRequest, now: Date): Promise<Prepared> {
    if (!this.enabled) throw appError('SERVICE_PAUSED');
    const identity = identityOf(req);
    const holder = await withUserTx(this.pool, identity.uid, async (c) =>
      (await c.query<{ display_name: string; handle: string | null }>('select display_name, handle from identity.users where uid = $1', [identity.uid])).rows[0],
    );
    if (!holder) throw appError('PROFILE_REQUIRED');
    const found = await this.evidence.load({ uid: identity.uid, email: identity.email, emailVerified: identity.emailVerified, authTime: identity.authTime });
    const outcome = evaluateClaim(request, found.payments, now);
    const base = { name: holder.display_name, tag: holder.handle, preparedFor: request.preparedFor, validDays: request.validDays };
    if (!outcome.ok) {
      const reason: ReviewFailure = found.problems.has('employer_unverified')
        ? 'EMPLOYER_NOT_CONFIRMED'
        : found.problems.has('own_business') || found.problems.has('own_decision') || found.problems.has('self_funded')
          ? 'OWN_BUSINESS'
          : found.problems.has('unsettled')
            ? 'STILL_PROCESSING'
            : outcome.reason;
      return { review: { ...base, verified: false, reason, statement: null, basis: null, period: null, detail: null, reviewHash: null }, period: null, payoutIds: [], wallets: found.wallets };
    }
    const reviewHash = createHash('sha256')
      .update(JSON.stringify([identity.uid, request.claim, request.months, request.minimum, outcome.statement, outcome.basis, outcome.period, base, outcome.detail ?? null]))
      .digest('hex');
    return {
      review: { ...base, verified: true, reason: null, statement: outcome.statement, basis: outcome.basis, period: outcome.period.text, detail: outcome.detail ?? null, reviewHash },
      period: outcome.period,
      payoutIds: outcome.payoutIds,
      wallets: found.wallets,
    };
  }

  async employers(req: ObibaRequest): Promise<SalaryEmployer[]> {
    if (!this.enabled) throw appError('SERVICE_PAUSED');
    const { uid, email, emailVerified, authTime } = identityOf(req);
    const { payments } = await this.evidence.load({ uid, email, emailVerified, authTime });
    const found = new Map(payments.map((p) => [p.businessId, { id: p.businessId, name: p.employer.name, legalName: p.employer.legalName }]));
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id, 'en'));
  }

  async review(req: ObibaRequest, input: ProofRequest): Promise<ProofReview> {
    return (await this.prepare(req, this.clean(input), new Date())).review;
  }

  approvalOptions(req: ObibaRequest, reviewHash: string): Promise<string | null> {
    if (!/^[0-9a-f]{64}$/.test(reviewHash)) throw appError('BAD_INPUT', 'reviewHash');
    return this.approvals.paymentOptions(req, `financial_proof:${reviewHash}`);
  }

  async issue(req: ObibaRequest, input: ProofRequest, reviewHash: string, approvalJson: string | null): Promise<{ proofId: string; url: string; expiresAt: string }> {
    const { uid } = identityOf(req);
    const request = this.clean(input);
    const now = new Date();
    const { review, period, payoutIds, wallets } = await this.prepare(req, request, now);
    if (!review.verified || review.reviewHash !== reviewHash) throw appError('CONFLICT', 'review');
    await this.approvals.requirePayment(req, `financial_proof:${reviewHash}`, approvalJson, 'financial_proof.approve');
    const key = randomBytes(32).toString('base64url');
    const link = linkHash(key);
    const issuedAt = now;
    const expiresAt = new Date(issuedAt.getTime() + request.validDays * 86_400_000);
    const body: CredentialBody = {
      v: 1,
      id: randomUUID(),
      issuer: 'Obiba',
      assurance: 'ISSUER_ATTESTED',
      network: this.config.NEAR_NETWORK === 'mainnet' ? 'mainnet' : 'testnet',
      claim: { type: request.claim, months: request.months, minimum: request.minimum },
      result: 'VERIFIED',
      statement: review.statement!,
      basis: review.basis!,
      period: period!,
      subject: { name: review.name, tag: review.tag },
      preparedFor: request.preparedFor,
      ...(review.detail ? { detail: review.detail } : {}),
      link: link.toString('hex'),
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
    const signed = await this.issuer.sign(body);
    const status = await withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{ s: string }>('select ops.issue_financial_proof($1, $2, $3, $4, $5, $6, $7, $8, $9::uuid[], $10::text[]) as s', [
        body.id, request.claim, signed.payload, signed.signature, signed.keyId, link, issuedAt, expiresAt, payoutIds, wallets,
      ]);
      const s = rows[0]?.s ?? 'INVALID';
      if (s === 'OK') await this.audit.record({ actor: uid, action: 'financial_proof.issued', target: body.id, outcome: 'ALLOWED', requestId: req.requestId, details: { claim: request.claim, days: request.validDays } }, c);
      return s;
    });
    if (status === 'LIMIT') throw appError('CONFLICT', 'limit');
    if (status !== 'OK') throw appError('CONFLICT', 'review');
    return { proofId: body.id, url: `${appOrigin(this.config)}/verify/#${key}`, expiresAt: body.expiresAt };
  }

  async list(uid: string) {
    const rows = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ proof_id: string; payload: string; state: string; issued_at: Date; expires_at: Date; revoked_at: Date | null; views: number; recent_views: Date[] }>('select * from ops.my_financial_proofs()')).rows,
    );
    return rows.map((r) => {
      const body = JSON.parse(r.payload) as CredentialBody;
      return {
        proofId: r.proof_id,
        detailed: body.detail !== undefined,
        state: r.state,
        statement: body.statement,
        period: body.period.text,
        preparedFor: body.preparedFor,
        issuedAt: new Date(r.issued_at).toISOString(),
        expiresAt: new Date(r.expires_at).toISOString(),
        views: r.views,
        recentViews: r.recent_views.map((v) => new Date(v).toISOString()),
      };
    });
  }

  async revoke(req: ObibaRequest, proofId: string): Promise<boolean> {
    const { uid } = identityOf(req);
    if (!UUID.test(proofId)) throw appError('BAD_INPUT', 'proofId');
    await withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{ s: string }>('select ops.revoke_financial_proof($1) as s', [proofId]);
      if (rows[0]?.s !== 'OK') throw appError('NOT_FOUND');
      await this.audit.record({ actor: uid, action: 'financial_proof.revoked', target: proofId, outcome: 'ALLOWED', requestId: req.requestId }, c);
    });
    return true;
  }

  async open(key: string): Promise<PublicProof> {
    if (!LINK_KEY.test(key)) return closed('NOT_FOUND');
    const link = linkHash(key);
    return withTx(this.pool, async (c) => {
      const row = (await c.query<{ proof_id: string; payload: string; signature: string; key_id: string; expires_at: Date; state: string }>('select * from ops.open_financial_proof($1)', [link])).rows[0];
      if (!row) return closed('NOT_FOUND');
      const read = this.issuer.read({ payload: row.payload, signature: row.signature, keyId: row.key_id }, { id: row.proof_id, link: link.toString('hex'), expiresAt: new Date(row.expires_at) });
      if (!read) {
        await this.audit.record({ actor: 'public', action: 'financial_proof.verify', target: row.proof_id, outcome: 'DENIED', details: { reason: 'signature' } }, c);
        return closed('NOT_FOUND');
      }
      if (row.state === 'EXPIRED') return closed('EXPIRED');
      if (row.state !== 'ACTIVE') return closed('REVOKED');
      await c.query('select ops.record_financial_proof_view($1)', [link]);
      return { state: 'VALID', payload: row.payload, signature: row.signature, publicKey: read.publicKey };
    });
  }
}
