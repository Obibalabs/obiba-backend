import { randomUUID } from 'node:crypto';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { backfillTreasuryPayouts, BusinessTreasuryService } from '../src/business/treasury';
import { canonicalBusiness } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

let dbs: TwoDatabases;
let team: Team;
let treasury: BusinessTreasuryService;
let phones = 0;

const now = () => 1_900_000_000;
const uid = (name: string) => `uid-${name}-p`;
const caller = (name: string): VerifiedCaller => ({ uid: uid(name), email: null, emailVerified: true, authTime: now() });

async function user(name: string) {
  await dbs.liveAdmin.query(
    "INSERT INTO identity.users (uid, display_name, handle, email, phone_e164, privacy_mode) VALUES ($1, $2, $2, $3, $4, 'public')",
    [uid(name), `${name}_p`, `${name}_p@example.com`, `+23325${String(++phones).padStart(7, '0')}`],
  );
}

async function account(name: string, units: bigint, slot = 1) {
  const ref = `pa:${randomUUID()}`;
  const { rows } = await dbs.liveAdmin.query(
    `INSERT INTO identity.personal_accounts (uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
     VALUES ($1, 'PUBLIC', $2, 'Main', 'ACTIVE', 'stellar', 'Stellar', 'USDC', 6, $3) RETURNING id`,
    [uid(name), slot, ref],
  );
  if (units > 0n) await seed(ref, 'WALLET', units);
  return { id: rows[0].id as string, ref };
}

async function seed(ref: string, kind: 'WALLET' | 'TREASURY', units: bigint) {
  await dbs.liveAdmin.query(
    `SELECT ledger.post_journal_internal('REAL', $1, 'TEST_DEPOSIT', jsonb_build_array(
       jsonb_build_object('account_id', ledger.ensure_account('REAL', $4, $2, 'USDC'), 'amount', $3::text, 'currency', 'USDC'),
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'EXTERNAL', 'test:faucet', 'USDC'), 'amount', (-($3::numeric))::text, 'currency', 'USDC')
     ), '{}'::jsonb)`,
    [`seed:${randomUUID()}`, ref, units.toString(), kind],
  );
}

async function ledgerUnits(ref: string): Promise<bigint> {
  const { rows } = await dbs.liveAdmin.query(
    "SELECT coalesce(max(b.posted - b.held), 0)::text AS v FROM ledger.accounts a JOIN ledger.balances b ON b.account_id = a.id WHERE a.domain = 'REAL' AND a.ref = $1",
    [ref],
  );
  return BigInt(rows[0].v);
}

async function payout(transferId: string) {
  return (await dbs.liveAdmin.query('SELECT * FROM ops.treasury_payouts WHERE transfer_id = $1', [transferId])).rows[0];
}

async function activity(name: string, accountId: string) {
  const client = await dbs.liveAdmin.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('obiba.uid', $1, true)", [uid(name)]);
    const { rows } = await client.query('SELECT kind, amount, counterparty, transfer_id FROM ledger.personal_account_activity($1, 10)', [accountId]);
    await client.query('ROLLBACK');
    return rows;
  } finally {
    client.release();
  }
}

async function funded(owner: string, name: string, units: bigint, members: Array<[string, 'admin']> = []) {
  const biz = await canonicalBusiness(dbs.liveAdmin, uid(owner), name, members);
  const prior = (await dbs.liveAdmin.query("SELECT id, ledger_ref FROM identity.personal_accounts WHERE uid = $1 AND account_type = 'PUBLIC' AND slot = 2", [uid(owner)])).rows[0];
  const src = prior ? { id: prior.id as string, ref: prior.ledger_ref as string } : await account(owner, 0n, 2);
  await seed(src.ref, 'WALLET', units);
  await treasury.fund(caller(owner), biz, { units: units.toString(), clientId: `fund-${randomUUID().slice(0, 8)}`, sourceAccountId: src.id });
  return biz;
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  treasury = new BusinessTreasuryService(team, 50_000_000_000n);
  for (const name of ['owner', 'admin', 'ama', 'kofi', 'esi', 'yaw', 'gone']) await user(name);
}, 240_000);

afterAll(async () => {
  await dbs?.stop();
});

it('credits the owner Personal Account when the owner withdraws and shows the Treasury in their activity', async () => {
  const biz = await funded('owner', 'Kova Audio', 10_000_000n);
  const dest = await account('owner', 0n);
  const view = await treasury.createTransfer(caller('owner'), biz, { kind: 'business_to_personal', units: '4000000', clientId: 'payout-own-0001' });

  expect(view).toMatchObject({ kind: 'business_to_personal', state: 'completed', units: '4000000' });
  expect(await ledgerUnits(dest.ref)).toBe(4_000_000n);
  expect(await ledgerUnits(`business_treasury_personal:${biz}`)).toBe(6_000_000n);
  const summary = await treasury.summary(caller('owner'), biz);
  expect([summary.availableUnits, summary.reservedUnits]).toEqual(['6000000', '0']);

  const row = await payout(view.id);
  expect(row).toMatchObject({ business_id: biz, recipient_uid: uid('owner'), credit_ref: dest.ref });
  const sum = await dbs.liveAdmin.query('SELECT sum(amount)::text AS s FROM ledger.entries WHERE journal_id = $1', [row.journal_id]);
  expect(sum.rows[0].s).toBe('0');
  expect((await activity('owner', dest.id)).find((r) => r.kind === 'TREASURY_PAYOUT')).toEqual({
    kind: 'TREASURY_PAYOUT', amount: '4000000', counterparty: 'Kova Audio Treasury', transfer_id: view.id,
  });

  const replay = await treasury.createTransfer(caller('owner'), biz, { kind: 'business_to_personal', units: '4000000', clientId: 'payout-own-0001' });
  expect(replay.id).toBe(view.id);
  expect(await ledgerUnits(dest.ref)).toBe(4_000_000n);
});

it('credits another Obiba user only after a second person approves', async () => {
  const biz = await funded('ama', 'Ama Foods', 5_000_000n, [[uid('admin'), 'admin']]);
  const dest = await account('kofi', 0n);
  const view = await treasury.createTransfer(caller('ama'), biz, { kind: 'business_to_recipient', units: '2000000', clientId: 'payout-tag-0001', recipientTag: '@kofi_p' });

  expect(view.state).toBe('pending_approval');
  expect(await ledgerUnits(dest.ref)).toBe(0n);
  expect(await payout(view.id)).toBeUndefined();

  const approved = await treasury.decideTransfer(caller('admin'), biz, view.id, 'APPROVED', view.instructionHash);
  expect(approved.state).toBe('completed');
  expect(await ledgerUnits(dest.ref)).toBe(2_000_000n);
  expect(await ledgerUnits(`business_treasury_personal:${biz}`)).toBe(3_000_000n);
  expect((await activity('kofi', dest.id)).find((r) => r.kind === 'TREASURY_PAYOUT')?.counterparty).toBe('Ama Foods Treasury');

  const rejected = await treasury.createTransfer(caller('ama'), biz, { kind: 'business_to_recipient', units: '1000000', clientId: 'payout-tag-0002', recipientTag: 'kofi_p' });
  await treasury.decideTransfer(caller('admin'), biz, rejected.id, 'REJECTED', rejected.instructionHash);
  expect(await ledgerUnits(dest.ref)).toBe(2_000_000n);
  expect((await treasury.summary(caller('ama'), biz)).availableUnits).toBe('3000000');
});

it('draws on Payment Link sales after funded money and never on a balance with no backing', async () => {
  const biz = await funded('esi', 'Esi Prints', 1_000_000n);
  await seed(`business_treasury:${biz}`, 'TREASURY', 2_000_000n);
  await dbs.confidential.query(
    'UPDATE business_treasury_accounts SET available_units = available_units + 2000000 WHERE business_id = (SELECT id FROM businesses WHERE canonical_id = $1)',
    [biz],
  );
  const dest = await account('yaw', 0n);
  const ok = await treasury.createTransfer(caller('esi'), biz, { kind: 'business_to_recipient', units: '2500000', clientId: 'payout-mix-0001', recipientTag: 'yaw_p' });
  expect(ok.state).toBe('completed');
  expect(await ledgerUnits(dest.ref)).toBe(2_500_000n);
  expect(await ledgerUnits(`business_treasury_personal:${biz}`)).toBe(0n);
  expect(await ledgerUnits(`business_treasury:${biz}`)).toBe(500_000n);

  await dbs.confidential.query(
    'UPDATE business_treasury_accounts SET available_units = available_units + 9000000 WHERE business_id = (SELECT id FROM businesses WHERE canonical_id = $1)',
    [biz],
  );
  await expect(
    treasury.createTransfer(caller('esi'), biz, { kind: 'business_to_recipient', units: '1000000', clientId: 'payout-mix-0002', recipientTag: 'yaw_p' }),
  ).rejects.toThrow('does not hold enough');
  const failed = (await dbs.confidential.query("SELECT state, failure_reason FROM business_treasury_transfers WHERE client_id = 'payout-mix-0002'")).rows[0];
  expect(failed.state).toBe('failed');
  expect(await ledgerUnits(dest.ref)).toBe(2_500_000n);
  const summary = await treasury.summary(caller('esi'), biz);
  expect([summary.availableUnits, summary.reservedUnits]).toEqual(['9500000', '0']);
});

it('returns the money to the Treasury when the recipient can no longer receive', async () => {
  const biz = await funded('owner', 'Gone Goods', 3_000_000n, [[uid('admin'), 'admin']]);
  const view = await treasury.createTransfer(caller('owner'), biz, { kind: 'business_to_recipient', units: '1000000', clientId: 'payout-gone-001', recipientTag: 'gone_p' });
  expect(view.state).toBe('pending_approval');
  await dbs.liveAdmin.query("UPDATE identity.users SET status = 'disabled' WHERE uid = $1", [uid('gone')]);
  await expect(treasury.decideTransfer(caller('admin'), biz, view.id, 'APPROVED', view.instructionHash)).rejects.toThrow('cannot receive');
  const summary = await treasury.summary(caller('owner'), biz);
  expect([summary.availableUnits, summary.reservedUnits]).toEqual(['3000000', '0']);
  expect(summary.transfers.find((t) => t.id === view.id)?.state).toBe('failed');
  expect(await ledgerUnits(`business_treasury_personal:${biz}`)).toBe(3_000_000n);
  expect(await payout(view.id)).toBeUndefined();
});

it('stays processing while the ledger is unreachable and credits exactly once when it comes back', async () => {
  class PayoutDown extends PgLiveDirectory {
    override async treasuryPayout(): Promise<string> { throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }); }
  }
  const flaky = new BusinessTreasuryService(new Team(dbs.confidential, new PayoutDown(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' }), 50_000_000_000n);
  const biz = await funded('kofi', 'Kofi Tools', 4_000_000n);
  const dest = await account('esi', 0n);
  const view = await flaky.createTransfer(caller('kofi'), biz, { kind: 'business_to_recipient', units: '3000000', clientId: 'payout-down-001', recipientTag: 'esi_p' });

  expect(view.state).toBe('processing');
  expect(await ledgerUnits(dest.ref)).toBe(0n);
  expect((await treasury.summary(caller('kofi'), biz)).reservedUnits).toBe('3000000');
  expect(await flaky.settleProcessingTransfers(20, 0)).toBe(0);
  expect(await treasury.settleProcessingTransfers(20, 3600)).toBe(0);

  const settled = await Promise.all([treasury.settleProcessingTransfers(20, 0), treasury.settleProcessingTransfers(20, 0)]);
  expect(settled.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1);
  expect(await ledgerUnits(dest.ref)).toBe(3_000_000n);
  expect(await treasury.settleProcessingTransfers(20, 0)).toBe(0);
  const summary = await treasury.summary(caller('kofi'), biz);
  expect([summary.availableUnits, summary.reservedUnits]).toEqual(['1000000', '0']);
  expect(summary.transfers.find((t) => t.id === view.id)?.state).toBe('completed');
});

it('credits transfers that were marked completed before payouts existed, once, and reports the ones it cannot back', async () => {
  const biz = await funded('yaw', 'Yaw Media', 2_000_000n);
  const dest = await account('ama', 0n);
  const local = (await dbs.confidential.query('SELECT id FROM businesses WHERE canonical_id = $1', [biz])).rows[0].id;
  const legacy = async (clientId: string, units: string) => {
    const id = randomUUID();
    await dbs.confidential.query(
      `INSERT INTO business_treasury_transfers (id, business_id, client_id, kind, direction, asset, units, state, instruction_hash,
         source_label, destination_label, recipient_uid, created_by, created_at, completed_at)
       VALUES ($1, $2, $3, 'business_to_recipient', 'out', 'USDC', $4, 'completed', $5, 'Yaw Media Treasury', 'Ama', $6, $7, to_timestamp($8), to_timestamp($8))`,
      [id, local, clientId, units, 'a'.repeat(64), uid('ama'), uid('yaw'), now()],
    );
    return id;
  };
  const backed = await legacy('legacy-backed-01', '1500000');
  const unbacked = await legacy('legacy-unback-01', '9000000');
  const directory = new PgLiveDirectory(dbs.bridge);

  const dry = await backfillTreasuryPayouts(dbs.confidential, directory, false);
  expect(dry.credited).toBe(0);
  expect(await ledgerUnits(dest.ref)).toBe(0n);

  const first = await backfillTreasuryPayouts(dbs.confidential, directory, true);
  expect(first.unresolved).toEqual([unbacked]);
  expect(first.outcomes.INSUFFICIENT_BACKING).toBe(1);
  expect(await ledgerUnits(dest.ref)).toBe(1_500_000n);
  expect((await payout(backed)).recipient_uid).toBe(uid('ama'));

  const second = await backfillTreasuryPayouts(dbs.confidential, directory, true);
  expect(second.unresolved).toEqual([unbacked]);
  expect(await ledgerUnits(dest.ref)).toBe(1_500_000n);
  expect(await ledgerUnits(`business_treasury_personal:${biz}`)).toBe(500_000n);
});
