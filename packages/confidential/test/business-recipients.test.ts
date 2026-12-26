import { Keypair } from '@stellar/stellar-sdk';
import { BUSINESS_SCHEMA } from '../src/business/schema';
import { Payroll } from '../src/business/payroll';
import { MemorySink } from '../src/alerts';
import { Recipients } from '../src/business/recipients';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { canonicalBusiness } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

let dbs: TwoDatabases;
let team: Team;
let recipients: Recipients;
let business: string;
const now = () => 1_900_000_000;
const caller = (uid: string): VerifiedCaller => ({ uid: `uid-${uid}-test`, email: null, emailVerified: true, authTime: now() });
const external = { name: 'External employee', wallet: Keypair.random().publicKey(), network: 'stellar-testnet', asset: 'USDC', department: 'Operations', payrollId: 'EMP-1' };

beforeAll(async () => {
  dbs = await startTwoDatabases();
  team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  recipients = new Recipients(team);
  for (const [uid, handle] of [['owner', 'owner'], ['recipient', 'recipient'], ['outsider', 'outsider'], ['checker', 'checker']] as const) {
    await dbs.liveAdmin.query("INSERT INTO identity.users (uid, display_name, handle, email, phone_e164, privacy_mode) VALUES ($1, $2, $2, $3, $4, 'public')", [`uid-${uid}-test`, handle, `${handle}@example.com`, `+23324000000${handle.length}`]);
  }
  business = await canonicalBusiness(dbs.liveAdmin, 'uid-owner-test', 'Recipient test', [['uid-checker-test', 'payroll_checker']]);
}, 240_000);

afterAll(async () => { await dbs?.stop(); });

it('resolves normalized tags without exposing email or depending on outgoing privacy', async () => {
  const rows = await recipients.preview(caller('owner'), business, [{ name: '', tag: '@RECIPIENT' }]);
  expect(rows[0]).toMatchObject({ tag: 'recipient', name: 'recipient', uid: 'uid-recipient-test', recipientKind: 'obiba_account', privacy: 'confidential', payoutReady: false, error: null, email: null });
});

it('reports unknown tags and never treats them as external wallets', async () => {
  expect((await recipients.preview(caller('owner'), business, [{ ...external, name: 'Unknown', tag: '@unknown' }]))[0]).toMatchObject({ recipientKind: 'obiba_account', privacy: 'confidential', error: 'Choose an Obiba tag or an external wallet' });
  expect((await recipients.preview(caller('owner'), business, [{ name: 'Unknown', tag: '@unknown' }]))[0]!.error).toBe('Unknown Obiba tag');
});

it('classifies mixed inputs and detects duplicate tags', async () => {
  const rows = await recipients.preview(caller('owner'), business, [{ name: '', tag: '@recipient' }, { name: '', tag: 'recipient' }, external]);
  expect(rows.map((r) => r.recipientKind)).toEqual(['obiba_account', 'obiba_account', 'external_wallet']);
  expect(rows[1]!.duplicate).toBe(true);
  expect(rows[2]).toMatchObject({ privacy: 'public', accountStatus: 'external', payoutReady: true, error: null });
});

it.each([
  [{ ...external, wallet: '0x123' }, 'Enter a valid Stellar wallet address'],
  [{ ...external, network: 'dogecoin' }, 'Unsupported network'],
  [{ ...external, network: 'ethereum' }, 'Ethereum is not available in this environment'],
  [{ ...external, asset: 'XLM' }, 'Unsupported asset'],
])('validates wallets, networks and assets', async (input, error) => {
  expect((await recipients.preview(caller('owner'), business, [input]))[0]!.error).toBe(error);
});

it('saves atomically, requires public confirmation, and does not create Business members', async () => {
  const internal = (await team.provision(caller('owner'), business)).id;
  const before = (await dbs.liveAdmin.query('SELECT count(*)::int AS n FROM ops.business_members')).rows[0].n;
  await expect(recipients.save(caller('owner'), business, [external], false)).rejects.toThrow('Confirm the public payout recipients');
  await expect(recipients.save(caller('owner'), business, [external, { name: 'Invalid', tag: 'unknown' }], true)).rejects.toThrow('Correct the recipient rows');
  expect((await dbs.confidential.query('SELECT count(*)::int AS n FROM employees WHERE business_id = $1', [internal])).rows[0].n).toBe(0);
  const input = [{ name: '', tag: '@recipient' }, external];
  const first = await recipients.save(caller('owner'), business, input, true);
  expect(await recipients.save(caller('owner'), business, input, true)).toEqual(first);
  expect(first).toHaveLength(2);
  expect((await dbs.liveAdmin.query('SELECT count(*)::int AS n FROM ops.business_members')).rows[0].n).toBe(before);
});

it('enforces Business isolation on preview and save', async () => {
  await expect(recipients.preview(caller('outsider'), business, [external])).rejects.toThrow('permission');
  await expect(recipients.save(caller('outsider'), business, [external], true)).rejects.toThrow('permission');
});

it('lets the owner approve their own payroll unless two approvals are set, and preserves the route on failure', async () => {
  const internal = (await team.provision(caller('owner'), business)).id;
  const treasury = Keypair.random().publicKey();
  await dbs.confidential.query('UPDATE businesses SET treasury_account = $2 WHERE id = $1', [internal, treasury]);
  const employee = (await dbs.confidential.query("SELECT id FROM employees WHERE business_id = $1 AND recipient_kind = 'external_wallet'", [internal])).rows[0].id;
  const prove = jest.fn();
  const provePublic = jest.fn(async () => ({ contract: 'token', fn: 'withdraw', args: [], auth: [] }));
  let failed = false;
  const relay = { submit: jest.fn(async () => ({} as never)), job: jest.fn(async () => failed ? { request: { contract: 'token', fn: 'withdraw' }, state: 'failed', txHash: null } as never : undefined) };
  const payroll = new Payroll(team, relay, { prove, provePublic }, new MemorySink(), { now, token: 'token', batchSize: 8, maxUnits: 1_000_000_000n });
  const lines = [{ employeeId: employee, units: '25000000', expectedAccount: external.wallet }];
  await expect(payroll.prepare(caller('owner'), internal, '2030-01', lines)).rejects.toThrow('Confirm the public payroll payouts');
  await expect(payroll.prepare(caller('owner'), internal, '2030-01', [{ ...lines[0]!, expectedAccount: Keypair.random().publicKey() }], true)).rejects.toThrow('recipient changed');
  const run = await payroll.prepare(caller('owner'), internal, '2030-01', lines, true);
  await expect(payroll.decide(caller('checker'), internal, run.runId, 'APPROVED', run.instructionHash)).rejects.toThrow('Confirm the public payroll payouts');
  await dbs.confidential.query('UPDATE businesses SET payroll_approvals = 2 WHERE id = $1', [internal]);
  await expect(payroll.decide(caller('owner'), internal, run.runId, 'APPROVED', run.instructionHash, true)).rejects.toThrow('Someone else');
  await dbs.confidential.query('UPDATE businesses SET payroll_approvals = 1 WHERE id = $1', [internal]);
  await payroll.decide(caller('owner'), internal, run.runId, 'APPROVED', run.instructionHash, true);
  expect(await payroll.execute(run.runId)).toBe('executing');
  expect(prove).not.toHaveBeenCalled();
  expect(provePublic).toHaveBeenCalledWith(expect.objectContaining({ recipients: [external.wallet], units: [25_000_000n] }));
  failed = true;
  await payroll.reconcile();
  const stored = (await dbs.confidential.query('SELECT state, route, privacy, recipient_kind FROM payroll_items WHERE run_id = $1', [run.runId])).rows[0];
  expect(stored).toEqual({ state: 'failed', route: 'stellar_public', privacy: 'public', recipient_kind: 'external_wallet' });
});

it('invalidates review after a material payment change', async () => {
  const internal = (await team.provision(caller('owner'), business)).id;
  const employee = (await dbs.confidential.query("SELECT id FROM employees WHERE business_id = $1 AND recipient_kind = 'external_wallet'", [internal])).rows[0].id;
  const payroll = new Payroll(team, { submit: jest.fn(), job: jest.fn() }, { prove: jest.fn() }, new MemorySink(), { now, token: 'token', batchSize: 8, maxUnits: 1_000_000_000n });
  const run = await payroll.prepare(caller('owner'), internal, '2030-02', [{ employeeId: employee, units: '25000000', expectedAccount: external.wallet }], true);
  await dbs.confidential.query('UPDATE payroll_items SET units = 1 WHERE run_id = $1', [run.runId]);
  await expect(payroll.decide(caller('checker'), internal, run.runId, 'APPROVED', run.instructionHash, true)).rejects.toThrow('Something went wrong');
});

it('restarts the schema safely with mixed public payroll history present', async () => {
  await expect(dbs.confidential.query(BUSINESS_SCHEMA)).resolves.toBeDefined();
  expect((await dbs.confidential.query("SELECT count(*)::int AS n FROM payroll_items WHERE route = 'stellar_public'")).rows[0].n).toBeGreaterThan(0);
});

it('confidential receiving readiness is independent of the recipient outgoing preference', async () => {
  const account = Keypair.random().publicKey();
  await dbs.confidential.query("INSERT INTO payout_accounts (uid, account, bound_operation, bound_at) VALUES ('uid-recipient-test', $1, 'registered', to_timestamp($2))", [account, now()]);
  expect((await recipients.preview(caller('owner'), business, [{ name: '', tag: '@recipient' }]))[0]).toMatchObject({ payoutReady: true, privacy: 'confidential', error: null });
});

it('does not send public payouts when a confidential proof fails, and sequences treasury proofs', async () => {
  const internal = (await team.provision(caller('owner'), business)).id;
  const employees = (await dbs.confidential.query('SELECT id, wallet FROM employees WHERE business_id = $1 ORDER BY id', [internal])).rows;
  const lines = employees.map((e) => ({ employeeId: e.id, units: '10000000', expectedAccount: e.wallet }));
  const prove = jest.fn().mockRejectedValue(new Error('proof failed'));
  const provePublic = jest.fn(async () => ({ contract: 'token', fn: 'withdraw', args: [], auth: [] }));
  const jobs = new Map<string, unknown>();
  const relay = {
    submit: jest.fn(async (operationId: string) => { jobs.set(operationId, { state: 'queued' }); return {} as never; }),
    job: jest.fn(async (operationId: string) => jobs.get(operationId) as never),
  };
  const payroll = new Payroll(team, relay, { requiresConfirmation: true, prove, provePublic }, new MemorySink(), { now, token: 'token', batchSize: 8, maxUnits: 1_000_000_000n });
  const run = await payroll.prepare(caller('owner'), internal, '2030-03', lines, true);
  await payroll.decide(caller('checker'), internal, run.runId, 'APPROVED', run.instructionHash, true);
  expect(await payroll.execute(run.runId)).toBe('blocked');
  expect(provePublic).not.toHaveBeenCalled();
  await dbs.confidential.query("UPDATE payroll_runs SET state = 'approved' WHERE id = $1", [run.runId]);
  prove.mockResolvedValue({ contract: 'token', fn: 'confidential_transfer_batch', args: [], auth: [] });
  await payroll.execute(run.runId);
  expect(provePublic).not.toHaveBeenCalled();
  jobs.set(`payroll-${run.runId}-0`, { state: 'confirmed' });
  await payroll.execute(run.runId);
  expect(provePublic).toHaveBeenCalledTimes(1);
});

it('rejects duplicate payroll IDs across existing recipients and within the same import, without silently overwriting', async () => {
  const internal = (await team.provision(caller('owner'), business)).id;
  const freshWalletA = Keypair.random().publicKey();
  const freshWalletB = Keypair.random().publicKey();

  const existingConflict = await recipients.preview(caller('owner'), business, [
    { name: 'Different Person', wallet: freshWalletA, network: 'stellar-testnet', asset: 'USDC', payrollId: 'emp-1', department: 'Sales' },
  ]);
  expect(existingConflict[0]).toMatchObject({ duplicate: true, error: 'Payroll ID is already assigned to another recipient' });
  await expect(recipients.save(caller('owner'), business, [
    { name: 'Different Person', wallet: freshWalletA, network: 'stellar-testnet', asset: 'USDC', payrollId: 'emp-1', department: 'Sales' },
  ], true)).rejects.toThrow('Correct the recipient rows');

  const batchConflict = await recipients.preview(caller('owner'), business, [
    { name: 'Person A', wallet: freshWalletA, network: 'stellar-testnet', asset: 'USDC', payrollId: 'EMP-99' },
    { name: 'Person B', wallet: freshWalletB, network: 'stellar-testnet', asset: 'USDC', payrollId: 'emp-99' },
  ]);
  expect(batchConflict[0]).toMatchObject({ duplicate: false, error: null });
  expect(batchConflict[1]).toMatchObject({ duplicate: true, error: 'Duplicate payroll ID in this import' });

  await recipients.save(caller('owner'), business, [{ ...external, name: 'Modified Name', department: 'Changed Dept' }], true);
  const stored = (await dbs.confidential.query('SELECT name, department FROM employees WHERE business_id = $1 AND wallet = $2', [internal, external.wallet])).rows[0];
  expect(stored).toEqual({ name: 'External employee', department: 'Operations' });
});

it('allows two distinct recipients with the same name and handles concurrent duplicate imports safely', async () => {
  const walletOne = Keypair.random().publicKey();
  const walletTwo = Keypair.random().publicKey();
  const preview = await recipients.preview(caller('owner'), business, [
    { name: 'Kofi Mensah', wallet: walletOne, network: 'stellar-testnet', asset: 'USDC', payrollId: 'EMP-201' },
    { name: 'Kofi Mensah', wallet: walletTwo, network: 'stellar-testnet', asset: 'USDC', payrollId: 'EMP-202' },
  ]);
  expect(preview.map((r) => r.duplicate)).toEqual([false, false]);
  expect(preview.map((r) => r.error)).toEqual([null, null]);

  const concurrent = await Promise.all([
    recipients.save(caller('owner'), business, [{ name: 'Kofi Mensah', wallet: walletOne, network: 'stellar-testnet', asset: 'USDC', payrollId: 'EMP-201' }], true),
    recipients.save(caller('owner'), business, [{ name: 'Kofi Mensah', wallet: walletOne, network: 'stellar-testnet', asset: 'USDC', payrollId: 'EMP-201' }], true),
  ]);
  expect(concurrent[0]).toEqual(concurrent[1]);
  const internal = (await team.provision(caller('owner'), business)).id;
  const count = (await dbs.confidential.query('SELECT count(*)::int AS n FROM employees WHERE business_id = $1 AND wallet = $2', [internal, walletOne])).rows[0].n;
  expect(count).toBe(1);
});
