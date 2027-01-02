import { randomUUID } from 'node:crypto';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { BusinessTreasuryService } from '../src/business/treasury';
import { canonicalBusiness } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

let dbs: TwoDatabases;
let team: Team;
let treasury: BusinessTreasuryService;
let kova: string;
let bisa: string;
let phones = 0;

const now = () => 1_900_000_000;
const uid = (name: string) => `uid-${name}-f`;
const caller = (name: string): VerifiedCaller => ({ uid: uid(name), email: null, emailVerified: true, authTime: now() });

async function user(name: string) {
  await dbs.liveAdmin.query(
    "INSERT INTO identity.users (uid, display_name, handle, email, phone_e164, privacy_mode) VALUES ($1, $2, $2, $3, $4, 'public')",
    [uid(name), `${name}_f`, `${name}_f@example.com`, `+23324${String(++phones).padStart(7, '0')}`],
  );
}

async function account(name: string, units: bigint, opts: { slot?: number; type?: 'PUBLIC' | 'CONFIDENTIAL'; status?: string; ref?: string } = {}) {
  const type = opts.type ?? 'PUBLIC';
  const ref = type === 'PUBLIC' ? opts.ref ?? `pa:${randomUUID()}` : null;
  const { rows } = await dbs.liveAdmin.query(
    `INSERT INTO identity.personal_accounts (uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
     VALUES ($1, $2, $3, 'Main', $4, 'stellar', 'Stellar', 'USDC', 6, $5) RETURNING id`,
    [uid(name), type, opts.slot ?? 1, opts.status ?? 'ACTIVE', ref],
  );
  if (ref && units > 0n) {
    await dbs.liveAdmin.query(
      `SELECT ledger.post_journal_internal('REAL', $1, 'TEST_DEPOSIT', jsonb_build_array(
         jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', $2, 'USDC'), 'amount', $3::text, 'currency', 'USDC'),
         jsonb_build_object('account_id', ledger.ensure_account('REAL', 'EXTERNAL', 'test:faucet', 'USDC'), 'amount', (-($3::numeric))::text, 'currency', 'USDC')
       ), '{}'::jsonb)`,
      [`seed:${ref}`, ref, units.toString()],
    );
  }
  return { id: rows[0].id as string, ref };
}

async function ledgerUnits(ref: string): Promise<bigint> {
  const { rows } = await dbs.liveAdmin.query(
    "SELECT coalesce(max(b.posted - b.held), 0)::text AS v FROM ledger.accounts a JOIN ledger.balances b ON b.account_id = a.id WHERE a.domain = 'REAL' AND a.ref = $1",
    [ref],
  );
  return BigInt(rows[0].v);
}

async function treasuryUnits(name: string, businessId: string): Promise<bigint> {
  return BigInt((await treasury.summary(caller(name), businessId)).availableUnits);
}

async function funding(clientId: string) {
  return (await dbs.liveAdmin.query('SELECT * FROM ops.treasury_fundings WHERE client_id = $1', [clientId])).rows[0];
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  treasury = new BusinessTreasuryService(team, 50_000_000_000n);
  for (const name of ['owner', 'other', 'admin', 'racer', 'crash', 'ghost']) await user(name);
  kova = await canonicalBusiness(dbs.liveAdmin, uid('owner'), 'Kova Audio', [[uid('admin'), 'admin']]);
  bisa = await canonicalBusiness(dbs.liveAdmin, uid('other'), 'Bisa Foods');
}, 240_000);

afterAll(async () => {
  await dbs?.stop();
});

it('debits the chosen Personal Account and credits the Treasury the exact amount with balanced journals and matching histories', async () => {
  const src = await account('owner', 10_000_000n);
  const before = await treasuryUnits('owner', kova);
  const view = await treasury.fund(caller('owner'), kova, { units: '4000000', clientId: 'fund-ok-0001', note: 'Float', sourceAccountId: src.id });

  expect(view).toMatchObject({ kind: 'personal_to_business', direction: 'in', state: 'completed', units: '4000000' });
  expect(await ledgerUnits(src.ref!)).toBe(6_000_000n);
  expect((await treasuryUnits('owner', kova)) - before).toBe(4_000_000n);
  expect(await ledgerUnits(`treasury_funding:${kova}`)).toBe(0n);
  expect(await ledgerUnits(`business_treasury_personal:${kova}`)).toBe(4_000_000n);
  expect(await ledgerUnits(`business_treasury:${kova}`)).toBe(0n);

  const row = await funding('fund-ok-0001');
  expect(row).toMatchObject({ state: 'COMPLETED', source_account_id: src.id, created_by: uid('owner'), treasury_transfer_id: view.id });
  const sums = await dbs.liveAdmin.query('SELECT journal_id, sum(amount)::text AS s FROM ledger.entries WHERE journal_id = ANY($1) GROUP BY 1', [[row.debit_journal_id, row.settle_journal_id]]);
  expect(sums.rows.map((r) => r.s)).toEqual(['0', '0']);

  const conf = await dbs.confidential.query('SELECT funding_id, units::text FROM business_treasury_transfers WHERE id = $1', [view.id]);
  expect(conf.rows[0]).toEqual({ funding_id: row.funding_id, units: '4000000' });

  const client = await dbs.liveAdmin.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('obiba.uid', $1, true)", [uid('owner')]);
    const { rows } = await client.query('SELECT kind, amount, counterparty, transfer_id FROM ledger.personal_account_activity($1, 10)', [src.id]);
    await client.query('ROLLBACK');
    expect(rows.find((r) => r.kind === 'TREASURY_FUNDING')).toEqual({ kind: 'TREASURY_FUNDING', amount: '-4000000', counterparty: 'Kova Audio Treasury', transfer_id: row.funding_id });
  } finally {
    client.release();
  }
});

it('rejects insufficient funds without moving anything', async () => {
  const src = await account('owner', 1_000_000n, { slot: 2 });
  const before = await treasuryUnits('owner', kova);
  await expect(treasury.fund(caller('owner'), kova, { units: '1000001', clientId: 'fund-short-001', sourceAccountId: src.id })).rejects.toThrow('Not enough available balance');
  expect(await ledgerUnits(src.ref!)).toBe(1_000_000n);
  expect(await treasuryUnits('owner', kova)).toBe(before);
  expect(await funding('fund-short-001')).toBeUndefined();
});

it('refuses a missing, foreign, confidential, inactive or chain-mirrored source and a caller who is not the owner', async () => {
  const before = await treasuryUnits('owner', kova);
  const foreign = await account('other', 50_000_000n);
  const confidential = await account('racer', 0n, { type: 'CONFIDENTIAL' });
  const frozen = await account('crash', 50_000_000n, { status: 'SUSPENDED' });
  const mirror = await account('ghost', 50_000_000n, { ref: 'wallet:u-ghost00000.obibajk.near' });
  const ownerSource = (await dbs.liveAdmin.query("SELECT id FROM identity.personal_accounts WHERE uid = $1 AND slot = 1 AND account_type = 'PUBLIC'", [uid('owner')])).rows[0].id;

  await expect(treasury.fund(caller('owner'), kova, { units: '1000000', clientId: 'fund-nosrc-001' })).rejects.toThrow('Choose the account');
  await expect(treasury.fund(caller('owner'), kova, { units: '1000000', clientId: 'fund-foreign-01', sourceAccountId: foreign.id })).rejects.toThrow('cannot add funds');
  await expect(treasury.fund(caller('owner'), kova, { units: '1000000', clientId: 'fund-random-01', sourceAccountId: randomUUID() })).rejects.toThrow('cannot add funds');
  await expect(treasury.fund(caller('racer'), kova, { units: '1000000', clientId: 'fund-conf-0001', sourceAccountId: confidential.id })).rejects.toThrow('permission');
  await expect(treasury.fund(caller('admin'), kova, { units: '1000000', clientId: 'fund-admin-001', sourceAccountId: ownerSource })).rejects.toThrow('permission');
  await expect(treasury.fund(caller('other'), kova, { units: '1000000', clientId: 'fund-cross-001', sourceAccountId: foreign.id })).rejects.toThrow('permission');
  await expect(treasury.fund(caller('owner'), bisa, { units: '1000000', clientId: 'fund-cross-002', sourceAccountId: ownerSource })).rejects.toThrow('permission');

  const direct = async (who: string, source: string, clientId: string) =>
    (await dbs.bridge.query('SELECT status FROM bridge.begin_treasury_funding($1, $2, $3, $4, $5, $6, NULL)', [randomUUID(), uid(who), kova, source, clientId, '1000000'])).rows[0].status;
  expect(await direct('owner', confidential.id, 'fund-direct-01')).toBe('SOURCE_NOT_FOUND');
  expect(await direct('owner', foreign.id, 'fund-direct-02')).toBe('SOURCE_NOT_FOUND');
  expect(await direct('admin', ownerSource, 'fund-direct-03')).toBe('FORBIDDEN');
  expect(await direct('crash', frozen.id, 'fund-direct-04')).toBe('FORBIDDEN');
  await dbs.liveAdmin.query('UPDATE ops.businesses SET owner_uid = $1 WHERE business_id = $2', [uid('crash'), kova]);
  expect(await direct('crash', frozen.id, 'fund-direct-05')).toBe('SOURCE_INACTIVE');
  await dbs.liveAdmin.query('UPDATE ops.businesses SET owner_uid = $1 WHERE business_id = $2', [uid('ghost'), kova]);
  expect(await direct('ghost', mirror.id, 'fund-direct-06')).toBe('SOURCE_UNSUPPORTED');
  await dbs.liveAdmin.query('UPDATE ops.businesses SET owner_uid = $1 WHERE business_id = $2', [uid('owner'), kova]);

  for (const a of [foreign, frozen, mirror]) expect(await ledgerUnits(a.ref!)).toBe(50_000_000n);
  expect(await treasuryUnits('owner', kova)).toBe(before);
  expect((await dbs.liveAdmin.query('SELECT count(*)::int AS n FROM ops.treasury_fundings WHERE client_id LIKE $1', ['fund-direct-%'])).rows[0].n).toBe(0);
});

it('never overspends under concurrent requests and credits a duplicated request once', async () => {
  const racerBiz = await canonicalBusiness(dbs.liveAdmin, uid('racer'), 'Racer Labs');
  const src = await account('racer', 10_000_000n, { slot: 2 });
  const outcomes = await Promise.allSettled(
    Array.from({ length: 6 }, (_, i) => treasury.fund(caller('racer'), racerBiz, { units: '4000000', clientId: `fund-race-${i}000`, sourceAccountId: src.id })),
  );
  expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(2);
  expect(await ledgerUnits(src.ref!)).toBe(2_000_000n);
  expect(await treasuryUnits('racer', racerBiz)).toBe(8_000_000n);

  const dup = await Promise.allSettled(
    Array.from({ length: 4 }, () => treasury.fund(caller('racer'), racerBiz, { units: '1000000', clientId: 'fund-dup-00001', sourceAccountId: src.id })),
  );
  const ids = new Set(dup.filter((o): o is PromiseFulfilledResult<Awaited<ReturnType<BusinessTreasuryService['fund']>>> => o.status === 'fulfilled').map((o) => o.value.id));
  expect(ids.size).toBe(1);
  const replay = await treasury.fund(caller('racer'), racerBiz, { units: '1000000', clientId: 'fund-dup-00001', sourceAccountId: src.id });
  expect(ids.has(replay.id)).toBe(true);
  expect(await ledgerUnits(src.ref!)).toBe(1_000_000n);
  expect(await treasuryUnits('racer', racerBiz)).toBe(9_000_000n);
  await expect(treasury.fund(caller('racer'), racerBiz, { units: '500000', clientId: 'fund-dup-00001', sourceAccountId: src.id })).rejects.toThrow('already used');
  expect((await dbs.confidential.query("SELECT count(*)::int AS n FROM business_treasury_transfers WHERE client_id = 'fund-dup-00001'")).rows[0].n).toBe(1);
});

it('recovers an interrupted funding exactly once and returns money when the Treasury cannot be credited', async () => {
  const crashBiz = await canonicalBusiness(dbs.liveAdmin, uid('crash'), 'Crash Studio');
  await treasury.summary(caller('crash'), crashBiz);
  const src = await account('crash', 5_000_000n, { slot: 2 });
  const fundingId = randomUUID();
  const begun = await dbs.bridge.query('SELECT status FROM bridge.begin_treasury_funding($1, $2, $3, $4, $5, $6, NULL)', [fundingId, uid('crash'), crashBiz, src.id, 'fund-crash-001', '3000000']);
  expect(begun.rows[0].status).toBe('OK');
  expect(await ledgerUnits(src.ref!)).toBe(2_000_000n);
  expect(await ledgerUnits(`treasury_funding:${crashBiz}`)).toBe(3_000_000n);
  expect(await treasuryUnits('crash', crashBiz)).toBe(0n);
  expect(await treasury.settlePendingFundings(20, 3600)).toBe(0);

  const resumed = await treasury.fund(caller('crash'), crashBiz, { units: '3000000', clientId: 'fund-crash-001', sourceAccountId: src.id });
  expect(resumed.state).toBe('completed');
  expect(await treasury.settlePendingFundings(20, 0)).toBe(0);
  expect(await ledgerUnits(src.ref!)).toBe(2_000_000n);
  expect(await treasuryUnits('crash', crashBiz)).toBe(3_000_000n);
  expect(await ledgerUnits(`treasury_funding:${crashBiz}`)).toBe(0n);

  const second = randomUUID();
  await dbs.bridge.query('SELECT status FROM bridge.begin_treasury_funding($1, $2, $3, $4, $5, $6, NULL)', [second, uid('crash'), crashBiz, src.id, 'fund-crash-002', '1000000']);
  expect(await treasury.settlePendingFundings(20, 0)).toBe(1);
  expect(await treasury.settlePendingFundings(20, 0)).toBe(0);
  expect(await treasuryUnits('crash', crashBiz)).toBe(4_000_000n);
  expect((await funding('fund-crash-002')).state).toBe('COMPLETED');

  const ghostBiz = await canonicalBusiness(dbs.liveAdmin, uid('ghost'), 'Ghost Shop');
  const ghostSrc = await account('ghost', 2_000_000n, { slot: 2 });
  await dbs.bridge.query('SELECT status FROM bridge.begin_treasury_funding($1, $2, $3, $4, $5, $6, NULL)', [randomUUID(), uid('ghost'), ghostBiz, ghostSrc.id, 'fund-ghost-001', '1500000']);
  expect(await ledgerUnits(ghostSrc.ref!)).toBe(500_000n);
  expect(await treasury.settlePendingFundings(20, 0)).toBe(0);
  const failed = await funding('fund-ghost-001');
  expect([failed.state, failed.failure]).toEqual(['FAILED', 'business_missing']);
  expect(await ledgerUnits(ghostSrc.ref!)).toBe(2_000_000n);
  expect(await ledgerUnits(`treasury_funding:${ghostBiz}`)).toBe(0n);
  const sum = await dbs.liveAdmin.query('SELECT sum(amount)::text AS s FROM ledger.entries WHERE journal_id = $1', [failed.return_journal_id]);
  expect(sum.rows[0].s).toBe('0');
});

it('reports processing instead of success when the settlement side cannot be confirmed', async () => {
  class SettleDown extends PgLiveDirectory {
    override async completeTreasuryFunding(): Promise<string> { throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }); }
  }
  const flaky = new BusinessTreasuryService(new Team(dbs.confidential, new SettleDown(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' }), 50_000_000_000n);
  const src = (await dbs.liveAdmin.query("SELECT id, ledger_ref FROM identity.personal_accounts WHERE uid = $1 AND slot = 1 AND account_type = 'PUBLIC'", [uid('owner')])).rows[0];
  const before = await ledgerUnits(src.ledger_ref);
  await expect(flaky.fund(caller('owner'), kova, { units: '1000000', clientId: 'fund-flaky-001', sourceAccountId: src.id })).rejects.toThrow('connection refused');
  expect((await funding('fund-flaky-001')).state).toBe('PENDING');
  expect(await ledgerUnits(src.ledger_ref)).toBe(before - 1_000_000n);
  expect(await treasury.settlePendingFundings(20, 0)).toBe(1);
  expect((await funding('fund-flaky-001')).state).toBe('COMPLETED');
  expect(await ledgerUnits(`treasury_funding:${kova}`)).toBe(0n);
  const again = await treasury.fund(caller('owner'), kova, { units: '1000000', clientId: 'fund-flaky-001', sourceAccountId: src.id });
  expect(again.state).toBe('completed');
  expect(await ledgerUnits(src.ledger_ref)).toBe(before - 1_000_000n);
});
