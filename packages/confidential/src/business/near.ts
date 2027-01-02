import { randomUUID } from 'node:crypto';
import { NEAR_PAYROLL_PROVIDER } from '@obiba/domain';
import { GoogleAuth } from 'google-auth-library';
import { Pool } from 'pg';
import type { AlertSink } from '../alerts';
import { PayrollDesk } from './desk';
import { EmailHandoff, HANDOFF_DEFAULTS } from './handoff';
import { PgLiveDirectory, type NearOrderDraft, type NearTreasuryState, type PayrollPayoutOpen } from './identity';
import { NO_PROVER, Payroll, type NearPayrollRail, type PayrollConfidentialRouteRequest, type RelaySubmitter } from './payroll';
import { PayrollSchedules, ScheduledPayrolls } from './schedules';
import { Team, TEAM_DEFAULTS } from './team';
import { TREASURY_ASSET } from './treasury';

interface TreasuryBooks {
  availableUnits: string;
  fees: Array<{ runId: string; units: string }>;
}

export class NearLiveDirectory extends PgLiveDirectory {
  async nearPayoutAccounts(uids: string[]): Promise<Map<string, string>> {
    const { rows } = await this.live.query<{ uid: string; account: string }>('select uid, account from bridge.near_payout_recipients($1::text[])', [uids]);
    return new Map(rows.map((r) => [r.uid, r.account]));
  }

  async nearTreasury(businessId: string): Promise<NearTreasuryState | null> {
    const { rows } = await this.live.query('select * from bridge.near_treasury($1)', [businessId]);
    const r = rows[0];
    return r ? { chainId: r.chain_id, state: r.state, policyVersion: r.policy_version, availableUnits: r.available_units, founderUid: r.founder_uid } : null;
  }

  async treasuryBooks(businessId: string): Promise<TreasuryBooks> {
    const { rows } = await this.live.query<{ available_units: string; fees: TreasuryBooks['fees'] }>('select available_units, fees from bridge.treasury_books($1)', [businessId]);
    if (!rows[0]) throw new Error('treasury not found');
    return { availableUnits: rows[0].available_units, fees: rows[0].fees };
  }

  async draftNearOrder(d: NearOrderDraft): Promise<string> {
    const { rows } = await this.live.query<{ s: string }>('select bridge.draft_treasury_order($1, $2, $3, $4, $5, $6, $7) as s', [
      d.runId, d.businessId, d.instructionHash, JSON.stringify(d.body), d.digest, d.salt, JSON.stringify(d.lines),
    ]);
    return rows[0]?.s ?? 'FAILED';
  }

  async nearOrderApproved(runId: string, instructionHash: string): Promise<boolean> {
    return (await this.live.query<{ ok: boolean }>('select bridge.near_order_approved($1, $2) as ok', [runId, instructionHash])).rows[0]?.ok === true;
  }

  override async openPayrollPayout(i: PayrollPayoutOpen): Promise<string> {
    if (i.providerId !== NEAR_PAYROLL_PROVIDER || i.rail !== 'CONFIDENTIAL') return 'UNAVAILABLE';
    const { rows } = await this.live.query<{ s: string }>('select bridge.open_near_payout($1, $2, $3, $4, $5, $6) as s', [i.payoutId, i.businessId, i.runId, i.employeeId, i.recipientUid, i.units]);
    return rows[0]?.s ?? 'FAILED';
  }

  override async beginTreasuryFunding(): Promise<{ status: string; fundingId: string | null; state: string | null }> {
    return { status: 'UNAVAILABLE', fundingId: null, state: null };
  }

  override async treasuryPayout(): Promise<string> {
    return 'UNAVAILABLE';
  }

  override async openTreasuryExternalPayout(): Promise<string> {
    return 'UNAVAILABLE';
  }
}

export class NearTreasuryBalance {
  constructor(
    private readonly team: Team,
    private readonly directory: NearLiveDirectory,
  ) {}

  async run(): Promise<number> {
    const { rows } = await this.team.db.query<{ id: string; canonical_id: string; name: string }>('SELECT id, canonical_id, name FROM businesses WHERE canonical_id IS NOT NULL');
    let changed = 0;
    for (const b of rows) {
      const live = await this.directory.nearTreasury(b.canonical_id);
      if (live?.state !== 'ACTIVE') continue;
      changed += await this.team.tx(async (c) => {
        const now = this.team.now();
        await c.query("INSERT INTO business_treasury_accounts (business_id, asset, available_units, reserved_units, updated_at) VALUES ($1, 'USDC', 0, 0, to_timestamp($2)) ON CONFLICT DO NOTHING", [b.id, now]);
        const held = (await c.query<{ available: string; reserved: string }>('SELECT available_units::text AS available, reserved_units::text AS reserved FROM business_treasury_accounts WHERE business_id = $1 FOR UPDATE', [b.id])).rows[0]!;
        const busy = await c.query("SELECT 1 FROM payroll_runs WHERE business_id = $1 AND state IN ('approved', 'executing') LIMIT 1", [b.id]);
        if (busy.rowCount || held.reserved !== '0') return 0;
        const books = await this.directory.treasuryBooks(b.canonical_id);
        const actual = BigInt(books.availableUnits);
        let fees = 0n;
        for (const fee of books.fees) {
          const noted = await c.query('UPDATE payroll_runs SET return_fee_units = $3, return_fee_at = to_timestamp($4) WHERE id = $1 AND business_id = $2 AND return_fee_units IS NULL', [fee.runId, b.id, fee.units, now]);
          if (noted.rowCount) fees += BigInt(fee.units);
        }
        const added = actual - BigInt(held.available) + fees;
        if (added === 0n && fees === 0n) return 0;
        await c.query('UPDATE business_treasury_accounts SET available_units = $2, updated_at = to_timestamp($3) WHERE business_id = $1', [b.id, actual.toString(), now]);
        if (added > 0n) {
          const id = randomUUID();
          await c.query(
            `INSERT INTO business_treasury_transfers (id, business_id, client_id, kind, direction, asset, units, state, instruction_hash, source_label, destination_label, created_by, created_at, completed_at)
             VALUES ($1, $2, $3, 'deposit_to_business', 'in', $4, $5, 'completed', $6, 'Deposit', $7, $8, to_timestamp($9), to_timestamp($9))`,
            [id, b.id, `near:${id}`, TREASURY_ASSET, added.toString(), '0'.repeat(64), `${b.name} Treasury`, live.founderUid, now],
          );
        }
        return 1;
      });
    }
    return changed;
  }
}

const NO_RELAY: RelaySubmitter = {
  async submit() {
    throw new Error('this service does not relay');
  },
  async job() {
    return undefined;
  },
};

export interface BusinessServiceOptions {
  databaseUrl: string;
  bridgeDatabaseUrl: string;
  appOrigin: string;
  near: NearPayrollRail;
  alerts?: AlertSink;
  now?: () => number;
}

export interface BusinessService {
  desk: PayrollDesk;
  payroll: Payroll;
  directory: NearLiveDirectory;
  steps: Array<{ everyMs: number; run: () => Promise<unknown> }>;
  close(): Promise<void>;
}

export function openBusinessService(o: BusinessServiceOptions): BusinessService {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const alerts = o.alerts ?? { fire: async () => undefined };
  const db = new Pool({ connectionString: o.databaseUrl, connectionTimeoutMillis: 5_000, statement_timeout: 15_000, max: 10 });
  const bridge = new Pool({ connectionString: o.bridgeDatabaseUrl, connectionTimeoutMillis: 5_000, statement_timeout: 10_000, max: 5 });
  db.on('error', () => undefined);
  bridge.on('error', () => undefined);
  const directory = new NearLiveDirectory(bridge);
  const team = new Team(db, directory, { ...TEAM_DEFAULTS, now, appOrigin: o.appOrigin, anyAccount: true });
  const confidentialRoutes = async (request: PayrollConfidentialRouteRequest) => {
    const accounts = await directory.nearPayoutAccounts(request.recipients.map((r) => r.uid).filter((u): u is string => Boolean(u)));
    return request.recipients.map((r) => {
      const ready = Boolean(r.uid && accounts.has(r.uid));
      return { reference: r.reference, providerId: ready ? NEAR_PAYROLL_PROVIDER : null, ready, reason: ready ? null : 'recipient_setup' };
    });
  };
  const payroll = new Payroll(team, NO_RELAY, NO_PROVER, alerts, { now, token: o.near.token, batchSize: 8, maxUnits: 10n ** 12n, funding: 'treasury', confidentialRoutes, near: o.near });
  const desk = new PayrollDesk(team, payroll, new PayrollSchedules(team, now, { token: o.near.token, policy: payroll }), NO_RELAY);
  const balance = new NearTreasuryBalance(team, directory);
  const handoff = new EmailHandoff(db, directory, alerts, { ...HANDOFF_DEFAULTS, now });
  const scheduled = new ScheduledPayrolls(db, payroll, now, alerts);
  return {
    desk,
    payroll,
    directory,
    steps: [
      { everyMs: 5_000, run: () => balance.run() },
      { everyMs: 5_000, run: async () => { await payroll.executeDue(); await payroll.reconcile(); } },
      { everyMs: 5_000, run: () => handoff.drain() },
      { everyMs: 30_000, run: () => scheduled.run() },
    ],
    async close() {
      await Promise.all([db.end(), bridge.end()]);
    },
  };
}

export function cloudIdentity(url: string): (() => Promise<string>) | null {
  const { origin, hostname } = new URL(url);
  if (!hostname.endsWith('.run.app')) return null;
  const auth = new GoogleAuth();
  return async () => (await auth.getIdTokenClient(origin)).idTokenProvider.fetchIdToken(origin);
}

export function signerAccounts(url: string, token: string, identity = cloudIdentity(url)): NearPayrollRail['accounts'] {
  if (!/^https:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url)) throw new Error('payroll signer URL must be https or local');
  return async (business, orderId, count) => {
    const q = new URLSearchParams({ business, order_id: orderId, count: String(count) });
    const res = await fetch(`${url.replace(/\/$/, '')}/v1/accounts?${q}`, { headers: { authorization: `Bearer ${token}`, ...(identity ? { 'x-serverless-authorization': `Bearer ${await identity()}` } : {}) }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
    const body = (await res.json().catch(() => null)) as { accounts?: string[] } | null;
    if (!res.ok || !Array.isArray(body?.accounts) || body.accounts.length !== count || body.accounts.some((a) => !/^[0-9a-f]{64}$/.test(a))) throw new Error('payroll signer unavailable');
    return body.accounts;
  };
}
