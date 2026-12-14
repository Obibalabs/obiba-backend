import { createHash } from 'node:crypto';
import { Keypair, StrKey, nativeToScVal } from '@stellar/stellar-sdk';
import { authBy } from './auth';
import { MemorySink } from '../src/alerts';
import { buildYoga } from '../src/business/api';
import { HANDOFF_DEFAULTS, EmailHandoff } from '../src/business/handoff';
import { FirebaseVerifier, PgLiveDirectory, type FirebaseAuthLike } from '../src/business/identity';
import { NO_PROVER, Payroll } from '../src/business/payroll';
import { TEAM_DEFAULTS, Team } from '../src/business/team';
import { DEFAULT_OPTIONS, Relayer } from '../src/relayer';
import { RpcPool } from '../src/rpc';
import { FakeChain, FakeFactory, FakeRpc } from './fakes';
import { startTwoDatabases, type TwoDatabases } from './live-db';
import { canonicalBusiness } from './canonical';

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 1));
const [ADMIN, MAKER, VIEWER, AMA] = ['uid-a-admin', 'uid-a-maker', 'uid-a-viewer', 'uid-a-ama'];
const now = () => 1_800_000_000;
const AMA_ACCOUNT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();

const TOKENS: Record<string, { uid: string; email: string; email_verified: boolean }> = {
  admin: { uid: ADMIN, email: 'aabena@example.com', email_verified: true },
  maker: { uid: MAKER, email: 'akwame@example.com', email_verified: true },
  viewer: { uid: VIEWER, email: 'avida@example.com', email_verified: true },
  ama: { uid: AMA, email: 'ama.api@example.com', email_verified: true },
};
const checked: boolean[] = [];
const auth: FirebaseAuthLike = {
  async verifyIdToken(token, checkRevoked) {
    checked.push(checkRevoked);
    const t = TOKENS[token];
    if (!t) throw new Error('bad');
    return { ...t, auth_time: 1 };
  },
};

const OPS: Record<string, string> = {
  drafts: 'query($b: ID!) { payrollDrafts(businessId: $b) { id payDate lines { employeeId amount } version } }',
  draftSave: 'mutation($b: ID!,$lines:[PayrollDraftLineInput!]!,$draft:PayrollDraftRevision) { savePayrollDraft(businessId:$b,payDate:"2030-01-01",lines:$lines,draft:$draft) }',
  draftRemove: 'mutation($b: ID!,$draft:PayrollDraftRevision!) { discardPayrollDraft(businessId:$b,draft:$draft) }',
  draftPrepare: 'mutation($b: ID!, $draft:PayrollDraftRevision!) { preparePayroll(businessId:$b,period:"2030-01-01",draft:$draft) { runId } }',
  employeeDetails: 'mutation($b: ID!,$id:ID!) { editEmployeeDetails(businessId:$b,employeeId:$id,department:"Engineering",payrollId:"ENG-1") }',
  terms0: 'query($b: ID!) { payrollTerms(businessId: $b) { privacy } }',
  provision: 'mutation($b: ID!) { provisionBusiness(businessId: $b) }',
  invite: 'mutation($b: ID!, $n: String!, $e: String!) { inviteEmployee(businessId: $b, name: $n, email: $e) { employeeId } }',
  invitePhone: 'mutation($b: ID!, $n: String!, $p: String!) { inviteEmployee(businessId: $b, name: $n, phone: $p) { employeeId } }',
  accept: 'mutation($t: String!) { acceptInvitation(token: $t) { status businessName payoutReady } }',
  team: 'query($b: ID!) { team(businessId: $b) { name state handle payoutReady } }',
  audit: 'query($b: ID!) { auditLog(businessId: $b) { action } }',
  terms: 'query($b: ID!) { payrollTerms(businessId: $b) { privacy route asset decimals maxUnits treasuryReady timezone today } }',
  teamPay: 'query($b: ID!) { team(businessId: $b) { name payoutReady pay } }',
  relay: 'mutation($o: String!, $c: String!, $f: String!, $a: [String!]!, $s: [String!]!) { relay(operationId: $o, contract: $c, fn: $f, args: $a, auth: $s) { operationId } }',
};
const hashOf = (q: string) => createHash('sha256').update(q).digest('hex');
const operations = new Map(Object.values(OPS).map((q) => [hashOf(q), q]));

let dbs: TwoDatabases;
let yoga: ReturnType<typeof buildYoga>;
let handoff: EmailHandoff;

async function call(token: string | null, op: keyof typeof OPS | { query: string }, variables: Record<string, unknown> = {}) {
  const body = typeof op === 'string' ? { extensions: { persistedQuery: { version: 1, sha256Hash: hashOf(OPS[op]!) } }, variables } : { query: op.query, variables };
  const res = await yoga.fetch('http://confidential.local/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { data?: any; errors?: Array<{ message: string; extensions?: { code?: string } }> } };
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  let n = 0;
  for (const [uid, name, handle, email] of [[ADMIN, 'Abena Admin', 'aabena', 'aabena@example.com'], [MAKER, 'Kwame Maker', 'akwame', 'akwame@example.com'], [VIEWER, 'Vida Viewer', 'avida', 'avida@example.com'], [AMA, 'Ama Mensah', 'aama', 'stale@example.com']]) {
    await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, $2, $3, $4, $5)', [uid, name, handle, email, `+23326${String(++n).padStart(7, '0')}`]);
  }
  const live = new PgLiveDirectory(dbs.bridge);
  let issued = 0;
  const team = new Team(dbs.confidential, live, { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.obibajk.com', token: () => String.fromCharCode(65 + issued++).repeat(43) });
  const alerts = new MemorySink();
  const relayer = new Relayer(dbs.confidential, new RpcPool([new FakeRpc('a', new FakeChain())]), new FakeFactory(), alerts, {
    ...DEFAULT_OPTIONS, owner: 'w', source: Keypair.random().publicKey(), feeFloor: 0n, now, allow: { [TOKEN]: ['merge', 'confidential_transfer_batch'] }, quotaPerHour: { user: 30, business: 100 },
  });
  const payroll = new Payroll(team, relayer, NO_PROVER, alerts, { now, token: TOKEN, batchSize: 8, maxUnits: 10n ** 12n });
  handoff = new EmailHandoff(dbs.confidential, live, alerts, { ...HANDOFF_DEFAULTS, now });
  yoga = buildYoga({ verifier: new FirebaseVerifier(auth), team, payroll, relayer, operations, allowArbitraryOperations: false });
}, 240_000);

afterAll(async () => {
  await dbs.stop();
});

test('requests without a valid Firebase token are refused, and revocation is always checked', async () => {
  const b = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Signed In Ltd');
  const none = await call(null, 'terms0', { b });
  expect(none.body.errors?.[0]).toMatchObject({ message: 'Sign in again', extensions: { code: 'UNAUTHENTICATED' } });
  const bad = await call('forged', 'terms0', { b });
  expect(bad.body.errors?.[0]?.message).toBe('Sign in again');
  await call('admin', 'terms0', { b });
  expect(checked.every(Boolean)).toBe(true);
});

test('only persisted operations run', async () => {
  const res = await call('admin', { query: 'mutation { provisionBusiness(businessId: "aaaaaaaaaaaaaaaaaaaaaaaa") }' });
  expect(res.body.errors?.[0]?.message).toMatch(/PersistedQueryOnly|persisted/i);
});

test('a business is run through the API with roles enforced on the server', async () => {
  const b = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Kova Audio', [[MAKER, 'payroll_maker'], [VIEWER, 'viewer']]);
  expect((await call('admin', 'provision', { b })).body.data.provisionBusiness).toBe(true);
  expect((await call('admin', 'provision', { b })).body.data.provisionBusiness).toBe(true);
  expect((await call('ama', 'provision', { b })).body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  expect((await call('admin', 'provision', { b: 'not-a-business' })).body.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
  expect((await dbs.confidential.query('select count(*)::int as n from businesses where canonical_id = $1', [b])).rows[0].n).toBe(1);
  const denied = await call('viewer', 'invite', { b, n: 'Ama', e: 'ama.api@example.com' });
  expect(denied.body.errors?.[0]).toMatchObject({ message: 'You do not have permission to do this', extensions: { code: 'FORBIDDEN' } });
  const invited = await call('maker', 'invite', { b, n: 'Ama Mensah', e: 'ama.api@example.com' });
  expect(invited.body.data.inviteEmployee.employeeId).toMatch(/^[0-9a-f-]{36}$/);
  expect((await call('maker', 'invitePhone', { b, n: 'Kofi', p: '0200000002' })).body.errors?.[0]?.message).toMatch(/phone/);
  const accepted = await call('ama', 'accept', { t: 'A'.repeat(43) });
  expect(accepted.body.data.acceptInvitation).toEqual({ status: 'LINKED', businessName: 'Kova Audio', payoutReady: false });
  expect((await call('viewer', 'team', { b })).body.data.team).toEqual([{ name: 'Ama Mensah', state: 'linked', handle: 'aama', payoutReady: false }]);
  expect((await call('viewer', 'audit', { b })).body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  expect((await call('ama', 'team', { b })).body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  expect((await call('admin', 'audit', { b })).body.data.auditLog.map((x: { action: string }) => x.action)).toEqual(expect.arrayContaining(['employee.linked', 'denied:employees.invite', 'denied:audit.view']));
  expect((await handoff.drain()).handedOff).toBeGreaterThan(0);
});

test('users cannot relay payroll batches or reach internals through error messages', async () => {
  const arg = nativeToScVal(1, { type: 'u32' }).toXDR('base64');
  const signed = authBy(AMA_ACCOUNT, TOKEN, 'merge');
  const batch = await call('ama', 'relay', { o: 'op-user-batch-1', c: TOKEN, f: 'confidential_transfer_batch', a: [arg], s: [signed] });
  expect(batch.body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  const other = await call('ama', 'relay', { o: 'op-user-upgrade-1', c: TOKEN, f: 'upgrade', a: [arg], s: [signed] });
  expect(other.body.errors?.[0]).toMatchObject({ message: 'This request cannot be sent', extensions: { code: 'RELAY_REJECTED' } });
  const garbage = await call('ama', 'relay', { o: 'op-user-merge-0', c: TOKEN, f: 'merge', a: ['a'], s: ['b'] });
  expect(garbage.body.errors?.[0]?.extensions?.code).toBe('RELAY_REJECTED');
  const ok = await call('ama', 'relay', { o: 'op-user-merge-1', c: TOKEN, f: 'merge', a: [arg], s: [signed] });
  expect(ok.body.data.relay.operationId).toBe('u-op-user-merge-1');
  const row = await dbs.confidential.query('select caller_kind, caller_id from relay_jobs where operation_id = $1', ['u-op-user-merge-1']);
  expect(row.rows[0]).toEqual({ caller_kind: 'user', caller_id: AMA });
  const crash = await call('ama', 'team', { b: 'not-a-uuid' });
  expect(crash.body.errors?.[0]?.message).toBe('Not found');
});

test('payroll terms and pay visibility come from the backend', async () => {
  const b = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Pay Terms Ltd', [[MAKER, 'payroll_maker'], [VIEWER, 'viewer']]);
  expect((await call('admin', 'terms', { b })).body.data.payrollTerms).toEqual({ privacy: 'confidential', route: 'stellar_confidential', asset: 'USDC', decimals: 7, maxUnits: '1000000000000', treasuryReady: false, timezone: 'Africa/Accra', today: '2027-01-15' });
  expect((await call('ama', 'terms', { b })).body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  const internal = (await dbs.confidential.query('select id from businesses where canonical_id = $1', [b])).rows[0].id;
  const employee = '00000000-0000-4000-8000-000000000001';
  await dbs.confidential.query("insert into employees (id, business_id, name, contact_kind, contact, state, created_by, created_at) values ($1, $2, 'Esi Owusu', 'email', 'esi.terms@example.com', 'invited', $3, now())", [employee, internal, MAKER]);
  await dbs.confidential.query("insert into compensation (business_id, employee_id, units, currency, set_by, set_at) values ($1, $2, 5000000, 'USDC', $3, now())", [internal, employee, MAKER]);
  expect((await call('maker', 'teamPay', { b })).body.data.team).toEqual([{ name: 'Esi Owusu', payoutReady: false, pay: '5000000' }]);
  expect((await call('viewer', 'teamPay', { b })).body.data.team).toEqual([{ name: 'Esi Owusu', payoutReady: false, pay: null }]);
  expect((await call('admin', 'teamPay', { b })).body.data.team[0].pay).toBe('5000000');
});

test('browsers may call the API only from the app origin', async () => {
  const team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.obibajk.com' });
  const relayer = new Relayer(dbs.confidential, new RpcPool([new FakeRpc('a', new FakeChain())]), new FakeFactory(), new MemorySink(), { ...DEFAULT_OPTIONS, owner: 'w', source: Keypair.random().publicKey(), feeFloor: 0n, now, allow: {}, quotaPerHour: { user: 1, business: 1 } });
  const payroll = new Payroll(team, relayer, NO_PROVER, new MemorySink(), { now, token: TOKEN, batchSize: 8, maxUnits: 1n });
  const web = buildYoga({ verifier: new FirebaseVerifier(auth), team, payroll, relayer, operations, allowArbitraryOperations: false, appOrigin: 'https://app.obibajk.com' });
  const preflight = (origin: string) => web.fetch('http://confidential.local/graphql', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,authorization' } });
  expect((await preflight('https://app.obibajk.com')).headers.get('access-control-allow-origin')).toBe('https://app.obibajk.com');
  expect((await preflight('https://evil.example')).headers.get('access-control-allow-origin')).not.toBe('https://evil.example');
  const closed = await yoga.fetch('http://confidential.local/graphql', { method: 'OPTIONS', headers: { origin: 'https://app.obibajk.com', 'access-control-request-method': 'POST' } });
  expect(closed.headers.get('access-control-allow-origin')).toBeNull();
});

test('drafts are private to a maker and versioned independently from payroll approvals', async () => {
  const b = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Drafts Ltd', [[MAKER, 'payroll_maker'], [VIEWER, 'viewer']]);
  const { body } = await call('maker', 'draftSave', { b, lines: [] });
  const id = body.data.savePayrollDraft;
  const draft = { id, version: 1 };
  expect((await call('maker', 'drafts', { b })).body.data.payrollDrafts).toEqual([{ ...draft, payDate: '2030-01-01', lines: [] }]);
  expect((await call('admin', 'drafts', { b })).body.data.payrollDrafts).toEqual([]);
  expect((await call('viewer', 'drafts', { b })).body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  expect((await call('admin', 'draftRemove', { b, draft })).body.errors?.[0]?.extensions?.code).toBe('STALE_REVIEW');
  expect((await call('maker', 'draftPrepare', { b, draft })).body.errors?.[0]?.extensions?.code).toBe('NO_TREASURY');
  expect((await call('maker', 'draftSave', { b, lines: [], draft })).body.data.savePayrollDraft).toBe(id);
  expect((await call('maker', 'draftRemove', { b, draft })).body.errors?.[0]?.extensions?.code).toBe('STALE_REVIEW');
  expect((await call('maker', 'draftRemove', { b, draft: { id, version: 2 } })).body.data.discardPayrollDraft).toBe(true);
});

test('employee metadata updates require directory permissions and a matching business', async () => {
  const b = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'People Ltd', [[MAKER, 'payroll_maker'], [VIEWER, 'viewer']]);
  const other = await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Other People Ltd');
  const { body } = await call('maker', 'invite', { b, n: 'Akua', e: 'akua.people@example.com' });
  const id = body.data.inviteEmployee.employeeId;
  expect((await call('viewer', 'employeeDetails', { b, id })).body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  expect((await call('admin', 'employeeDetails', { b: other, id })).body.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
  expect((await call('maker', 'employeeDetails', { b, id })).body.data.editEmployeeDetails).toBe(true);
  expect((await dbs.confidential.query('SELECT department, payroll_id FROM employees WHERE id=$1', [id])).rows[0]).toEqual({ department: 'Engineering', payroll_id: 'ENG-1' });
});
