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

const PRIVATE_PAYER = '0x9001';
const USDC = '0x512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const routes: Record<string, string | null> = {};
let routed: Payroll;

const states = async (runId: string) => Object.fromEntries((await live('SELECT employee_id, provider_id, status FROM ops.payroll_payouts WHERE run_id = $1', [runId]))
  .map((r) => [Object.keys(employees).find((k) => employees[k] === r.employee_id)!, `${r.provider_id}:${r.status}`]));
const due = async () => (await dbs.bridge.query('SELECT payout_id FROM bridge.due_payroll_shields(100)')).rows.map((r) => r.payout_id);

async function run(lines: Array<[string, string]>) {
  const prepared = await routed.prepare(caller('owner'), business, period(), lines.map(([who, units]) => ({ employeeId: employees[who]!, units })), false, undefined, 'confidential');
  await routed.decide(caller('checker'), business, prepared.runId, 'APPROVED', prepared.instructionHash, false);
  expect(await routed.execute(prepared.runId)).toBe('executing');
  await routed.reconcile();
  return prepared.runId;
}

async function provePaid(payoutId: string) {
  const payer = (await live("SELECT id FROM starknet.accounts WHERE account_class = 'PAYROLL'"))[0].id;
  const p = (await live('SELECT units::text, recipient_uid FROM ops.payroll_payouts WHERE payout_id = $1', [payoutId]))[0];
  const to = (await live("SELECT id FROM starknet.accounts WHERE owner_uid = $1 AND account_class = 'PERSONAL'", [p.recipient_uid]))[0].id;
  const attempt = (await live('SELECT ops.start_private_payout($1) AS a', [payoutId]))[0].a;
  const tx = '0x1' + randomBytes(16).toString('hex');
  const op = randomUUID();
  await live(`INSERT INTO starknet.strk20_operations(id, account_id, recipient_id, request_key, direction, amount_units, max_pool_fee, max_gas_fee, state, reservation_expires_at)
    VALUES ($1, $2, $3, $4, 'TRANSFER', $5, 1, 1, 'PREPARED', now() + interval '10 minutes')`, [op, payer, to, attempt, p.units]);
  expect((await live('SELECT ops.complete_private_payout($1, $2, $3) AS s', [payoutId, op, tx]))[0].s).toBe('UNPROVEN');
  await live("UPDATE starknet.strk20_operations SET state = 'RECONCILED', transaction_hash = $2, submission_nonce = '0x1', proof_block_number = 1, proof_block_hash = '0x1', l2_confirmed_at = now(), l2_confirmed_block = 5 WHERE id = $1", [op, tx]);
  expect((await live('SELECT ops.complete_private_payout($1, $2, $3) AS s', [payoutId, op, tx]))[0].s).toBe('OK');
  return tx;
}

beforeAll(async () => {
  routed = new Payroll(team, NO_RELAY, NO_PROVER, alerts, { now, token: TOKEN, batchSize: 8, maxUnits: 100_000_000_000n, funding: 'treasury',
    confidentialRoutes: async (request) => request.recipients.map((r) => {
      const providerId = routes[r.uid!] ?? null;
      return { reference: r.reference, providerId, ready: providerId !== null, reason: providerId ? null : 'recipient_setup' };
    }) });
  routes[uid('ama')] = 'stellar-confidential';
  routes[uid('kofi')] = 'starknet-strk20';
  await live(`INSERT INTO ops.starknet_withdrawal_policy(id, enabled, min_units, max_units, daily_units, funder_reserve_units, status_max_age_seconds) VALUES (1, true, 1000000, 500000000, 5000000000, 0, 600)
    ON CONFLICT (id) DO UPDATE SET enabled = true, daily_units = 5000000000, funder_reserve_units = 0, status_max_age_seconds = 600`);
  await live("SELECT ops.record_starknet_funder_status('0x7771', $1, 'starknet-sepolia', 500000000, 1)", [USDC]);
  await live('UPDATE ops.private_payout_policy SET enabled = true, lot_units = 100000000');
  await live("SELECT ops.record_private_payer($1, '0x55', $2, 0, 1)", [PRIVATE_PAYER, USDC]);
  await live(`INSERT INTO starknet.accounts(id, owner_uid, account_class, smart_account_address, stark_public_key, asset_contract, gateway_contract, ledger_contract, gateway_admitted, passkey_enabled, can_receive, status)
    VALUES ($1, $2, 'PERSONAL', '0x6001', '0x0', $3, '0x66', '0x67', true, true, true, 'ACTIVE')`, [randomUUID(), uid('kofi'), USDC]);
}, 60_000);

describe('one confidential payroll across networks', () => {
  test('each salary stays on the route it was approved for and is settled once', async () => {
    const before = { funded: await funded(), escrow: await escrow(), units: await treasuryUnits() };
    const id = await run([['ama', '1000000000'], ['kofi', '500000000']]);
    expect(await states(id)).toEqual({ ama: 'stellar-confidential:PENDING', kofi: 'starknet-strk20:PENDING' });
    const kofi = (await payoutOf(id, 'kofi')).payout_id;
    expect(await due()).toEqual([(await payoutOf(id, 'ama')).payout_id]);
    expect((await dbs.bridge.query('SELECT bridge.claim_payroll_shield($1) AS s', [kofi])).rows[0].s).toBe('NOT_FOUND');
    expect(await funded()).toBe(before.funded - 150_000_000n);
    expect(await escrow()).toBe(before.escrow + 150_000_000n);
    const tx = await provePaid(kofi);
    await routed.reconcile();
    await routed.reconcile();
    expect(await itemOf(id, 'kofi')).toMatchObject({ state: 'settled', stage: 'completed', failure: null });
    expect(await itemOf(id, 'ama')).toMatchObject({ state: 'submitted' });
    expect((await conf('SELECT tx_hash FROM payroll_items WHERE payout_id = $1', [kofi]))[0].tx_hash).toBe(tx);
    expect(await escrow()).toBe(before.escrow + 100_000_000n);
    expect((await live("SELECT count(*)::int AS n FROM ops.personal_withdrawals WHERE payroll_payout_id = ANY($1::uuid[])", [[kofi, (await payoutOf(id, 'ama')).payout_id]]))[0].n).toBe(0);
    await routed.cancel(caller('checker'), business, id);
    await routed.reconcile();
    expect(await funded()).toBe(before.funded - 50_000_000n);
    expect(await escrow()).toBe(before.escrow);
    expect(await treasuryUnits()).toEqual({ available: before.units.available - 50_000_000n, reserved: before.units.reserved });
  });

  test('someone without a confidential account blocks the payroll and moves no money', async () => {
    const before = { funded: await funded(), units: await treasuryUnits() };
    await expect(run([['kofi', '500000000'], ['esi', '300000000']])).rejects.toMatchObject({ code: 'RECIPIENT_NOT_READY' });
    expect(await funded()).toBe(before.funded);
    expect(await treasuryUnits()).toEqual(before.units);
  });

  test('a route that closes after approval waits, never turns public, and can be cancelled for a full refund', async () => {
    const before = { funded: await funded(), units: await treasuryUnits() };
    await live('UPDATE ops.private_payout_policy SET enabled = false');
    const id = await run([['kofi', '500000000']]);
    expect(await states(id)).toEqual({});
    expect(await itemOf(id, 'kofi')).toMatchObject({ state: 'pending', stage: 'waiting', privacy: 'confidential' });
    expect(await funded()).toBe(before.funded);
    await routed.cancel(caller('checker'), business, id);
    await routed.reconcile();
    expect(await treasuryUnits()).toEqual(before.units);
    await live('UPDATE ops.private_payout_policy SET enabled = true');
  });

  test('a failed private payment refunds that salary only', async () => {
    const before = { funded: await funded(), escrow: await escrow(), units: await treasuryUnits() };
    const id = await run([['kofi', '500000000']]);
    const kofi = (await payoutOf(id, 'kofi')).payout_id;
    expect((await live("SELECT ops.fail_private_payout($1, 'payment_not_sent') AS s", [kofi]))[0].s).toBe('OK');
    await routed.reconcile();
    await routed.reconcile();
    expect(await itemOf(id, 'kofi')).toMatchObject({ state: 'failed', failure: 'payment_not_sent' });
    expect({ funded: await funded(), escrow: await escrow(), units: await treasuryUnits() }).toEqual(before);
  });
});
