import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { BusinessTreasuryService } from '../src/business/treasury';
import { canonicalBusiness } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

let dbs: TwoDatabases;
let team: Team;
let treasury: BusinessTreasuryService;
let multiBusiness: string;
let soloBusiness: string;
const sources: Record<string, string> = {};

async function fundedSource(uid: string, units: string): Promise<string> {
  const ref = `pa:${uid}`;
  const { rows } = await dbs.liveAdmin.query(
    "INSERT INTO identity.personal_accounts (uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref) VALUES ($1, 'PUBLIC', 1, 'Main', 'ACTIVE', 'stellar', 'Stellar', 'USDC', 6, $2) RETURNING id",
    [uid, ref],
  );
  await dbs.liveAdmin.query(
    `SELECT ledger.post_journal_internal('REAL', $1, 'TEST_DEPOSIT', jsonb_build_array(
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', $2, 'USDC'), 'amount', $3::text, 'currency', 'USDC'),
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'EXTERNAL', 'test:faucet', 'USDC'), 'amount', (-($3::numeric))::text, 'currency', 'USDC')
     ), '{}'::jsonb)`,
    [`seed:${ref}`, ref, units],
  );
  return rows[0].id;
}

const now = () => 1_900_000_000;
const caller = (uid: string): VerifiedCaller => ({ uid: `uid-${uid}-t`, email: null, emailVerified: true, authTime: now() });

beforeAll(async () => {
  dbs = await startTwoDatabases();
  team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  treasury = new BusinessTreasuryService(team, 50_000_000_000n);
  for (const [uid, handle, phone] of [
    ['owner', 'owner_t', '+233241000001'],
    ['checker', 'checker_t', '+233241000002'],
    ['recipient', 'efua_t', '+233241000003'],
    ['outsider', 'outsider_t', '+233241000004'],
    ['solo', 'solo_t', '+233241000005'],
  ] as const) {
    await dbs.liveAdmin.query(
      "INSERT INTO identity.users (uid, display_name, handle, email, phone_e164, privacy_mode) VALUES ($1, $2, $3, $4, $5, 'public')",
      [`uid-${uid}-t`, handle, handle, `${handle}@example.com`, phone],
    );
  }
  multiBusiness = await canonicalBusiness(dbs.liveAdmin, 'uid-owner-t', 'Multi Corp', [['uid-checker-t', 'payroll_checker']]);
  soloBusiness = await canonicalBusiness(dbs.liveAdmin, 'uid-solo-t', 'Solo Studio', []);
  sources.owner = await fundedSource('uid-owner-t', '10000000000');
  sources.solo = await fundedSource('uid-solo-t', '10000000000');
  sources.checker = await fundedSource('uid-checker-t', '10000000000');
}, 240_000);

afterAll(async () => {
  await dbs?.stop();
});

it('funds Business Treasury idempotently for the owner only and isolates balances across businesses', async () => {
  await expect(treasury.fund(caller('checker'), multiBusiness, { units: '1000000000', clientId: 'fund-deny-1', sourceAccountId: sources.checker })).rejects.toThrow('permission');
  await expect(treasury.fund(caller('outsider'), multiBusiness, { units: '1000000000', clientId: 'fund-deny-2', sourceAccountId: sources.owner })).rejects.toThrow('permission');

  const first = await treasury.fund(caller('owner'), multiBusiness, { units: '5000000000', clientId: 'fund-kova-001', note: 'Operating float', sourceAccountId: sources.owner });
  const replay = await treasury.fund(caller('owner'), multiBusiness, { units: '5000000000', clientId: 'fund-kova-001', note: 'Operating float', sourceAccountId: sources.owner });
  expect(replay.id).toBe(first.id);
  expect(first).toMatchObject({ kind: 'personal_to_business', direction: 'in', state: 'completed', units: '5000000000' });

  const multiState = await treasury.summary(caller('owner'), multiBusiness);
  const soloState = await treasury.summary(caller('solo'), soloBusiness);
  expect(multiState.availableUnits).toBe('5000000000');
  expect(multiState.requiresApproval).toBe(true);
  expect(soloState.availableUnits).toBe('0');
  expect(soloState.requiresApproval).toBe(false);
});

it('enforces balances, limits, dual-control reservation, self-approval block and rejection refund', async () => {
  await expect(
    treasury.createTransfer(caller('owner'), multiBusiness, {
      kind: 'business_to_recipient',
      units: '9000000000',
      clientId: 'xfer-over-bal',
      recipientTag: '@efua_t',
    }),
  ).rejects.toThrow('Not enough available balance');

  await expect(
    treasury.createTransfer(caller('owner'), multiBusiness, {
      kind: 'business_to_recipient',
      units: '60000000000',
      clientId: 'xfer-over-lim',
      recipientTag: '@efua_t',
    }),
  ).rejects.toThrow('exceeds the business limit');

  const pending = await treasury.createTransfer(caller('owner'), multiBusiness, {
    kind: 'business_to_recipient',
    units: '2000000000',
    clientId: 'xfer-efua-001',
    recipientTag: '@efua_t',
    note: 'Vendor invoice',
  });
  expect(pending).toMatchObject({ state: 'pending_approval', recipientHandle: 'efua_t', units: '2000000000' });

  const afterReserve = await treasury.summary(caller('owner'), multiBusiness);
  expect(afterReserve.availableUnits).toBe('3000000000');
  expect(afterReserve.reservedUnits).toBe('2000000000');
  expect(afterReserve.pendingCount).toBe(1);

  await expect(
    treasury.decideTransfer(caller('owner'), multiBusiness, pending.id, 'APPROVED', pending.instructionHash),
  ).rejects.toThrow('Someone else');

  await expect(
    treasury.decideTransfer(caller('checker'), multiBusiness, pending.id, 'APPROVED', '0'.repeat(64)),
  ).rejects.toThrow('Review the latest');

  const rejected = await treasury.decideTransfer(caller('checker'), multiBusiness, pending.id, 'REJECTED', pending.instructionHash);
  expect(rejected.state).toBe('rejected');

  const afterReject = await treasury.summary(caller('owner'), multiBusiness);
  expect(afterReject.availableUnits).toBe('5000000000');
  expect(afterReject.reservedUnits).toBe('0');

  const personalDraw = await treasury.createTransfer(caller('owner'), multiBusiness, {
    kind: 'business_to_personal',
    units: '1500000000',
    clientId: 'xfer-draw-001',
    note: 'Owner draw',
  });
  expect(personalDraw.state).toBe('pending_approval');

  const approved = await treasury.decideTransfer(caller('checker'), multiBusiness, personalDraw.id, 'APPROVED', personalDraw.instructionHash);
  expect(approved.state).toBe('completed');

  const afterApprove = await treasury.summary(caller('owner'), multiBusiness);
  expect(afterApprove.availableUnits).toBe('3500000000');
  expect(afterApprove.reservedUnits).toBe('0');
});

it('executes directly for a sole-owner business without other approvers and prevents duplicate submissions', async () => {
  await treasury.fund(caller('solo'), soloBusiness, { units: '2000000000', clientId: 'solo-fund-001', sourceAccountId: sources.solo });
  const tx = await treasury.createTransfer(caller('solo'), soloBusiness, {
    kind: 'business_to_personal',
    units: '500000000',
    clientId: 'solo-draw-001',
  });
  const dup = await treasury.createTransfer(caller('solo'), soloBusiness, {
    kind: 'business_to_personal',
    units: '500000000',
    clientId: 'solo-draw-001',
  });
  expect(tx.state).toBe('completed');
  expect(dup.id).toBe(tx.id);
  const state = await treasury.summary(caller('solo'), soloBusiness);
  expect(state.availableUnits).toBe('1500000000');
});
