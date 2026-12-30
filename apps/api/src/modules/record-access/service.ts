import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { APP_CONFIG, appOrigin, type AppConfig } from '../../config';
import { appError } from '../../errors';
import { AuditService } from '../../infra/audit';
import { PG_POOL, PRIVATE_BALANCES } from '../../infra/tokens';
import { Approvals, parseCeremonyResponse } from '../../security/approvals';
import { identityOf, type ObibaRequest } from '../../security/request';
import type { PrivateBalances } from '../private-balance.resolver';
import { AccountStatement, STATEMENT_ROWS, StatementsResolver, statementRange } from '../statements.resolver';

export const ACCESS_DAYS = [7, 30, 90] as const;
const LINK_KEY = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BUSINESS_ID = /^[0-9a-f]{24}$/;
const HANDLE = /^@([a-z0-9_]{3,24})$/;
const EMAIL = /^[^\s@<>"',;\x00-\x1f]{1,64}@[a-z0-9.-]{3,185}$/;

export interface AccessRequest {
  businessId: string | null;
  auditor: string;
  from: string;
  to: string;
  validDays: number;
}

interface Prepared {
  auditorUid: string | null;
  auditorEmail: string | null;
  label: string;
  from: Date;
  to: Date;
  bound: string;
}

export interface OpenedRecords {
  owner: string;
  business: boolean;
  recordsFrom: string;
  recordsTo: string;
  expiresAt: string;
  accounts: AccountStatement[];
}

const linkHash = (key: string) => createHash('sha256').update(`obiba-record-access:${key}`).digest();

@Injectable()
export class RecordAccess {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PRIVATE_BALANCES) private readonly balances: PrivateBalances,
    private readonly statements: StatementsResolver,
    private readonly approvals: Approvals,
    private readonly audit: AuditService,
  ) {}

  private async prepare(uid: string, input: AccessRequest): Promise<Prepared> {
    const { from, to } = statementRange(input.from, input.to);
    if (input.businessId !== null && !BUSINESS_ID.test(input.businessId)) throw appError('BAD_INPUT', 'businessId');
    if (!(ACCESS_DAYS as readonly number[]).includes(input.validDays)) throw appError('BAD_INPUT', 'validDays');
    const label = input.auditor.trim().toLowerCase();
    const handle = HANDLE.exec(label)?.[1];
    if (!handle && !EMAIL.test(label)) throw appError('BAD_INPUT', 'auditor');
    const auditorUid = handle ? await withUserTx(this.pool, uid, async (c) => (await c.query<{ uid: string | null }>('select ops.record_access_auditor($1) as uid', [handle])).rows[0]?.uid ?? null) : null;
    if (handle && (!auditorUid || auditorUid === uid)) throw appError('BAD_INPUT', 'auditor');
    const terms = createHash('sha256').update(JSON.stringify([uid, input.businessId, auditorUid, label, from.toISOString(), to.toISOString(), input.validDays])).digest('hex');
    return { auditorUid, auditorEmail: handle ? null : label, label, from, to, bound: `record_access:${terms}` };
  }

  async begin(req: ObibaRequest, input: AccessRequest): Promise<string> {
    const { uid } = identityOf(req);
    const options = await this.approvals.options(uid, (await this.prepare(uid, input)).bound);
    if (!options) throw appError('PASSKEY_REJECTED');
    return options;
  }

  async grant(req: ObibaRequest, input: AccessRequest, approvalJson: string): Promise<{ accessId: string; url: string; expiresAt: string }> {
    const { uid } = identityOf(req);
    const p = await this.prepare(uid, input);
    if (!(await this.approvals.verify(req, uid, p.bound, approvalJson, 'record_access.approve'))) throw appError('PASSKEY_REJECTED');
    const { id: credential } = parseCeremonyResponse<{ id: string }>(approvalJson);
    const key = randomBytes(32).toString('base64url');
    const accessId = randomUUID();
    const expiresAt = new Date(Date.now() + input.validDays * 86_400_000);
    const status = await withUserTx(this.pool, uid, async (c) => {
      const { rows } = await c.query<{ s: string }>('select ops.grant_record_access($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) as s', [
        accessId, input.businessId, p.auditorUid, p.auditorEmail, p.label, p.from, p.to, linkHash(key), credential, expiresAt,
      ]);
      const s = rows[0]?.s ?? 'FORBIDDEN';
      await this.audit.record({ actor: uid, action: 'record_access.granted', target: s === 'OK' ? accessId : undefined, outcome: s === 'OK' ? 'ALLOWED' : 'DENIED', requestId: req.requestId }, c);
      return s;
    });
    if (status === 'SELF') throw appError('BAD_INPUT', 'auditor');
    if (status === 'LIMIT') throw appError('CONFLICT', 'limit');
    if (status !== 'OK') throw appError('FORBIDDEN');
    return { accessId, url: `${appOrigin(this.config)}/records/#${key}`, expiresAt: expiresAt.toISOString() };
  }

  async list(uid: string, businessId: string | null) {
    if (businessId !== null && !BUSINESS_ID.test(businessId)) throw appError('BAD_INPUT', 'businessId');
    const rows = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ access_id: string; auditor: string; records_from: Date; records_to: Date; created_at: Date; expires_at: Date; state: string; views: string; last_views: Date[] }>('select * from ops.my_record_access($1)', [businessId])).rows,
    );
    return rows.map((r) => ({
      accessId: r.access_id, auditor: r.auditor, state: r.state, recordsFrom: r.records_from.toISOString(), recordsTo: r.records_to.toISOString(),
      createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(), views: Number(r.views), lastViews: r.last_views.map((v) => new Date(v).toISOString()),
    }));
  }

  async cancel(req: ObibaRequest, accessId: string): Promise<boolean> {
    const { uid } = identityOf(req);
    if (!UUID.test(accessId)) throw appError('BAD_INPUT', 'accessId');
    await withUserTx(this.pool, uid, async (c) => {
      if ((await c.query<{ s: string }>('select ops.cancel_record_access($1) as s', [accessId])).rows[0]?.s !== 'OK') throw appError('NOT_FOUND');
      await this.audit.record({ actor: uid, action: 'record_access.cancelled', target: accessId, outcome: 'ALLOWED', requestId: req.requestId }, c);
    });
    return true;
  }

  async open(req: ObibaRequest, key: string, rawFrom: string | null, rawTo: string | null): Promise<OpenedRecords> {
    const { uid, email, emailVerified } = identityOf(req);
    if (!LINK_KEY.test(key)) throw appError('NOT_FOUND');
    if ((rawFrom === null) !== (rawTo === null)) throw appError('BAD_INPUT', 'from');
    const range = rawFrom !== null && rawTo !== null ? statementRange(rawFrom, rawTo) : null;
    const found = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ status: string; owner_uid: string; business_id: string | null; owner_name: string; records_from: Date; records_to: Date; expires_at: Date }>(
        'select * from ops.open_record_access($1, $2, $3, $4)', [linkHash(key), emailVerified ? email : null, range?.from ?? null, range?.to ?? null])).rows[0],
    );
    if (found?.status === 'EXPIRED' || found?.status === 'CANCELLED') throw appError('EXPIRED');
    if (found?.status === 'PAUSED') throw appError('SERVICE_PAUSED');
    if (found?.status === 'DATES') throw appError('FORBIDDEN', 'from');
    if (found?.status !== 'OK') throw appError('NOT_FOUND');
    const from = range?.from ?? found.records_from;
    const to = range?.to ?? found.records_to;
    const accounts = found.business_id
      ? [await this.business(found.owner_uid, found.business_id, from, to)]
      : await this.statements.read({ uid: found.owner_uid, email: '', emailVerified: false, authTime: Math.floor(Date.now() / 1000) }, from, to);
    return {
      owner: found.owner_name, business: found.business_id !== null, recordsFrom: found.records_from.toISOString(), recordsTo: found.records_to.toISOString(), expiresAt: found.expires_at.toISOString(),
      accounts: accounts.map((a, n) => ({ ...a, rows: a.rows.map((r, i) => ({ ...r, id: `${n}-${i}` })) })),
    };
  }

  private async business(owner: string, businessId: string, from: Date, to: Date): Promise<AccountStatement> {
    const desk = this.balances.desk;
    if (!desk) throw appError('SERVICE_PAUSED');
    const found = await desk.businessStatement({ uid: owner, email: null, emailVerified: true, authTime: Math.floor(Date.now() / 1000) }, businessId, from, to, STATEMENT_ROWS, 'treasury.statement.shared').catch((err: { code?: string }) => {
      throw err?.code === 'LIMIT_EXCEEDED' ? appError('BAD_INPUT', 'period') : appError('SERVICE_PAUSED');
    });
    return { ...found, confidential: false, needsDevice: false };
  }
}
