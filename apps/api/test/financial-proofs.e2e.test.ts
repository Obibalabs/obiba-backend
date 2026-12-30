import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';
import { withUserTx } from '@obiba/db';
import { KeyPair } from 'near-api-js';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { MemorySink } from '../../../packages/confidential/src/alerts';
import { PayrollDesk } from '../../../packages/confidential/src/business/desk';
import { PgLiveDirectory, type VerifiedCaller } from '../../../packages/confidential/src/business/identity';
import { NO_PROVER, Payroll } from '../../../packages/confidential/src/business/payroll';
import { Recipients } from '../../../packages/confidential/src/business/recipients';
import { PayrollSchedules } from '../../../packages/confidential/src/business/schedules';
import { Team, TEAM_DEFAULTS } from '../../../packages/confidential/src/business/team';
import { BusinessTreasuryService } from '../../../packages/confidential/src/business/treasury';
import { canonicalBusiness } from '../../../packages/confidential/test/canonical';
import { startTwoDatabases, type TwoDatabases } from '../../../packages/confidential/test/live-db';
import { AdminService } from '../../admin/src/admin';
import { PrivateBalances } from '../src/modules/private-balance.resolver';
import { startApp, token, type TestEnv } from './setup';
import { nativeRedis } from '../../../packages/db/test/harness';
import { SoftAuthenticator } from './webauthn-authenticator';

const SEED = '22'.repeat(32);
const TOKEN = 'CBQXG43VNVZWK5DUMVZGK3LFNZRWQ2LMNFUXG43JNZTWK5DUMVZGK3LF';
const ORIGIN = 'https://app.obiba.test';
const STARK_WALLET = '0x2c35d7a939c7c40ec7506b84d8de9d797fee581da86e69eb5c7dc14b8f9c4b1';
const STARK_PADDED = `0x${STARK_WALLET.slice(2).padStart(64, '0')}`;
const STELLAR_CUSTODY = 'GCT6DES6YATYWLLCICJHXACMWQE37Z6TXV3A3KCTJ6J7YYI5SSBOCCSN';
const uid = (name: string) => `uid-${name}-fp`;
const now = () => Math.floor(Date.now() / 1000);
const caller = (name: string): VerifiedCaller => ({ uid: uid(name), email: null, emailVerified: true, authTime: now() });
const PEOPLE = ['owner', 'checker', 'steady', 'gappy', 'newbie', 'private', 'chain', 'friend', 'failed', 'investor', 'rogue', 'mate', 'stranger', 'double', 'boss', 'second'];
const PAY: Record<string, string> = { steady: '12000000000', gappy: '9000000000', newbie: '9000000000', chain: '1000000000', investor: '1000000000', double: '10000000000', doubleVolta: '8000000000' };

let dbs: TwoDatabases;
let redis: StartedTestContainer;
let env: TestEnv;
let team: Team;
let payroll: Payroll;
let treasury: BusinessTreasuryService;
let admin: AdminService;
let staff: Pool;
let kova: string;
let rogueBiz: string;
const employees: Record<string, string> = {};
let ip = 10;

const live = async (sql: string, params: unknown[] = []) => (await dbs.liveAdmin.query(sql, params)).rows;
const conf = async (sql: string, params: unknown[] = []) => (await dbs.confidential.query(sql, params)).rows;

async function gql<T = any>(query: string, variables: object, who: string | null, opts: { ip?: string; authTime?: number } = {}): Promise<{ data: T; code?: string; field?: string; status: number }> {
  let r = request(env.app.getHttpServer()).post('/graphql').set('x-forwarded-for', `${opts.ip ?? `10.0.0.${(ip = (ip % 250) + 1)}`}, 10.9.9.9`);
  if (who) r = r.set('authorization', token(uid(who), opts.authTime ? { authTime: opts.authTime } : {}));
  const res = await r.send({ query, variables });
  const e = res.body.errors?.[0];
  return { data: res.body.data, code: e?.extensions?.code, field: e?.extensions?.field, status: res.status };
}

const input = (claim: string, months: number | null, minimum: number | null = null, preparedFor = 'Accra Homes', validDays = 30) => ({ claim, months, minimum, preparedFor, validDays });
type Input = ReturnType<typeof input> & { employers?: string[] | null };
const REVIEW = 'query($input: FinancialProofInput!) { financialProofReview(input: $input) { verified reason statement basis period name tag preparedFor validDays detail { currency total average months monthsPaid partial employers { name legalName } payments { date employer amount } } reviewHash } }';
const ISSUE = 'mutation($input: FinancialProofInput!, $reviewHash: String!, $approvalJson: String) { issueFinancialProof(input: $input, reviewHash: $reviewHash, approvalJson: $approvalJson) { proofId url expiresAt } }';
const VERIFY = 'query($key: String!) { verifyFinancialProof(key: $key) { state payload signature publicKey } }';
const LIST = '{ financialProofs { proofId detailed state statement period preparedFor issuedAt expiresAt views recentViews } }';
const REVOKE = 'mutation($proofId: ID!) { revokeFinancialProof(proofId: $proofId) }';
const review = async (who: string, i: Input) => (await gql(REVIEW, { input: i }, who)).data.financialProofReview;
const verify = async (key: string) => (await gql(VERIFY, { key }, null)).data.verifyFinancialProof;
const list = async (who: string) => (await gql(LIST, {}, who)).data.financialProofs;

async function issue(who: string, i: Input): Promise<string> {
  const r = await review(who, i);
  expect(r).toMatchObject({ verified: true });
  const done = await gql(ISSUE, { input: i, reviewHash: r.reviewHash, approvalJson: null }, who);
  expect(done.code).toBeUndefined();
  expect(done.data.issueFinancialProof.url).toMatch(/^https:\/\/app\.obiba\.test\/verify\/#[A-Za-z0-9_-]{43}$/);
  expect(done.data.issueFinancialProof.proofId).toMatch(/^[0-9a-f-]{36}$/);
  return done.data.issueFinancialProof.url.split('#')[1];
}

async function fund(who: string, business: string, units: string) {
  const ref = `pa:${randomUUID()}`;
  const [account] = await live(
    `insert into identity.personal_accounts(uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, ledger_ref)
     values ($1, 'PUBLIC', (select coalesce(max(slot), 0) + 1 from identity.personal_accounts where uid = $1), 'Main', 'ACTIVE', 'stellar', 'Stellar', 'USDC', 6, $2) returning id`,
    [uid(who), ref],
  );
  await live(
    `select ledger.post_journal_internal('REAL', $1, 'TEST_DEPOSIT', jsonb_build_array(
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', $2, 'USDC'), 'amount', $3::text, 'currency', 'USDC'),
       jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', (-($3::numeric))::text, 'currency', 'USDC')), '{}'::jsonb)`,
    [`seed:${randomUUID()}`, ref, units],
  );
  await treasury.fund(caller(who), business, { units, clientId: `fund-${randomUUID().slice(0, 8)}`, sourceAccountId: account.id });
}

const monthsAgo = (offset: number): Date => {
  const d = new Date();
  return offset === 0 ? d : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - offset, 15, 12));
};
let periods = 0;
const nextPeriod = () => { periods += 1; return `${2031 + Math.floor((periods - 1) / 12)}-${String(((periods - 1) % 12) + 1).padStart(2, '0')}`; };

async function pay(business: string, lines: string[], offset: number, privacy: 'public' | 'confidential' = 'public', prepare = 'owner', approve = 'checker') {
  const internal = (await team.provision(caller(prepare), business)).id;
  const external = lines.includes('chain');
  const run = await payroll.prepare(caller(prepare), internal, nextPeriod(), lines.map((who) => ({ employeeId: employees[who]!, units: PAY[who] ?? '1000000000', expectedAccount: who === 'chain' ? STARK_PADDED : null })), external, undefined, privacy);
  await payroll.decide(caller(approve), internal, run.runId, 'APPROVED', run.instructionHash, external);
  expect(await payroll.execute(run.runId)).toBe('executing');
  for (const p of await live("select payout_id from ops.payroll_payouts where run_id = $1 and rail = 'EXTERNAL_WALLET'", [run.runId])) {
    expect((await live('select ops.claim_starknet_withdrawal($1) as s', [p.payout_id]))[0].s).toBe('OK');
    const hash = `0x${randomBytes(31).toString('hex')}`;
    await live("update ops.personal_withdrawals set state = 'SUBMITTED', tx_hash = $2 where withdrawal_id = $1", [p.payout_id, hash]);
    expect((await live('select ops.complete_starknet_withdrawal($1, $2, 100) as s', [p.payout_id, hash]))[0].s).toBe('OK');
  }
  await payroll.reconcile();
  await live("update ops.payroll_payouts set created_at = least(created_at, $2::timestamptz), completed_at = $2 where run_id = $1 and status = 'COMPLETED'", [run.runId, monthsAgo(offset)]);
  return run.runId;
}

async function shield(runId: string, offset: number) {
  for (const p of await live("select payout_id from ops.payroll_payouts where run_id = $1 and rail = 'CONFIDENTIAL'", [runId])) {
    expect((await live('select bridge.claim_payroll_shield($1) as s', [p.payout_id]))[0].s).toBe('OK');
    expect((await live('select bridge.complete_payroll_shield($1, $2, $3) as s', [p.payout_id, randomBytes(12).toString('hex'), randomBytes(32).toString('hex')]))[0].s).toBe('OK');
  }
  await payroll.reconcile();
  await live("update ops.payroll_payouts set completed_at = $2 where run_id = $1 and status = 'COMPLETED'", [runId, monthsAgo(offset)]);
}

beforeAll(async () => {
  [dbs, redis] = await Promise.all([startTwoDatabases(), process.env.OBIBA_NATIVE_SERVICES ? nativeRedis() : new GenericContainer('redis:7-alpine').withExposedPorts(6379).start()]);
  await live("create role app_user login password 'app'");
  await live('grant obiba_app to app_user');
  await live("create role ops_user login password 'ops'");
  await live('grant obiba_ops to ops_user');
  staff = new Pool({ connectionString: `postgres://ops_user:ops@${dbs.container.getHost()}:${dbs.container.getPort()}/obiba` });
  admin = new AdminService(staff, null as never);
  let n = 0;
  for (const name of PEOPLE) await live("insert into identity.users(uid, display_name, handle, email, phone_e164, privacy_mode) values ($1, $2, $3, $4, $5, 'public')", [uid(name), `${name} Mensah`, `${name}_fp`, `${uid(name)}@example.com`, `+23327${String(++n).padStart(7, '0')}`]);
  await live('update ops.starknet_withdrawal_policy set enabled = true, max_units = 10000000000, daily_units = 50000000000');
  await live("select ops.record_starknet_funder_status('0x03b97f255e48756274c96955003829b9a4d57667b4c08cd13516aa573c40cb57', '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343', 'starknet-sepolia', 50000000000, 100000000000000000000)");
  await live('update ops.stellar_withdrawal_policy set enabled = true, max_units = 10000000000, daily_units = 50000000000');
  await live("select ops.record_stellar_funder_status($1, 'USDC:GDXABUSRHP4YA5CELHLNJQ4M3TX2BSJ6PEMDFCG2RA4PQLAQLRMFFQAN', 50000000000, 1000000000, 'nep141:stellar.usdc', 50000000000)", [STELLAR_CUSTODY]);
  team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: ORIGIN });
  treasury = new BusinessTreasuryService(team, 50_000_000_000n);
  const noRelay = { submit: async () => { throw new Error('no relay'); }, job: async () => undefined };
  payroll = new Payroll(team, noRelay as never, NO_PROVER, new MemorySink(), { now, token: TOKEN, batchSize: 8, maxUnits: 100_000_000_000n, funding: 'treasury' });
  const desk = new PayrollDesk(team, payroll, new PayrollSchedules(team, now, { token: TOKEN, policy: payroll }), {} as never);

  kova = await canonicalBusiness(dbs.liveAdmin, uid('owner'), 'Kova Audio', [[uid('checker'), 'payroll_checker']]);
  rogueBiz = await canonicalBusiness(dbs.liveAdmin, uid('rogue'), 'Rogue Ltd', [[uid('mate'), 'payroll_checker']]);
  const people = ['steady', 'gappy', 'newbie', 'private', 'failed', 'investor', 'owner', 'checker'];
  const saved = await new Recipients(team, true).save(caller('owner'), kova, [...people.map((who) => ({ name: who, tag: `${who}_fp` })), { name: 'chain', wallet: STARK_PADDED, network: 'starknet-sepolia', asset: 'USDC' }], true);
  [...people, 'chain'].forEach((who, i) => { employees[who] = saved[i]!; });
  const [rogue] = await new Recipients(team, true).save(caller('rogue'), rogueBiz, [{ name: 'rogue', tag: 'rogue_fp' }], true);
  employees.rogue = rogue!;
  await live(
    `insert into starknet.accounts(id, owner_uid, account_class, smart_account_address, stark_public_key, asset_contract, gateway_contract, ledger_contract, created_at)
     values ($1, $2, 'PERSONAL', $3, '0x1', '0x2', '0x3', '0x4', now() - interval '500 days')`, [randomUUID(), uid('chain'), STARK_WALLET]);
  await fund('owner', kova, '40000000000');
  await fund('rogue', rogueBiz, '1000000000');

  for (const offset of [5, 4, 3, 2, 1, 0]) {
    const lines = ['steady', ...(offset === 3 ? [] : ['gappy']), ...(offset === 0 ? ['newbie', 'investor', 'owner'] : []), ...(offset < 3 ? ['chain'] : [])];
    await pay(kova, lines, offset);
  }
  for (const offset of [2, 1, 0]) await shield(await pay(kova, ['private'], offset, 'confidential'), offset);
  await pay(rogueBiz, ['rogue'], 0, 'public', 'rogue', 'mate');

  const balances = new PrivateBalances({ desk, close: async () => undefined } as never);
  env = await startApp({ container: { getHost: () => dbs.container.getHost(), getPort: () => dbs.container.getPort() } } as never, redis, {
    FINANCIAL_PROOF_SIGNER: 'local', FINANCIAL_PROOF_LOCAL_SEED_HEX: SEED, FINANCIAL_PROOF_PUBLIC_KEY: publicKeyOf(SEED), NEAR_NETWORK: 'testnet', WEBAUTHN_RP_ID: 'app.obiba.test',
  }, undefined, balances);
}, 300_000);

afterAll(async () => {
  await env?.close();
  await staff?.end();
  await Promise.all([dbs?.stop(), redis?.stop()]);
});

function publicKeyOf(seed: string): string {
  const { createPrivateKey, createPublicKey } = require('node:crypto');
  const { ed25519KeyString } = require('@obiba/domain');
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'hex')]), format: 'der', type: 'pkcs8' });
  return ed25519KeyString(Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url'));
}

test('nothing qualifies until staff confirm the employer, and staff decisions are audited', async () => {
  expect(await review('steady', input('SALARY_CONSECUTIVE', 6))).toMatchObject({ verified: false, reason: 'EMPLOYER_NOT_CONFIRMED', statement: null, reviewHash: null });
  await expect(admin.reviewEmployer('staff@obiba.test', kova, true, 'short')).rejects.toMatchObject({ status: 400 });
  await admin.reviewEmployer('staff@obiba.test', kova, true, 'Registration and owner checked by call');
  await expect(admin.reviewEmployer('staff@obiba.test', kova, true, 'Registration checked again')).rejects.toMatchObject({ status: 409 });
  expect((await admin.employers()).find((e) => e.businessId === kova)).toMatchObject({ verified: true, decidedBy: 'staff@obiba.test' });
  expect(await live("select actor from audit.log where action = 'employer.review' and target = $1", [kova])).toEqual([{ actor: 'staff:staff@obiba.test' }]);
});

test('six consecutive months from real payroll runs qualify', async () => {
  expect(await review('steady', input('SALARY_CONSECUTIVE', 6))).toMatchObject({ verified: true, statement: 'Received verified salary payments for 6 consecutive months.', name: 'steady Mensah', tag: 'steady_fp' });
  expect(await review('steady', input('INCOME_MONTHLY_MINIMUM', 6, 1200))).toMatchObject({ verified: true });
  expect(await review('steady', input('INCOME_MONTHLY_MINIMUM', 6, 1201))).toMatchObject({ verified: false, reason: 'BELOW_AMOUNT' });
});

test('irregular pay and short history do not qualify', async () => {
  expect(await review('gappy', input('SALARY_CONSECUTIVE', 6))).toMatchObject({ verified: false, reason: 'MISSED_MONTHS' });
  expect(await review('gappy', input('SALARY_MOST_MONTHS', 6))).toMatchObject({ verified: true });
  expect(await review('newbie', input('SALARY_CONSECUTIVE', 3))).toMatchObject({ verified: false, reason: 'NOT_ENOUGH_HISTORY' });
  expect(await review('newbie', input('SALARY_RECENT', null))).toMatchObject({ verified: true });
});

test('salary counts the same on every supported rail', async () => {
  expect(await review('private', input('SALARY_CONSECUTIVE', 3))).toMatchObject({ verified: true });
  expect(await review('chain', input('SALARY_CONSECUTIVE', 3))).toMatchObject({ verified: true });
  await live('update starknet.accounts set owner_uid = $1 where owner_uid = $2', [uid('stranger'), uid('chain')]);
  expect(await review('chain', input('SALARY_RECENT', null))).toMatchObject({ verified: false, reason: 'NO_VERIFIED_SALARY' });
  await live('update starknet.accounts set owner_uid = $2 where owner_uid = $1', [uid('stranger'), uid('chain')]);
});

test('ordinary transfers never become salary', async () => {
  const [from] = await live("select id, ledger_ref from identity.personal_accounts where uid = $1 and account_type = 'PUBLIC' limit 1", [uid('owner')]);
  await live(`select ledger.post_journal_internal('REAL', 'seed:friend', 'TEST_DEPOSIT', jsonb_build_array(
     jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', $1, 'USDC'), 'amount', '50000000', 'currency', 'USDC'),
     jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', '-50000000', 'currency', 'USDC')), '{}'::jsonb)`, [from.ledger_ref]);
  const app = new Pool({ connectionString: `postgres://app_user:app@${dbs.container.getHost()}:${dbs.container.getPort()}/obiba` });
  try {
    const sent = await withUserTx(app, uid('owner'), async (c) => (await c.query('select * from ops.pay_from_personal_account($1, $2, $3, $4, $5, $6)', [randomUUID(), 'client-ref-salary-01', from.id, uid('friend'), '20000000', null])).rows[0]);
    expect(sent.status).toBe('OK');
  } finally {
    await app.end();
  }
  expect(await review('friend', input('SALARY_RECENT', null))).toMatchObject({ verified: false, reason: 'NO_VERIFIED_SALARY' });
});

test('pending, returned and altered payroll never counts', async () => {
  const run = await pay(kova, ['failed'], 0, 'confidential');
  expect(await review('failed', input('SALARY_RECENT', null))).toMatchObject({ verified: false, reason: 'STILL_PROCESSING' });
  const [p] = await live('select payout_id from ops.payroll_payouts where run_id = $1', [run]);
  expect((await live("select bridge.fail_payroll_shield($1, 'account_missing') as s", [p.payout_id]))[0].s).toBe('OK');
  await payroll.reconcile();
  expect(await live('select ops.payroll_settlement_problem(x) as p from ops.payroll_payouts x where payout_id = $1', [p.payout_id])).toEqual([{ p: 'returned' }]);
  expect(await review('failed', input('SALARY_RECENT', null))).toMatchObject({ verified: false });

  const [mine] = await live('select payout_id from ops.payroll_payouts where recipient_uid = $1', [uid('newbie')]);
  await conf('update payroll_items set units = units * 2 where payout_id = $1', [mine.payout_id]);
  expect(await review('newbie', input('SALARY_RECENT', null))).toMatchObject({ verified: false });
  await conf('update payroll_items set units = units / 2 where payout_id = $1', [mine.payout_id]);
  expect(await review('newbie', input('SALARY_RECENT', null))).toMatchObject({ verified: true });
  await live("update ops.payroll_payouts set units = units + 1 where payout_id = $1", [mine.payout_id]);
  expect(await live('select ops.payroll_settlement_problem(x) as p from ops.payroll_payouts x where payout_id = $1', [mine.payout_id])).toEqual([{ p: 'ledger' }]);
  await live("update ops.payroll_payouts set units = units - 1 where payout_id = $1", [mine.payout_id]);
});

test('nobody can pay themselves a salary history', async () => {
  expect(await review('rogue', input('SALARY_RECENT', null))).toMatchObject({ verified: false, reason: 'EMPLOYER_NOT_CONFIRMED' });
  await admin.reviewEmployer('staff@obiba.test', rogueBiz, true, 'Confirmed for the self payment test');
  expect(await review('rogue', input('SALARY_RECENT', null))).toMatchObject({ verified: false, reason: 'OWN_BUSINESS' });
  expect(await review('owner', input('SALARY_RECENT', null))).toMatchObject({ verified: false, reason: 'OWN_BUSINESS' });

  expect(await review('investor', input('SALARY_RECENT', null))).toMatchObject({ verified: true });
  await live("insert into ops.business_members(business_id, uid, role, added_by) values ($1, $2, 'admin', 'test')", [kova, uid('investor')]);
  await live('delete from ops.business_members where business_id = $1 and uid = $2', [kova, uid('investor')]);
  expect(await live('select until is not null as closed from ops.business_controllers where business_id = $1 and uid = $2', [kova, uid('investor')])).toEqual([{ closed: true }]);
  await live("update ops.business_controllers set since = now() - interval '2 days' where uid = $1", [uid('investor')]);
  expect(await review('investor', input('SALARY_RECENT', null))).toMatchObject({ verified: false, reason: 'OWN_BUSINESS' });

  await pay(kova, ['checker'], 0);
  await live("update ops.treasury_fundings set created_by = $1, created_at = now() - interval '3 days' where business_id = $2", [uid('newbie'), kova]);
  expect(await review('newbie', input('SALARY_RECENT', null))).toMatchObject({ verified: false, reason: 'OWN_BUSINESS' });
  await live('update ops.treasury_fundings set created_by = $1 where business_id = $2', [uid('owner'), kova]);
  expect(await review('checker', input('SALARY_RECENT', null))).toMatchObject({ verified: false, reason: 'OWN_BUSINESS' });
});

test('a recipient with no account sees only the approved claim', async () => {
  const key = await issue('steady', input('INCOME_AVERAGE_MINIMUM', 3, 1000));
  const seen = await verify(key);
  expect(seen).toMatchObject({ state: 'VALID', publicKey: publicKeyOf(SEED) });
  const body = JSON.parse(seen.payload);
  expect(Object.keys(body).sort()).toEqual(['assurance', 'basis', 'claim', 'expiresAt', 'id', 'issuedAt', 'issuer', 'link', 'network', 'period', 'preparedFor', 'result', 'statement', 'subject', 'v']);
  expect(body).toMatchObject({ issuer: 'Obiba', assurance: 'ISSUER_ATTESTED', preparedFor: 'Accra Homes', subject: { name: 'steady Mensah', tag: 'steady_fp' }, result: 'VERIFIED' });
  for (const secret of ['Kova', kova, uid('steady'), '12000000', '1200', 'example.com', '+23327']) expect(seen.payload).not.toContain(secret);
  expect(await live('select * from ops.financial_proofs where payload like $1', [`%${key}%`])).toEqual([]);
  await verify(key);
  const [mine] = await list('steady');
  expect(mine).toMatchObject({ state: 'ACTIVE', views: 1, preparedFor: 'Accra Homes' });
  expect(mine.recentViews).toHaveLength(1);
});

test('a full statement shares exact pay only when that option is chosen, and ends if a payment is returned', async () => {
  const chosen = input('INCOME_STATEMENT', 6, null, 'City Bank');
  const r = await review('steady', chosen);
  expect(r).toMatchObject({ verified: true, statement: 'Received 7,200.00 USDC in verified salary over 6 months.', detail: { total: '7200.00', average: '1200.00', months: 6, monthsPaid: 6, employers: [{ name: 'Kova Audio' }] } });
  expect(r.detail.payments).toHaveLength(6);
  expect(r.detail.payments[0]).toEqual({ date: monthsAgo(5).toISOString().slice(0, 10), employer: 0, amount: '1200.00' });
  expect((await review('steady', input('SALARY_CONSECUTIVE', 6))).detail).toBeNull();
  const privateReview = await review('steady', input('SALARY_CONSECUTIVE', 6, null, 'City Bank'));
  expect((await gql(ISSUE, { input: chosen, reviewHash: privateReview.reviewHash, approvalJson: null }, 'steady')).code).toBe('CONFLICT');
  const key = await issue('steady', chosen);
  const body = JSON.parse((await verify(key)).payload);
  expect(body).toMatchObject({ claim: { type: 'INCOME_STATEMENT' }, preparedFor: 'City Bank', detail: r.detail });
  expect(JSON.stringify(body)).not.toMatch(/payout|wallet|uid|@example|\+233|pa:/i);
  expect((await list('steady')).find((p: { preparedFor: string }) => p.preparedFor === 'City Bank')).toMatchObject({ detailed: true });
  expect(await review('gappy', input('INCOME_STATEMENT', 6))).toMatchObject({ verified: true, detail: { months: 6, monthsPaid: 5 } });
  expect(await review('owner', input('INCOME_STATEMENT', 3))).toMatchObject({ verified: false, reason: 'OWN_BUSINESS', detail: null });
  expect(await live("select count(*)::int as n from audit.log where details::text ~ '7200|1200|Kova'")).toEqual([{ n: 0 }]);
  const [paid] = await live("select payout_id from ops.payroll_payouts where recipient_uid = $1 and status = 'COMPLETED' order by completed_at limit 1", [uid('steady')]);
  await live('update ops.payroll_payouts set refund_journal_id = settle_journal_id where payout_id = $1', [paid.payout_id]);
  const after = await verify(key);
  await live('update ops.payroll_payouts set refund_journal_id = null where payout_id = $1', [paid.payout_id]);
  expect(after).toEqual({ state: 'REVOKED', payload: null, signature: null, publicKey: null });
});

test('confidential payroll shows exact pay in a full statement and never in a private proof', async () => {
  const rails = await live("select distinct rail from ops.payroll_payouts where recipient_uid = $1 and status = 'COMPLETED'", [uid('private')]);
  expect(rails).toEqual([{ rail: 'CONFIDENTIAL' }]);
  const hidden = JSON.parse((await verify(await issue('private', input('SALARY_CONSECUTIVE', 3)))).payload);
  expect(hidden).not.toHaveProperty('detail');
  expect(JSON.stringify(hidden)).not.toMatch(/Kova|100\.00/);
  const shown = JSON.parse((await verify(await issue('private', input('INCOME_STATEMENT', 3)))).payload);
  expect(shown.detail).toMatchObject({ total: '300.00', monthsPaid: 3, employers: [{ name: 'Kova Audio' }] });
  expect(shown.detail.payments.map((p: { amount: string }) => p.amount)).toEqual(['100.00', '100.00', '100.00']);
  expect(JSON.stringify(shown)).not.toMatch(/confidential|payout|wallet|0x/i);
});

test('someone paid by two businesses chooses which employers a statement shows', async () => {
  const volta = await canonicalBusiness(dbs.liveAdmin, uid('boss'), 'Volta Works', [[uid('second'), 'payroll_checker']]);
  const recipients = new Recipients(team, true);
  employees.double = (await recipients.save(caller('owner'), kova, [{ name: 'double', tag: 'double_fp' }], true))[0]!;
  employees.doubleVolta = (await recipients.save(caller('boss'), volta, [{ name: 'double', tag: 'double_fp' }], true))[0]!;
  await fund('boss', volta, '5000000000');
  for (const offset of [2, 1, 0]) {
    await pay(kova, ['double'], offset);
    await pay(volta, ['doubleVolta'], offset, 'public', 'boss', 'second');
  }
  const employers = async (who: string) => (await gql('{ financialProofEmployers { id name legalName } }', {}, who)).data.financialProofEmployers as Array<{ id: string; name: string }>;
  expect((await employers('double')).map((e) => e.name)).toEqual(['Kova Audio']);
  expect(await review('double', input('INCOME_MONTHLY_MINIMUM', 3, 1500))).toMatchObject({ verified: false });
  await admin.reviewEmployer('staff@obiba.test', volta, true, 'Registration and owner checked by call');
  expect((await employers('double')).map((e) => [e.id, e.name])).toEqual([[kova, 'Kova Audio'], [volta, 'Volta Works']]);
  expect(await employers('friend')).toEqual([]);

  expect(await review('double', input('INCOME_MONTHLY_MINIMUM', 3, 1800))).toMatchObject({ verified: true });
  expect(await review('double', input('INCOME_MONTHLY_MINIMUM', 3, 1801))).toMatchObject({ verified: false, reason: 'BELOW_AMOUNT' });
  expect(await review('double', input('SALARY_CONSECUTIVE', 6))).toMatchObject({ verified: false, reason: 'NOT_ENOUGH_HISTORY' });

  const all = input('INCOME_STATEMENT', 3, null, 'Both Bank');
  const whole = await review('double', all);
  expect(whole.detail).toMatchObject({ total: '5400.00', average: '1800.00', months: 3, monthsPaid: 3, partial: false });
  expect(whole.detail.payments).toHaveLength(6);
  expect(whole.detail.employers.map((e: { name: string }) => e.name).sort()).toEqual(['Kova Audio', 'Volta Works']);

  const chosen = { ...all, preparedFor: 'One Bank', employers: [volta] };
  const part = await review('double', chosen);
  expect(part).toMatchObject({ statement: 'Received 2,400.00 USDC in verified salary from selected employers over 3 months.', detail: { total: '2400.00', partial: true, employers: [{ name: 'Volta Works' }] } });
  expect((await gql(ISSUE, { input: { ...chosen, employers: [kova] }, reviewHash: part.reviewHash, approvalJson: null }, 'double')).code).toBe('CONFLICT');
  expect((await gql(ISSUE, { input: { ...chosen, employers: null }, reviewHash: part.reviewHash, approvalJson: null }, 'double')).code).toBe('CONFLICT');
  expect(await gql(REVIEW, { input: { ...input('SALARY_CONSECUTIVE', 3), employers: [volta] } }, 'double')).toMatchObject({ code: 'BAD_INPUT', field: 'employers' });
  expect(await review('double', { ...chosen, employers: [rogueBiz] })).toMatchObject({ verified: false, detail: null });

  const bothKey = await issue('double', all);
  const oneKey = await issue('double', chosen);
  expect((await verify(oneKey)).payload).not.toMatch(/Kova/);
  await admin.reviewEmployer('staff@obiba.test', kova, false, 'Business could not be confirmed');
  expect((await verify(bothKey)).state).toBe('REVOKED');
  expect((await verify(oneKey)).state).toBe('VALID');
  await admin.reviewEmployer('staff@obiba.test', kova, true, 'Confirmed again after new papers');
});

test('changed, forged and moved credentials are refused', async () => {
  const a = await issue('steady', input('SALARY_CONSECUTIVE', 3));
  const b = await issue('gappy', input('SALARY_MOST_MONTHS', 6));
  const hash = (k: string) => require('node:crypto').createHash('sha256').update(k).digest();
  await expect(live("update ops.financial_proofs set payload = replace(payload, '3 consecutive', '9 consecutive') where link_hash = $1", [hash(a)])).rejects.toThrow('cannot change');
  await expect(live('delete from ops.financial_proofs where link_hash = $1', [hash(a)])).rejects.toThrow('permanent');
  const [row] = await live('select * from ops.financial_proofs where link_hash = $1', [hash(a)]);
  await live('alter table ops.financial_proofs disable trigger financial_proofs_frozen');
  try {
    await live("update ops.financial_proofs set payload = replace(payload, '3 consecutive', '9 consecutive') where link_hash = $1", [hash(a)]);
    expect(await verify(a)).toEqual({ state: 'NOT_FOUND', payload: null, signature: null, publicKey: null });
    await live('update ops.financial_proofs set payload = $2, signature = $3 where link_hash = $1', [hash(b), row.payload, row.signature]);
    expect(await verify(b)).toMatchObject({ state: 'NOT_FOUND' });
    await live("update ops.financial_proofs set payload = $2, expires_at = expires_at + interval '20 days' where link_hash = $1", [hash(a), row.payload]);
    expect(await verify(a)).toMatchObject({ state: 'NOT_FOUND' });
    await live('update ops.financial_proofs set expires_at = $2 where link_hash = $1', [hash(a), row.expires_at]);
    expect(await verify(a)).toMatchObject({ state: 'VALID' });
  } finally {
    await live('alter table ops.financial_proofs enable trigger financial_proofs_frozen');
  }
});

test('revoked and expired links stop on the server while the signature is still good', async () => {
  const key = await issue('steady', input('SALARY_RECENT', null, null, 'City Bank', 7));
  const before = await verify(key);
  expect(before.state).toBe('VALID');
  const proof = (await list('steady')).find((p: any) => p.preparedFor === 'City Bank');
  expect((await gql(REVOKE, { proofId: proof.proofId }, 'stranger')).code).toBe('NOT_FOUND');
  expect((await verify(key)).state).toBe('VALID');
  expect((await gql(REVOKE, { proofId: proof.proofId }, 'steady')).data.revokeFinancialProof).toBe(true);
  expect(await verify(key)).toEqual({ state: 'REVOKED', payload: null, signature: null, publicKey: null });
  expect((await list('steady')).find((p: any) => p.proofId === proof.proofId).state).toBe('REVOKED');

  const old = await issue('steady', input('SALARY_RECENT', null, null, 'Old Bank', 7));
  const shifted = (await list('steady')).find((p: any) => p.preparedFor === 'Old Bank').proofId;
  await live('alter table ops.financial_proofs disable trigger financial_proofs_frozen');
  const [r] = await live('select payload from ops.financial_proofs where proof_id = $1', [shifted]);
  const past = { ...JSON.parse(r.payload), issuedAt: new Date(Date.now() - 8 * 86_400_000).toISOString(), expiresAt: new Date(Date.now() - 86_400_000).toISOString() };
  const { CredentialIssuer } = await import('../src/modules/financial-proofs/credential');
  const signed = await env.app.get(CredentialIssuer).sign(past);
  await live('update ops.financial_proofs set payload = $2, signature = $3, issued_at = $4, expires_at = $5 where proof_id = $1', [shifted, signed.payload, signed.signature, past.issuedAt, past.expiresAt]);
  await live('alter table ops.financial_proofs enable trigger financial_proofs_frozen');
  expect(await verify(old)).toEqual({ state: 'EXPIRED', payload: null, signature: null, publicKey: null });
});

test('issuing needs an unchanged review and a fresh sign-in or a passkey', async () => {
  const i = input('SALARY_CONSECUTIVE', 6);
  const r = await review('steady', i);
  expect((await gql(ISSUE, { input: { ...i, preparedFor: 'Someone Else' }, reviewHash: r.reviewHash }, 'steady')).code).toBe('CONFLICT');
  expect((await gql(ISSUE, { input: i, reviewHash: r.reviewHash }, 'gappy')).code).toBe('CONFLICT');
  expect((await gql(ISSUE, { input: i, reviewHash: r.reviewHash }, 'steady', { authTime: now() - 7200 })).code).toBe('STEP_UP_REQUIRED');
  expect((await gql(ISSUE, { input: i, reviewHash: r.reviewHash }, null)).code).toBe('UNAUTHENTICATED');

  const auth = new SoftAuthenticator(ORIGIN, 'app.obiba.test');
  const device = KeyPair.fromRandom('ed25519').getPublicKey().toString();
  await live("insert into identity.devices(uid, public_key, status, kind) values ($1, $2, 'active', 'passkey')", [uid('steady'), device]);
  await live(`insert into identity.passkeys(uid, credential_id, public_key, device_public_key, wrapped_key, wrap_iv, prf_salt, status) values ($1, $2, $3, $4, $5, $6, $7, 'active')`,
    [uid('steady'), auth.id, (auth as unknown as { cose: Buffer }).cose.toString('base64url'), device, randomBytes(48).toString('base64'), randomBytes(12).toString('base64'), randomBytes(32).toString('base64url')]);
  expect((await gql(ISSUE, { input: i, reviewHash: r.reviewHash }, 'steady')).code).toBe('FORBIDDEN');
  const BEGIN = 'mutation($h: String!) { beginFinancialProofApproval(reviewHash: $h) { optionsJson } }';
  const options = async (h: string) => JSON.parse((await gql(BEGIN, { h }, 'steady')).data.beginFinancialProofApproval.optionsJson);
  expect((await gql(ISSUE, { input: i, reviewHash: r.reviewHash, approvalJson: auth.assert(await options('0'.repeat(64))) }, 'steady')).code).toBe('PASSKEY_REJECTED');
  const approval = auth.assert(await options(r.reviewHash));
  expect((await gql(ISSUE, { input: i, reviewHash: r.reviewHash, approvalJson: approval }, 'steady')).code).toBeUndefined();
  expect((await gql(ISSUE, { input: i, reviewHash: r.reviewHash, approvalJson: approval }, 'steady')).code).toBeTruthy();
  await live("update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now() where uid = $1", [uid('steady')]);
});

test('withdrawing an employer or reversing a payment ends proofs that relied on it', async () => {
  const key = await issue('gappy', input('SALARY_RECENT', null));
  const [e] = await live('select e.payout_id, p.settle_journal_id from ops.financial_proof_evidence e join ops.payroll_payouts p using (payout_id) join ops.financial_proofs f using (proof_id) where f.uid = $1 order by f.issued_at desc limit 1', [uid('gappy')]);
  await live('update ops.payroll_payouts set refund_journal_id = settle_journal_id where payout_id = $1', [e.payout_id]);
  expect((await verify(key)).state).toBe('REVOKED');
  await live('update ops.payroll_payouts set refund_journal_id = null where payout_id = $1', [e.payout_id]);
  expect((await verify(key)).state).toBe('VALID');
  await live("update ops.businesses set name = 'Renamed Ltd' where business_id = $1", [kova]);
  expect((await verify(key)).state).toBe('REVOKED');
  await live("update ops.businesses set name = 'Kova Audio' where business_id = $1", [kova]);
  await admin.reviewEmployer('staff@obiba.test', kova, false, 'Business could not be confirmed');
  expect(await verify(key)).toEqual({ state: 'REVOKED', payload: null, signature: null, publicKey: null });
  expect((await list('gappy'))[0].state).toBe('WITHDRAWN');
  await admin.reviewEmployer('staff@obiba.test', kova, true, 'Confirmed again after new papers');
});

test('links cannot be guessed, listed or read by another role', async () => {
  for (const key of ['', 'short', 'x'.repeat(43), "' or 1=1 --"]) expect(await verify(key)).toMatchObject({ state: 'NOT_FOUND', payload: null });
  expect((await gql(LIST, {}, null)).code).toBe('UNAUTHENTICATED');
  expect(await list('stranger')).toEqual([]);
  const app = new Pool({ connectionString: `postgres://app_user:app@${dbs.container.getHost()}:${dbs.container.getPort()}/obiba` });
  try {
    for (const table of ['financial_proofs', 'financial_proof_evidence', 'financial_proof_events', 'employer_reviews', 'business_controllers']) await expect(app.query(`select * from ops.${table}`)).rejects.toThrow('permission denied');
    await expect(app.query("select ops.review_employer($1, 'VERIFIED', 'made up by the app', 'x@y.z')", [kova])).rejects.toThrow('permission denied');
    await expect(app.query("select * from ops.salary_evidence_for($1, '{}')", [uid('steady')])).rejects.toThrow('permission denied');
  } finally {
    await app.end();
  }
  const codes: (string | undefined)[] = [];
  for (let n = 0; n < 32; n += 1) codes.push((await gql(VERIFY, { key: randomBytes(32).toString('base64url') }, null, { ip: '10.7.7.7' })).code);
  expect(codes.slice(0, 30).every((x) => x === undefined)).toBe(true);
  expect(codes.slice(30)).toEqual(['RATE_LIMITED', 'RATE_LIMITED']);
});

test('logs and audit records carry no link keys, amounts or employers', async () => {
  const text = env.logs.join('') + JSON.stringify(await live("select * from audit.log where action like 'financial_proof%'"));
  expect(text).toContain('financial_proof.issued');
  for (const secret of ['Kova', '/verify/#', '12000000', '1,000 USDC', 'Accra Homes']) expect(text).not.toContain(secret);
});

