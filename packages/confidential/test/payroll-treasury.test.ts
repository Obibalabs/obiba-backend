import { randomBytes, randomUUID } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { MemorySink } from '../src/alerts';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { NO_PROVER, Payroll, type RelaySubmitter } from '../src/business/payroll';
import { PayrollDesk } from '../src/business/desk';
import { Recipients } from '../src/business/recipients';
import { PayrollSchedules, ScheduledPayrolls } from '../src/business/schedules';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { BusinessTreasuryService } from '../src/business/treasury';
import { DepositShielding, SHIELD_DEFAULTS, SHIELD_SCHEMA } from '../src/personal/shielding';
import { canonicalBusiness } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 21));
const CUSTODY = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 22));
const OMNIBUS = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 23)).publicKey();
const AMA_PRIVATE = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 24)).publicKey();
const ESI_PRIVATE = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 25)).publicKey();
const KOFI_PRIVATE = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 26)).publicKey();
const WALLET = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 27)).publicKey();

const uid = (name: string) => `uid-${name}-pt`;
let clock = Math.floor(Date.now() / 1000);
const now = () => clock;
const caller = (name: string): VerifiedCaller => ({ uid: uid(name), email: null, emailVerified: true, authTime: clock });

let dbs: TwoDatabases;
let team: Team;
let alerts: MemorySink;
let payroll: Payroll;
let treasury: BusinessTreasuryService;
let desk: DepositShielding;
let canonical: string;
let business: string;
let employees: Record<string, string>;
let month = 0;
const period = () => { month++; return `${2031 + Math.floor((month - 1) / 12)}-${String(((month - 1) % 12) + 1).padStart(2, '0')}`; };
const views = new Map<string, { state: string; account: string }>();
const onChain = new Set<string>();

const NO_RELAY: RelaySubmitter = {
  async submit() { throw new Error('payroll must not use the relayer for treasury runs'); },
  async job() { return undefined; },
};

const conf = async (sql: string, params: unknown[] = []) => (await dbs.confidential.query(sql, params)).rows;
const live = async (sql: string, params: unknown[] = []) => (await dbs.liveAdmin.query(sql, params)).rows;

async function balance(kind: string, ref: string): Promise<bigint> {
  const rows = await live("SELECT coalesce(max(b.posted - b.held), 0)::text AS v FROM ledger.accounts a JOIN ledger.balances b ON b.account_id = a.id WHERE a.domain = 'REAL' AND a.kind = $1 AND a.ref = $2", [kind, ref]);
  return BigInt(rows[0].v);
}

const funded = () => balance('TREASURY', `business_treasury_personal:${canonical}`);
const escrow = () => balance('CLEARING', 'payroll_escrow');

async function treasuryUnits(): Promise<{ available: bigint; reserved: bigint }> {
  const rows = await conf('SELECT available_units::text AS a, reserved_units::text AS r FROM business_treasury_accounts WHERE business_id = $1', [business]);
  return { available: BigInt(rows[0]?.a ?? 0), reserved: BigInt(rows[0]?.r ?? 0) };
}

async function fundTreasury(units: bigint) {
  const ref = `pa:${randomUUID()}`;
  const { rows } = await dbs.liveAdmin.query(
    `INSERT INTO identity.personal_accounts (uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
     VALUES ($1, 'PUBLIC', (SELECT coalesce(max(slot), 0) + 1 FROM identity.personal_accounts WHERE uid = $1), 'Main', 'ACTIVE', 'stellar', 'Stellar', 'USDC', 6, $2) RETURNING id`,
    [uid('owner'), ref],
  );
  await dbs.liveAdmin.query(
    `SELECT ledger.post_journal_internal('REAL', $1, 'TEST_DEPOSIT', jsonb_build_array(
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', $2, 'USDC'), 'amount', $3::text, 'currency', 'USDC'),
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', (-($3::numeric))::text, 'currency', 'USDC')
     ), '{}'::jsonb)`,
    [`seed:${randomUUID()}`, ref, units.toString()],
  );
  await treasury.fund(caller('owner'), canonical, { units: units.toString(), clientId: `fund-${randomUUID().slice(0, 8)}`, sourceAccountId: rows[0].id });
}

async function items(runId: string) {
  return conf('SELECT employee_id, state, stage, privacy, route, account, failure, payout_id FROM payroll_items WHERE run_id = $1 ORDER BY employee_id', [runId]);
}

const itemOf = async (runId: string, who: string) => (await items(runId)).find((i) => i.employee_id === employees[who])!;
const payoutOf = async (runId: string, who: string) => (await live('SELECT * FROM ops.payroll_payouts WHERE run_id = $1 AND employee_id = $2', [runId, employees[who]]))[0];
const withdrawalOf = async (payoutId: string) => (await live('SELECT * FROM ops.personal_withdrawals WHERE payroll_payout_id = $1', [payoutId]))[0];

async function approved(lines: Array<[string, string]>, privacy: 'confidential' | 'public', external = false) {
  const prepared = await payroll.prepare(caller('owner'), business, period(), lines.map(([who, units]) => ({ employeeId: employees[who]!, units, expectedAccount: who === 'wally' ? WALLET : null })), external, undefined, privacy);
  await payroll.decide(caller('checker'), business, prepared.runId, 'APPROVED', prepared.instructionHash, external);
  return prepared;
}

async function batchCredits(payoutIds: string[], confirmed: boolean) {
  const hash = randomBytes(32).toString('hex');
  const batch = randomBytes(12).toString('hex');
  const units = await conf('SELECT coalesce(sum(units), 0)::text AS u FROM shield_credits WHERE deposit_id = ANY($1)', [payoutIds]);
  await conf("INSERT INTO shield_fundings (hash, envelope, source, omnibus, units, credits, state, created_at) VALUES ($1, 'env', $2, $3, $4, $5, 'sent', now())", [hash, CUSTODY.publicKey(), OMNIBUS, units[0].u, payoutIds.length]);
  await conf("INSERT INTO shield_batches (id, state, lines, real_lines, operation_id, tx_hash, created_at) VALUES ($1, $2, '[]', $3, $4, $5, now())", [batch, confirmed ? 'confirmed' : 'submitted', payoutIds.length, `shield-${batch}`, randomBytes(32).toString('hex')]);
  await conf("UPDATE shield_credits SET state = 'batched', funding = $2, batch_id = $3 WHERE deposit_id = ANY($1)", [payoutIds, hash, batch]);
  return batch;
}

async function confirmBatch(batch: string) {
  await conf("UPDATE shield_batches SET state = 'confirmed' WHERE id = $1", [batch]);
}

async function signAndSettle(withdrawalId: string, outcome: 'success' | 'failed') {
  const hash = randomBytes(32).toString('hex');
  await live("SELECT ops.sign_stellar_withdrawal($1, $2, 'envelope', now() + interval '5 minutes')", [withdrawalId, hash]);
  if (outcome === 'success') return (await live('SELECT ops.complete_stellar_withdrawal($1, $2, 1234, 100) AS s', [withdrawalId, hash]))[0].s;
  return (await live("SELECT ops.fail_stellar_withdrawal($1, 'tx_failed') AS s", [withdrawalId]))[0].s;
}

async function dueNow() {
  await live("UPDATE ops.payroll_payouts SET shield_next_at = NULL WHERE status = 'PENDING'");
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  await dbs.confidential.query(SHIELD_SCHEMA);
  let n = 0;
  for (const name of ['owner', 'checker', 'ama', 'esi', 'kofi']) {
    await live("INSERT INTO identity.users (uid, display_name, handle, email, phone_e164, privacy_mode) VALUES ($1, $2, $2, $3, $4, 'public')", [uid(name), `${name}_pt`, `${name}_pt@example.com`, `+23326${String(++n).padStart(7, '0')}`]);
  }
  const directory = new PgLiveDirectory(dbs.bridge);
  alerts = new MemorySink();
  team = new Team(dbs.confidential, directory, { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  treasury = new BusinessTreasuryService(team, 50_000_000_000n);
  payroll = new Payroll(team, NO_RELAY, NO_PROVER, alerts, { now, token: TOKEN, batchSize: 8, maxUnits: 100_000_000_000n, funding: 'treasury' });
  canonical = await canonicalBusiness(dbs.liveAdmin, uid('owner'), 'Kova Audio', [[uid('checker'), 'payroll_checker']]);
  business = (await team.provision(caller('owner'), canonical)).id;
  const saved = await new Recipients(team).save(caller('owner'), canonical, [
    { name: 'Ama', tag: 'ama_pt' }, { name: 'Esi', tag: 'esi_pt' }, { name: 'Kofi', tag: 'kofi_pt' },
    { name: 'Wally External', wallet: WALLET, network: 'stellar-testnet', asset: 'USDC' },
  ], true);
  employees = { ama: saved[0]!, esi: saved[1]!, kofi: saved[2]!, wally: saved[3]! };
  views.set(uid('ama'), { state: 'active', account: AMA_PRIVATE });
  views.set(uid('esi'), { state: 'provisioning', account: ESI_PRIVATE });
  onChain.add(AMA_PRIVATE);
  desk = new DepositShielding(
    dbs.confidential,
    dbs.bridge,
    { view: async (c) => views.get(c.uid) ?? null },
    { confidentialAccount: async (a: string) => (onChain.has(a) ? {} : null) } as never,
    {} as never,
    NO_RELAY,
    CUSTODY,
    { ...SHIELD_DEFAULTS, groupId: 1, allowanceLedgers: 100, asset: `USDC:${CUSTODY.publicKey()}`, unlabeledAsset: null, now, custodyBalance: async () => 10n ** 15n },
  );
  await live('UPDATE ops.stellar_withdrawal_policy SET enabled = true');
  await live("SELECT ops.record_stellar_funder_status($1, 'USDC', 100000000000, 1000000000)", [CUSTODY.publicKey()]);
  await fundTreasury(5_000_000_000n);
}, 300_000);

afterAll(async () => {
  await dbs?.stop();
});

describe('confidential payroll from the Business Treasury', () => {
  test('routes each employee by account and keeps public payouts explicit', async () => {
    const run = await payroll.prepare(caller('owner'), business, period(), [
      { employeeId: employees.ama!, units: '1000000000' },
      { employeeId: employees.kofi!, units: '500000000' },
      { employeeId: employees.wally!, units: '200000000', expectedAccount: WALLET },
    ], true, undefined, 'confidential');
    expect(run.privacy).toBe('confidential');
    expect(run.summary).toEqual({ confidentialPayees: 2, confidentialUnits: '1500000000', publicPayees: 1, publicUnits: '200000000' });
    const rows = await items(run.runId);
    expect(rows.map((r) => [r.employee_id, r.privacy, r.route, r.stage])).toEqual(expect.arrayContaining([
      [employees.ama, 'confidential', 'shield_desk', 'preparing'],
      [employees.kofi, 'confidential', 'shield_desk', 'preparing'],
      [employees.wally, 'public', 'stellar_withdrawal', 'preparing'],
    ]));
    await payroll.setApprovals(caller('owner'), business, 2);
    await expect(payroll.decide(caller('owner'), business, run.runId, 'APPROVED', run.instructionHash, true)).rejects.toThrow('Someone else must approve');
    await payroll.setApprovals(caller('owner'), business, 1);
    await expect(payroll.decide(caller('checker'), business, run.runId, 'APPROVED', run.instructionHash, false)).rejects.toThrow('Confirm the public payroll payouts');
    expect(await payoutOf(run.runId, 'ama')).toBeUndefined();
    await payroll.cancel(caller('checker'), business, run.runId);
    expect((await conf('SELECT state FROM payroll_runs WHERE id = $1', [run.runId]))[0].state).toBe('cancelled');
  });

  test('a maker cannot approve a run with an explicit dual-approval requirement', async () => {
    const run = await payroll.prepare(caller('owner'), business, period(), [
      { employeeId: employees.ama!, units: '10000000' },
    ], false, undefined, 'confidential');
    await conf('UPDATE payroll_runs SET required_approvals = 2, approver_uids = $2 WHERE id = $1', [run.runId, [uid('owner'), uid('checker')]]);
    await expect(payroll.decide(caller('owner'), business, run.runId, 'APPROVED', run.instructionHash)).rejects.toMatchObject({ code: 'SAME_PERSON' });
    await payroll.decide(caller('checker'), business, run.runId, 'APPROVED', run.instructionHash);
    expect((await conf('SELECT state FROM payroll_runs WHERE id = $1', [run.runId]))[0].state).toBe('pending_approval');
    expect(await conf('SELECT approver_uid FROM payroll_run_approvals WHERE run_id = $1', [run.runId])).toEqual([{ approver_uid: uid('checker') }]);
    await payroll.cancel(caller('checker'), business, run.runId);
  });

  test('blocks an approved self-approved run when the business now requires maker-checker', async () => {
    const before = await treasuryUnits();
    const run = await payroll.prepare(caller('owner'), business, period(), [
      { employeeId: employees.ama!, units: '10000000' },
    ], false, undefined, 'confidential');
    await payroll.decide(caller('owner'), business, run.runId, 'APPROVED', run.instructionHash);
    await payroll.setApprovals(caller('owner'), business, 2);
    try {
      await expect(payroll.execute(run.runId)).resolves.toBe('blocked');
      expect(await payoutOf(run.runId, 'ama')).toBeUndefined();
      expect(await treasuryUnits()).toEqual(before);
    } finally {
      await payroll.setApprovals(caller('owner'), business, 1);
    }
  });

  test('treats every linked Obiba member as payable and offers both choices', async () => {
    const payrollDesk = new PayrollDesk(team, payroll, new PayrollSchedules(team, now, { token: TOKEN, policy: payroll }), {} as never);
    const members = await payrollDesk.members(caller('owner'), canonical);
    expect(members.filter((m) => m.recipientKind === 'obiba_account').map((m) => m.payoutReady)).toEqual([true, true, true]);
    expect(await payrollDesk.terms(caller('owner'), canonical)).toMatchObject({ choosePrivacy: true, treasuryReady: true, route: expect.any(String) });
    expect([payroll.routeFor('public'), payroll.routeFor('confidential')]).toEqual(['treasury_public', 'shield_desk']);
    const preview = await new Recipients(team, true).preview(caller('owner'), canonical, [{ name: 'Kofi', tag: 'kofi_pt' }]);
    expect(preview[0]?.payoutReady).toBe(true);
    const legacy = await new Recipients(team).preview(caller('owner'), canonical, [{ name: 'Kofi', tag: 'kofi_pt' }]);
    expect(legacy[0]?.payoutReady).toBe(false);
  });

  test('never stores an Obiba employee as public inside a confidential run', async () => {
    const run = await payroll.prepare(caller('owner'), business, period(), [{ employeeId: employees.ama!, units: '1000000000' }], false, undefined, 'confidential');
    await expect(conf(
      "INSERT INTO payroll_items (run_id, employee_id, uid, account, units, state, privacy, route, asset, verified_at, recipient_kind, network, payout_id) VALUES ($1, $2, $3, 'personal:public', 10, 'pending', 'public', 'treasury_public', 'USDC', now(), 'obiba_account', 'stellar-testnet', $4)",
      [run.runId, employees.esi, uid('esi'), randomUUID()],
    )).rejects.toThrow('payroll_items_run_privacy');
    await expect(conf("UPDATE payroll_items SET privacy = 'public', route = 'treasury_public', account = 'personal:public' WHERE run_id = $1", [run.runId])).rejects.toThrow();
    await payroll.cancel(caller('owner'), business, run.runId);
  });

  test('refuses approval when the treasury cannot cover the run and reserves nothing', async () => {
    const before = await treasuryUnits();
    const run = await payroll.prepare(caller('owner'), business, period(), [{ employeeId: employees.ama!, units: '90000000000' }], false, undefined, 'confidential');
    await expect(payroll.decide(caller('checker'), business, run.runId, 'APPROVED', run.instructionHash)).rejects.toThrow('The Business Treasury does not have enough for this payroll');
    expect((await conf('SELECT state FROM payroll_runs WHERE id = $1', [run.runId]))[0].state).toBe('pending_approval');
    expect(await treasuryUnits()).toEqual(before);
    await payroll.cancel(caller('owner'), business, run.runId);
  });

  test('rejects amounts finer than the treasury can hold', async () => {
    await expect(payroll.prepare(caller('owner'), business, period(), [{ employeeId: employees.ama!, units: '1000000001' }], false, undefined, 'confidential')).rejects.toThrow('Enter a valid amount');
  });

  test('pays a mixed run: confidential through the shield desk, external through the withdrawal rail', async () => {
    const start = await funded();
    const startUnits = await treasuryUnits();
    const run = await approved([['ama', '1000000000'], ['kofi', '500000000'], ['esi', '300000000'], ['wally', '200000000']], 'confidential', true);
    expect(await treasuryUnits()).toEqual({ available: startUnits.available - 200_060_000n, reserved: startUnits.reserved + 200_060_000n });

    expect(await payroll.execute(run.runId)).toBe('executing');
    expect(await payroll.execute(run.runId)).toBe('skipped');
    expect(await funded()).toBe(start - 200_000_000n);
    expect(await escrow()).toBe(200_000_000n);
    const wally = await payoutOf(run.runId, 'wally');
    expect(wally).toMatchObject({ rail: 'EXTERNAL_WALLET', status: 'SENDING', destination: WALLET, recipient_uid: null });
    expect(await withdrawalOf(wally.payout_id)).toMatchObject({ state: 'QUEUED', amount: '20000000', destination: WALLET, uid: null });

    expect(await desk.intakePayroll()).toEqual({ moved: 1, covered: true });
    await payroll.reconcile();
    expect((await itemOf(run.runId, 'ama')).stage).toBe('shielding');
    expect((await itemOf(run.runId, 'kofi')).stage).toBe('awaiting_authorization');
    expect((await itemOf(run.runId, 'esi')).stage).toBe('setting_up');
    expect((await itemOf(run.runId, 'wally')).stage).toBe('sending');
    const setupEmails = () => conf("SELECT job FROM email_handoffs WHERE kind = 'EMPLOYEE_ACTION_REQUIRED' AND job->>'uid' = $1", [uid('kofi')]);
    expect((await setupEmails()).map((r) => r.job.data)).toEqual([{ businessName: 'Kova Audio', employeeName: expect.any(String), reason: 'ACCOUNT_MISSING', audience: 'EMPLOYEE' }]);
    await payroll.reconcile();
    expect(await setupEmails()).toHaveLength(1);

    const ama = await payoutOf(run.runId, 'ama');
    expect(ama.status).toBe('SHIELDING');
    expect((await conf('SELECT kind, units::text, account FROM shield_credits WHERE deposit_id = $1', [ama.payout_id]))[0]).toEqual({ kind: 'payroll', units: '1000000000', account: AMA_PRIVATE });
    const batch = await batchCredits([ama.payout_id], false);
    await payroll.reconcile();
    expect((await itemOf(run.runId, 'ama')).stage).toBe('settling');
    expect((await itemOf(run.runId, 'ama')).state).toBe('submitted');
    await confirmBatch(batch);
    expect(await desk.settle()).toBe(1);
    expect(await signAndSettle(wally.payout_id, 'success')).toBe('OK');
    await payroll.reconcile();
    expect((await itemOf(run.runId, 'ama'))).toMatchObject({ state: 'settled', stage: 'completed' });
    expect((await itemOf(run.runId, 'wally'))).toMatchObject({ state: 'settled', stage: 'completed' });

    views.set(uid('kofi'), { state: 'active', account: KOFI_PRIVATE });
    onChain.add(KOFI_PRIVATE);
    views.set(uid('esi'), { state: 'active', account: ESI_PRIVATE });
    onChain.add(ESI_PRIVATE);
    await dueNow();
    expect(await desk.intakePayroll()).toEqual({ moved: 2, covered: true });
    const resumed = [(await payoutOf(run.runId, 'kofi')).payout_id, (await payoutOf(run.runId, 'esi')).payout_id];
    await batchCredits(resumed, true);
    expect(await desk.settle()).toBe(2);
    await payroll.reconcile();

    expect((await conf('SELECT state, reserved_units::text AS r FROM payroll_runs WHERE id = $1', [run.runId]))[0]).toEqual({ state: 'settled', r: '0' });
    expect((await items(run.runId)).every((i) => i.state === 'settled' && i.stage === 'completed')).toBe(true);
    expect(await funded()).toBe(start - 200_000_000n);
    expect(await escrow()).toBe(0n);
    expect(await treasuryUnits()).toEqual({ available: startUnits.available - 200_000_000n, reserved: startUnits.reserved });
    const paid = await conf("SELECT count(*)::int AS n FROM email_handoffs WHERE kind = 'PAYROLL_PAID' AND job->'data'->>'runId' = $1", [run.runId]);
    expect(paid[0].n).toBe(3);
  });

  test('public payroll credits Obiba employees to their public Personal Account', async () => {
    const start = await funded();
    const credit = (await live('SELECT ops.personal_public_credit_ref($1) AS r', [uid('esi')]))[0].r;
    const before = await balance('WALLET', credit);
    const run = await approved([['esi', '400000000']], 'public');
    expect((await itemOf(run.runId, 'esi'))).toMatchObject({ privacy: 'public', route: 'treasury_public', account: 'personal:public' });
    await payroll.execute(run.runId);
    await payroll.reconcile();
    expect(await balance('WALLET', credit)).toBe(before + 40_000_000n);
    expect(await funded()).toBe(start - 40_000_000n);
    expect((await conf('SELECT state FROM payroll_runs WHERE id = $1', [run.runId]))[0].state).toBe('settled');
    expect(await conf("SELECT 1 FROM shield_credits WHERE deposit_id = $1", [(await payoutOf(run.runId, 'esi')).payout_id])).toHaveLength(0);
  });

  test('a chosen list that includes someone already paid on that date is refused whole', async () => {
    await funded();
    const date = period();
    const line = (who: string) => ({ employeeId: employees[who]!, units: '10000000', expectedAccount: null });
    await payroll.prepare(caller('owner'), business, date, [line('esi')], false, undefined, 'public');
    const runs = async () => Number((await conf('SELECT count(*) AS n FROM payroll_runs WHERE business_id = $1', [business]))[0].n);
    const before = await runs();
    await expect(payroll.prepare(caller('owner'), business, date, [line('ama'), line('esi')], false, undefined, 'public')).rejects.toMatchObject({ code: 'ALREADY_PAID', field: employees.esi });
    expect(await runs()).toBe(before);
    expect(await payroll.prepare(caller('owner'), business, date, [line('ama')], false, undefined, 'public')).toMatchObject({ payees: 1, alreadyPaid: [] });
  });

  test('a failed public send returns the money to the Treasury and asks for action', async () => {
    const start = await funded();
    const startUnits = await treasuryUnits();
    const run = await approved([['wally', '300000000']], 'confidential', true);
    await payroll.execute(run.runId);
    const wally = await payoutOf(run.runId, 'wally');
    expect(await signAndSettle(wally.payout_id, 'failed')).toBe('OK');
    await payroll.reconcile();
    expect(await payoutOf(run.runId, 'wally')).toMatchObject({ status: 'FAILED', failure: 'tx_failed' });
    expect((await itemOf(run.runId, 'wally'))).toMatchObject({ state: 'failed', stage: 'action_required', failure: 'tx_failed' });
    expect((await conf('SELECT state FROM payroll_runs WHERE id = $1', [run.runId]))[0].state).toBe('failed');
    expect(await funded()).toBe(start);
    expect(await escrow()).toBe(0n);
    expect(await treasuryUnits()).toEqual(startUnits);
    expect(await conf('SELECT 1 FROM payroll_entitlements WHERE run_id = $1', [run.runId])).toHaveLength(0);
  });

  test('a confidential payout that is never set up expires and refunds the Treasury', async () => {
    views.delete(uid('kofi'));
    const start = await funded();
    const startUnits = await treasuryUnits();
    const run = await approved([['kofi', '100000000']], 'confidential');
    await payroll.execute(run.runId);
    await desk.intakePayroll();
    expect((await payoutOf(run.runId, 'kofi')).wait_reason).toBe('account_missing');
    clock += 15 * 86_400;
    await dueNow();
    await desk.intakePayroll();
    clock -= 15 * 86_400;
    await payroll.reconcile();
    expect(await payoutOf(run.runId, 'kofi')).toMatchObject({ status: 'FAILED', failure: 'account_not_ready' });
    expect((await itemOf(run.runId, 'kofi')).stage).toBe('action_required');
    expect(await funded()).toBe(start);
    expect(await treasuryUnits()).toEqual(startUnits);
    views.set(uid('kofi'), { state: 'active', account: KOFI_PRIVATE });
  });

  test('custody shortfalls wait instead of sending anything publicly', async () => {
    const short = new DepositShielding(dbs.confidential, dbs.bridge, { view: async (c) => views.get(c.uid) ?? null }, { confidentialAccount: async () => ({}) } as never, {} as never, NO_RELAY, CUSTODY,
      { ...SHIELD_DEFAULTS, groupId: 1, allowanceLedgers: 100, asset: `USDC:${CUSTODY.publicKey()}`, unlabeledAsset: null, now, custodyBalance: async () => 0n });
    const run = await approved([['ama', '100000000']], 'confidential');
    await payroll.execute(run.runId);
    expect(await short.intakePayroll()).toEqual({ moved: 0, covered: false });
    expect(await payoutOf(run.runId, 'ama')).toMatchObject({ status: 'PENDING', wait_reason: 'custody_short' });
    await payroll.reconcile();
    expect((await itemOf(run.runId, 'ama')).stage).toBe('shielding');
    expect(await live('SELECT 1 FROM ops.personal_withdrawals WHERE payroll_payout_id = $1', [(await payoutOf(run.runId, 'ama')).payout_id])).toHaveLength(0);
    expect(await payroll.cancel(caller('checker'), business, run.runId)).toBe(0);
  });

  test('retries and restarts never pay twice', async () => {
    const start = await funded();
    const run = await approved([['wally', '100000000'], ['esi', '100000000']], 'confidential', true);
    await payroll.execute(run.runId);
    const wally = await payoutOf(run.runId, 'wally');
    const esi = await payoutOf(run.runId, 'esi');
    const again = await live("SELECT bridge.open_payroll_payout($1, $2, $3, $4, NULL, 'EXTERNAL_WALLET', 10000000, $5, 'stellar-testnet') AS s", [wally.payout_id, canonical, run.runId, employees.wally, WALLET]);
    expect(again[0].s).toBe('OK');
    const other = await live("SELECT bridge.open_payroll_payout($1, $2, $3, $4, NULL, 'EXTERNAL_WALLET', 10000000, $5, 'stellar-testnet') AS s", [randomUUID(), canonical, run.runId, employees.wally, WALLET]);
    expect(other[0].s).toBe('CONFLICT');
    await conf("UPDATE payroll_items SET state = 'pending' WHERE run_id = $1", [run.runId]);
    await payroll.reconcile();
    await payroll.reconcile();
    expect(await live('SELECT count(*)::int AS n FROM ops.payroll_payouts WHERE run_id = $1', [run.runId])).toEqual([{ n: 2 }]);
    expect(await live('SELECT count(*)::int AS n FROM ops.personal_withdrawals WHERE payroll_payout_id = $1', [wally.payout_id])).toEqual([{ n: 1 }]);
    expect(await funded()).toBe(start - 20_000_000n);
    await dueNow();
    await desk.intakePayroll();
    await desk.intakePayroll();
    expect(await conf('SELECT count(*)::int AS n FROM shield_credits WHERE deposit_id = $1', [esi.payout_id])).toEqual([{ n: 1 }]);
    expect(await live("SELECT bridge.claim_payroll_shield($1) AS s", [esi.payout_id])).toEqual([{ s: 'OK' }]);
    expect(await live("SELECT count(*)::int AS n FROM ledger.journals WHERE op_ref = 'payroll_shield:' || $1", [esi.payout_id])).toEqual([{ n: 1 }]);
    const batch = await batchCredits([esi.payout_id], true);
    await desk.settle();
    await desk.settle();
    expect(await live('SELECT bridge.complete_payroll_shield($1, $2, $3) AS s', [esi.payout_id, batch, randomBytes(32).toString('hex')])).toEqual([{ s: 'CONFLICT' }]);
    expect(await signAndSettle(wally.payout_id, 'success')).toBe('OK');
    await payroll.reconcile();
    await payroll.reconcile();
    expect((await conf('SELECT state FROM payroll_runs WHERE id = $1', [run.runId]))[0].state).toBe('settled');
    expect(await conf("SELECT count(*)::int AS n FROM email_handoffs WHERE kind = 'PAYROLL_PAID' AND job->'data'->>'runId' = $1", [run.runId])).toEqual([{ n: 1 }]);
  });

  test('cancels before processing and during processing without touching sent money', async () => {
    const startUnits = await treasuryUnits();
    const scheduled = await payroll.prepare(caller('owner'), business, '2099-01-15', [{ employeeId: employees.ama!, units: '100000000' }], false, undefined, 'confidential');
    await payroll.decide(caller('checker'), business, scheduled.runId, 'APPROVED', scheduled.instructionHash);
    expect(await payroll.execute(scheduled.runId)).toBe('skipped');
    expect((await treasuryUnits()).reserved).toBe(startUnits.reserved + 10_000_000n);
    expect(await payroll.cancel(caller('checker'), business, scheduled.runId)).toBe(0);
    expect(await treasuryUnits()).toEqual(startUnits);
    expect(await payoutOf(scheduled.runId, 'ama')).toBeUndefined();

    views.delete(uid('kofi'));
    const start = await funded();
    const run = await approved([['kofi', '100000000'], ['wally', '100000000'], ['esi', '100000000']], 'confidential', true);
    await payroll.execute(run.runId);
    const wally = await payoutOf(run.runId, 'wally');
    await live("SELECT ops.sign_stellar_withdrawal($1, $2, 'envelope', now() + interval '5 minutes')", [wally.payout_id, randomBytes(32).toString('hex')]);
    await dueNow();
    await desk.intakePayroll();
    expect(await payroll.cancel(caller('checker'), business, run.runId)).toBe(2);
    expect(await payoutOf(run.runId, 'kofi')).toMatchObject({ status: 'CANCELLED' });
    expect((await itemOf(run.runId, 'kofi'))).toMatchObject({ state: 'cancelled', stage: 'cancelled' });
    expect(await payoutOf(run.runId, 'wally')).toMatchObject({ status: 'SENDING' });
    expect(await payoutOf(run.runId, 'esi')).toMatchObject({ status: 'SHIELDING' });
    expect(await funded()).toBe(start - 20_000_000n);
    await expect(payroll.cancel(caller('ama'), business, run.runId)).rejects.toThrow();
    views.set(uid('kofi'), { state: 'active', account: KOFI_PRIVATE });
  });

  test('blocks execution when an external wallet changes after approval', async () => {
    const startUnits = await treasuryUnits();
    const run = await approved([['wally', '100000000']], 'confidential', true);
    const moved = Keypair.random().publicKey();
    await conf('UPDATE employees SET wallet = $2 WHERE id = $1', [employees.wally, moved]);
    expect(await payroll.execute(run.runId)).toBe('blocked');
    expect((await conf('SELECT state, blocked_reason FROM payroll_runs WHERE id = $1', [run.runId]))[0]).toEqual({ state: 'blocked', blocked_reason: 'team_changed' });
    expect(await treasuryUnits()).toEqual(startUnits);
    expect(await payoutOf(run.runId, 'wally')).toBeUndefined();
    await conf('UPDATE employees SET wallet = $2 WHERE id = $1', [employees.wally, WALLET]);
    await expect(payroll.prepare(caller('owner'), business, period(), [{ employeeId: employees.wally!, units: '100000000', expectedAccount: moved }], true, undefined, 'confidential')).rejects.toThrow('A recipient changed');
  });
});

describe('scheduled paydays from the Business Treasury', () => {
  test('reserves only on prepareOn for the next occurrence, releases on schedule change/pause, notifies on shortfall, and retries after top-up', async () => {
    const startClock = clock;
    const startUnits = await treasuryUnits();
    const sched = new PayrollSchedules(team, now, { token: TOKEN, policy: payroll });
    const alertSink = new MemorySink();
    const runner = new ScheduledPayrolls(dbs.confidential, payroll, now, alertSink);

    const saved = await sched.save(
      caller('owner'),
      business,
      { frequency: 'weekly', firstPayDate: '2040-01-19', monthLast: false, prepareDays: 10, approveDays: 1, endsOn: null, maxPayments: null, privacy: 'public', lines: [{ employeeId: employees.ama!, units: '1000000000' }] },
      null,
    );
    const approvedSched = await sched.approve(caller('checker'), business, saved.version, saved.scheduleHash!);
    expect(approvedSched.approved).toBe(true);
    expect(await treasuryUnits()).toEqual(startUnits);

    clock = Date.UTC(2040, 0, 17, 9) / 1000;
    expect(await runner.run()).toBe(1);
    expect(await runner.run()).toBe(0);
    const rec = (await conf("SELECT outcome, run_id FROM payroll_schedule_runs WHERE business_id = $1 AND pay_date = '2040-01-19'", [business]))[0];
    expect(rec.outcome).toBe('approved');
    const secondClaim = await conf("SELECT outcome FROM payroll_schedule_runs WHERE business_id = $1 AND pay_date = '2040-01-26'", [business]);
    expect(secondClaim).toHaveLength(0);
    const runRow = (await conf('SELECT state, privacy, decided_by, self_approved, reserved_units::text AS reserved FROM payroll_runs WHERE id = $1', [rec.run_id]))[0];
    expect(runRow).toEqual({ state: 'approved', privacy: 'public', decided_by: uid('checker'), self_approved: false, reserved: '100000000' });
    expect(await treasuryUnits()).toEqual({ available: startUnits.available - 100_000_000n, reserved: startUnits.reserved + 100_000_000n });
    const items = await conf('SELECT privacy, route FROM payroll_items WHERE run_id = $1', [rec.run_id]);
    expect(items).toEqual([{ privacy: 'public', route: 'treasury_public' }]);

    const paused = await sched.setState(caller('owner'), business, 'paused', approvedSched.version);
    expect(paused.approved).toBe(true);
    expect(await treasuryUnits()).toEqual(startUnits);
    expect((await conf('SELECT state FROM payroll_runs WHERE id = $1', [rec.run_id]))[0].state).toBe('cancelled');

    const resumed = await sched.setState(caller('owner'), business, 'active', paused.version);
    expect(await runner.run()).toBe(1);
    expect(await treasuryUnits()).toEqual({ available: startUnits.available - 100_000_000n, reserved: startUnits.reserved + 100_000_000n });

    const edited = await sched.save(
      caller('owner'),
      business,
      { frequency: 'weekly', firstPayDate: '2040-01-26', monthLast: false, prepareDays: 2, approveDays: 1, endsOn: null, maxPayments: null, privacy: 'confidential', lines: [{ employeeId: employees.ama!, units: '90000000000' }] },
      resumed.version,
    );
    expect(edited.approved).toBe(false);
    expect(await treasuryUnits()).toEqual(startUnits);

    const bigApproved = await sched.approve(caller('checker'), business, edited.version, edited.scheduleHash!);
    clock = Date.UTC(2040, 0, 24, 9) / 1000;
    expect(await runner.run()).toBe(0);
    expect(await runner.run()).toBe(0);
    const shortfall = (await conf("SELECT outcome, run_id FROM payroll_schedule_runs WHERE business_id = $1 AND pay_date = '2040-01-26'", [business]))[0];
    expect(shortfall).toEqual({ outcome: 'INSUFFICIENT_FUNDS', run_id: null });
    expect(alertSink.fired.filter((e) => e.rule === 'scheduled_payroll_failed')).toHaveLength(1);
    const shortfallMail = await conf("SELECT job FROM email_handoffs WHERE kind = 'PAYROLL_FAILED' AND dedupe_key LIKE $1", [`confidential:schedule:${business}:2040-01-26:shortfall:%`]);
    expect(shortfallMail.length).toBeGreaterThan(0);
    expect(await treasuryUnits()).toEqual(startUnits);
    expect((await conf("SELECT count(*)::int AS n FROM payroll_entitlements WHERE business_id = $1 AND period = '2040-01-26'", [business]))[0].n).toBe(0);
    const view = (await sched.get(caller('owner'), business))!;
    expect(view.upcoming.find((u) => u.payDate === '2040-01-26')?.outcome).toBe('INSUFFICIENT_FUNDS');

    clock = Date.UTC(2040, 0, 24, 10) / 1000;
    await conf('UPDATE business_treasury_accounts SET available_units = available_units + 9000000000, updated_at = to_timestamp($2) WHERE business_id = $1', [business, clock]);
    expect(await runner.run()).toBe(1);
    const recovered = (await conf("SELECT outcome, run_id FROM payroll_schedule_runs WHERE business_id = $1 AND pay_date = '2040-01-26'", [business]))[0];
    expect(recovered.outcome).toBe('approved');
    await sched.remove(caller('owner'), business, bigApproved.version);
    expect((await conf('SELECT state FROM payroll_runs WHERE id = $1', [recovered.run_id]))[0].state).toBe('cancelled');
    await conf('UPDATE business_treasury_accounts SET available_units = available_units - 9000000000, updated_at = to_timestamp($2) WHERE business_id = $1', [business, clock]);
    expect(await treasuryUnits()).toEqual(startUnits);
    clock = startClock;
  });
});

describe('choosing a confidential provider before the payroll is prepared', () => {
  const asked: Array<{ businessId: string; callerUid: string; references: string[] }> = [];

  const routedPayroll = (
    answer: (uid: string | null) => { providerId: string | null; ready: boolean; reason: string | null } | 'throw',
  ) =>
    new Payroll(team, NO_RELAY, NO_PROVER, alerts, {
      now,
      token: TOKEN,
      batchSize: 8,
      maxUnits: 100_000_000_000n,
      funding: 'treasury',
      confidentialRoutes: async (request) => {
        asked.push({
          businessId: request.businessId,
          callerUid: request.callerUid,
          references: request.recipients.map((r) => r.reference),
        });
        return request.recipients.map((recipient) => {
          const out = answer(recipient.uid);
          if (out === 'throw') throw new Error('provider down');
          return { reference: recipient.reference, ...out };
        });
      },
    });

  beforeEach(() => {
    asked.length = 0;
  });

  test('records the provider that will deliver each confidential payment', async () => {
    const p = routedPayroll(() => ({ providerId: 'stellar-confidential', ready: true, reason: null }));
    const run = await p.prepare(caller('owner'), business, period(), [
      { employeeId: employees.ama!, units: '1000000000' },
      { employeeId: employees.kofi!, units: '500000000' },
    ], true, undefined, 'confidential');
    const rows = await conf('SELECT employee_id, provider_id FROM payroll_items WHERE run_id = $1 ORDER BY employee_id', [run.runId]);
    expect(rows.every((r) => r.provider_id === 'stellar-confidential')).toBe(true);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.businessId).toBe(canonical);
    expect(asked[0]!.callerUid).toBe(uid('owner'));
    expect(asked[0]!.references.sort()).toEqual([employees.ama!, employees.kofi!].sort());
  });

  test('refuses the whole payroll when someone cannot be paid confidentially', async () => {
    const p = routedPayroll((u) =>
      u === uid('kofi') ? { providerId: null, ready: false, reason: 'recipient_setup' } : { providerId: 'stellar-confidential', ready: true, reason: null },
    );
    const chosen = period();
    await expect(
      p.prepare(caller('owner'), business, chosen, [
        { employeeId: employees.ama!, units: '1000000000' },
        { employeeId: employees.kofi!, units: '500000000' },
      ], true, undefined, 'confidential'),
    ).rejects.toMatchObject({ code: 'RECIPIENT_NOT_READY' });
    expect(await conf('SELECT employee_id FROM payroll_entitlements WHERE business_id = $1 AND period = $2', [business, chosen])).toEqual([]);
  });

  test('never quietly pays that person publicly instead', async () => {
    const p = routedPayroll(() => ({ providerId: null, ready: false, reason: 'recipient_setup' }));
    const chosen = period();
    await expect(
      p.prepare(caller('owner'), business, chosen, [{ employeeId: employees.ama!, units: '1000000000' }], true, undefined, 'confidential'),
    ).rejects.toMatchObject({ code: 'RECIPIENT_NOT_READY' });
    expect(await conf('SELECT id FROM payroll_runs WHERE business_id = $1 AND period = $2', [business, chosen])).toEqual([]);
  });

  test('leaves a public payroll alone', async () => {
    const p = routedPayroll(() => ({ providerId: null, ready: false, reason: 'recipient_setup' }));
    const run = await p.prepare(caller('owner'), business, period(), [{ employeeId: employees.ama!, units: '1000000000' }], true, undefined, 'public');
    expect(run.privacy).toBe('public');
    expect(asked).toHaveLength(0);
  });

  test('does not route external wallet payouts through a confidential provider', async () => {
    const p = routedPayroll(() => ({ providerId: 'stellar-confidential', ready: true, reason: null }));
    const run = await p.prepare(caller('owner'), business, period(), [
      { employeeId: employees.ama!, units: '1000000000' },
      { employeeId: employees.wally!, units: '200000000', expectedAccount: WALLET },
    ], true, undefined, 'confidential');
    expect(asked[0]!.references).toEqual([employees.ama!]);
    const wally = await conf('SELECT provider_id, privacy FROM payroll_items WHERE run_id = $1 AND employee_id = $2', [run.runId, employees.wally!]);
    expect(wally[0]).toMatchObject({ provider_id: null, privacy: 'public' });
  });

  test('stops rather than guesses when provider routing is unreachable', async () => {
    const p = routedPayroll(() => 'throw');
    await expect(
      p.prepare(caller('owner'), business, period(), [{ employeeId: employees.ama!, units: '1000000000' }], true, undefined, 'confidential'),
    ).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
  });
});
