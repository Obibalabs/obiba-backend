import { Inject } from '@nestjs/common';
import { Args, Context, Field, ID, Int, ObjectType, Query, Resolver } from '@nestjs/graphql';
import type { Pool } from 'pg';
import { withUserTx } from '@obiba/db';
import { rescaleUnits, SavingsError, type SavingsContext } from '@obiba/intents';
import { appError } from '../errors';
import { PG_POOL } from '../infra/tokens';
import { RateLimit } from '../security/decorators';
import { identityOf, type ObibaRequest } from '../security/request';
import { SavingsProviders } from './savings.resolver';

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY = 86_400_000;
const LONGEST = 367 * DAY;
const CONFIDENTIAL_DECIMALS = 7;
export const STATEMENT_ROWS = 2_000;

export function statementRange(rawFrom: string, rawTo: string, now = Date.now()): { from: Date; to: Date } {
  const read = (raw: string, field: string) => {
    const d = new Date(raw);
    if (!INSTANT.test(raw) || Number.isNaN(d.getTime()) || d.toISOString() !== raw) throw appError('BAD_INPUT', field);
    return d;
  };
  const from = read(rawFrom, 'from');
  const to = read(rawTo, 'to');
  if (from.getTime() > now) throw appError('BAD_INPUT', 'from');
  if (to <= from || to.getTime() - from.getTime() > LONGEST || to.getTime() > now + 2 * DAY) throw appError('BAD_INPUT', 'to');
  return { from, to };
}

@ObjectType()
export class AccountStatementRow {
  @Field(() => ID) id!: string;
  @Field() kind!: string;
  @Field() units!: string;
  @Field(() => String, { nullable: true }) label!: string | null;
  @Field() at!: string;
}

@ObjectType()
export class AccountStatement {
  @Field() name!: string;
  @Field() confidential!: boolean;
  @Field(() => Int) decimals!: number;
  @Field(() => String, { nullable: true }) openingUnits!: string | null;
  @Field(() => String, { nullable: true }) closingUnits!: string | null;
  @Field() needsDevice!: boolean;
  @Field(() => [AccountStatementRow]) rows!: AccountStatementRow[];
}

interface PublicStatement {
  opening: string;
  closing: string;
  internal: string;
  complete: boolean;
  rows: AccountStatementRow[];
}

const instant = (raw: string) => new Date(raw).toISOString();

@Resolver()
export class StatementsResolver {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly savings: SavingsProviders,
  ) {}

  @Query(() => [AccountStatement])
  @RateLimit('account_statement')
  async accountStatement(@Context('req') req: ObibaRequest, @Args('from') rawFrom: string, @Args('to') rawTo: string): Promise<AccountStatement[]> {
    const { from, to } = statementRange(rawFrom, rawTo);
    return this.read(identityOf(req), from, to);
  }

  async read(identity: Pick<ReturnType<typeof identityOf>, 'uid' | 'email' | 'emailVerified' | 'authTime'>, from: Date, to: Date): Promise<AccountStatement[]> {
    const { uid } = identity;
    const accounts = await withUserTx(this.pool, uid, async (c) =>
      (await c.query<{ label: string; account_type: string; asset_decimals: number; s: PublicStatement | null }>(
        `select label, account_type, asset_decimals,
                case when account_type = 'PUBLIC' then ledger.public_account_statement(id, $2, $3, $4) end as s
           from identity.personal_accounts where uid = $1 order by account_type desc, slot`, [uid, from, to, STATEMENT_ROWS])).rows,
    );
    const open: AccountStatement[] = accounts.flatMap(({ label, asset_decimals: decimals, s }) => {
      if (!s) return [];
      const moved = s.internal === '0' ? [] : [{ id: 'internal', kind: 'BETWEEN_BALANCES', units: s.internal, label: null, at: new Date(Math.min(to.getTime() - 1, Date.now())).toISOString() }];
      return [{
        name: label, confidential: false, decimals, needsDevice: false,
        openingUnits: s.complete ? s.opening : null, closingUnits: s.complete ? s.closing : null,
        rows: [...s.rows.map((r) => ({ ...r, at: instant(r.at) })), ...moved],
      }];
    });
    const hidden = await this.confidential(
      { uid, scope: 'PERSONAL', businessId: null, businessActions: [], email: identity.email, emailVerified: identity.emailVerified, authTime: identity.authTime },
      accounts.find((a) => a.account_type === 'CONFIDENTIAL')?.label ?? 'Confidential', from, to,
    );
    const all = hidden ? [...open, hidden] : open;
    if (all.reduce((n, a) => n + a.rows.length, 0) > STATEMENT_ROWS) throw appError('BAD_INPUT', 'period');
    return all;
  }

  private async confidential(ctx: SavingsContext, name: string, from: Date, to: Date): Promise<AccountStatement | null> {
    const { statements, needsDevice } = await this.savings.registry.readStatements(ctx, from, to, STATEMENT_ROWS).catch((err: unknown) => {
      if (err instanceof SavingsError) throw appError('SERVICE_PAUSED');
      throw err;
    });
    if (statements.length === 0 && !needsDevice) return null;
    const scaled = (units: string, decimals: number) => BigInt(rescaleUnits(units, decimals, CONFIDENTIAL_DECIMALS));
    const total = (pick: 'openingUnits' | 'closingUnits') => statements.reduce((sum, s) => sum + scaled(s[pick], s.decimals), 0n).toString();
    const complete = statements.every((s) => s.complete);
    const rows = statements
      .flatMap((s) => s.rows.map((r) => ({ id: r.id, kind: `SAVINGS_${r.verb}`, units: scaled(r.units, s.decimals).toString(), label: r.label, at: instant(r.at) })))
      .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
    return {
      name, confidential: true, decimals: CONFIDENTIAL_DECIMALS, needsDevice, rows,
      openingUnits: complete ? total('openingUnits') : null, closingUnits: complete ? total('closingUnits') : null,
    };
  }
}
