import request from 'supertest';
import { fundWallet, seedUser, startApp, startInfra, token, type TestEnv } from './setup';
import type { Harness } from '../../../packages/db/test/harness';
import type { StartedTestContainer } from 'testcontainers';

jest.setTimeout(180_000);

let db: Harness;
let redis: StartedTestContainer;
let env: TestEnv;
let n = 0;

const gql = (query: string, variables: Record<string, unknown>, uid: string) =>
  request(env.app.getHttpServer()).post('/graphql').set('content-type', 'application/json').set('authorization', token(uid)).send({ query, variables });
const code = (res: request.Response) => res.body?.errors?.[0]?.extensions?.code;
const field = (res: request.Response) => res.body?.errors?.[0]?.extensions?.field;

const CREATE = 'mutation($i: CreateMoneyRequestInput!) { createMoneyRequest(input: $i) { requestId permission status direction counterpartyName } }';
const RESPOND = 'mutation($r: String!, $d: String!) { respondToMoneyRequest(requestId: $r, decision: $d) { requestId permission status } }';
const LIST = 'query { moneyRequests(first: 50) { requestId direction permission status counterpartyName counterpartyHandle } }';
const PREPARE = 'mutation($i: PrepareTransferInput!) { prepareTransfer(input: $i) { opId amount receiver } }';
const DECLINE = 'mutation($r: String!) { declineMoneyRequest(requestId: $r) }';
const CONTACTS = 'query { requestContacts { id kind name handle } }';

async function person(tag: string): Promise<{ uid: string; handle: string; account: string }> {
  const i = String(++n).padStart(3, '0');
  const uid = `uid-mr-${tag}-${i}`;
  const handle = `mr${tag}${i}`;
  const account = `u-mr${tag.slice(0, 4)}${i}`.padEnd(12, '0').slice(0, 12) + '.obibajk.near';
  await seedUser(db, uid, { account, handle });
  await fundWallet(db, account, 100_000_000n, `evt:mr-fund-${uid}`);
  return { uid, handle, account };
}

const ask = (from: string, to: string, amount = '1', note: string | null = null) => gql(CREATE, { i: { toHandle: to, amount, note } }, from);

beforeAll(async () => {
  ({ db, redis } = await startInfra());
  env = await startApp(db, redis);
});

afterAll(async () => {
  await env?.close();
  await redis?.stop();
  await db?.stop();
});

describe('first requests need permission, and permission never pays', () => {
  it('creates a request that asks for permission and emails the payer as a first request', async () => {
    const a = await person('ama');
    const b = await person('kofi');
    const res = await ask(a.uid, b.handle, '2.5', 'School fees');
    expect(res.body.data.createMoneyRequest).toMatchObject({ permission: 'ASKING', status: 'PENDING', direction: 'OUT' });
    const id = res.body.data.createMoneyRequest.requestId;
    const seen = (await gql(LIST, {}, b.uid)).body.data.moneyRequests.find((r: { requestId: string }) => r.requestId === id);
    expect(seen).toMatchObject({ direction: 'IN', permission: 'ASKING', counterpartyName: `User ${a.uid}`, counterpartyHandle: a.handle });
    const mail = await db.admin.query("select payload from infra.outbox where topic = 'notify.email' and payload->>'dedupe' = $1", [`money-request:${id}:requested`]);
    expect(mail.rows[0].payload).toMatchObject({ uid: b.uid, kind: 'MONEY_REQUESTED', data: { firstTime: true, units: '2500000', note: 'School fees' } });
  });

  it('refuses to pay or decline a request that is still asking for permission', async () => {
    const a = await person('pay');
    const b = await person('payer');
    const id = (await ask(a.uid, b.handle)).body.data.createMoneyRequest.requestId;
    const pay = await gql(PREPARE, { i: { amount: '1', toAccount: a.account, requestId: id } }, b.uid);
    expect(code(pay)).toBe('CONFLICT');
    expect(code(await gql(DECLINE, { r: id }, b.uid))).toBe('CONFLICT');
  });

  it('only the payer can answer, and only with a known decision', async () => {
    const a = await person('ans');
    const b = await person('ansb');
    const id = (await ask(a.uid, b.handle)).body.data.createMoneyRequest.requestId;
    expect(code(await gql(RESPOND, { r: id, d: 'ALLOW' }, a.uid))).toBe('NOT_FOUND');
    expect(code(await gql(RESPOND, { r: id, d: 'PAY' }, b.uid))).toBe('BAD_INPUT');
  });

  it('Allow Once opens this request for payment and nothing else', async () => {
    const a = await person('once');
    const b = await person('onceb');
    const id = (await ask(a.uid, b.handle)).body.data.createMoneyRequest.requestId;
    expect((await gql(RESPOND, { r: id, d: 'ALLOW_ONCE' }, b.uid)).body.data.respondToMoneyRequest).toMatchObject({ permission: 'ALLOWED_ONCE', status: 'PENDING' });
    const pay = await gql(PREPARE, { i: { amount: '1', toAccount: a.account, requestId: id } }, b.uid);
    expect(pay.body.data.prepareTransfer).toMatchObject({ amount: '1000000', receiver: a.account });
    expect(code(await gql(PREPARE, { i: { amount: '2', toAccount: a.account, requestId: id } }, b.uid))).toBe('BAD_INPUT');
    expect((await ask(a.uid, b.handle)).body.data.createMoneyRequest.permission).toBe('ASKING');
  });

  it('Allow & Review lets both people request freely until either revokes', async () => {
    const a = await person('rev');
    const b = await person('revb');
    const id = (await ask(a.uid, b.handle)).body.data.createMoneyRequest.requestId;
    expect((await gql(RESPOND, { r: id, d: 'ALLOW' }, b.uid)).body.data.respondToMoneyRequest.permission).toBe('ALLOWED');
    expect((await ask(a.uid, b.handle)).body.data.createMoneyRequest.permission).toBe('NOT_NEEDED');
    expect((await ask(b.uid, a.handle)).body.data.createMoneyRequest.permission).toBe('NOT_NEEDED');
    const contacts = (await gql(CONTACTS, {}, a.uid)).body.data.requestContacts;
    expect(contacts).toEqual([expect.objectContaining({ kind: 'ALLOWED', handle: b.handle })]);
    const revoke = await gql('mutation($id: String!) { revokeRequestPermission(id: $id) }', { id: contacts[0].id }, a.uid);
    expect(revoke.body.data.revokeRequestPermission).toBe(true);
    expect((await ask(b.uid, a.handle)).body.data.createMoneyRequest.permission).toBe('ASKING');
  });
});

describe('blocking and abuse limits through the API', () => {
  it('Block stops further requests, and unblocking does not restore permission', async () => {
    const a = await person('blk');
    const b = await person('blkb');
    const id = (await ask(a.uid, b.handle)).body.data.createMoneyRequest.requestId;
    expect((await gql(RESPOND, { r: id, d: 'BLOCK' }, b.uid)).body.data.respondToMoneyRequest.status).toBe('DECLINED');
    const again = await ask(a.uid, b.handle);
    expect(code(again)).toBe('FORBIDDEN');
    expect(field(again)).toBe('toHandle');
    const mine = (await gql(LIST, {}, a.uid)).body.data.moneyRequests.find((r: { requestId: string }) => r.requestId === id);
    expect(mine.permission).toBe('NOT_ACCEPTED');
    const [blocked] = (await gql(CONTACTS, {}, b.uid)).body.data.requestContacts;
    expect(blocked.kind).toBe('BLOCKED');
    expect((await gql('mutation($id: String!) { unblockRequester(id: $id) }', { id: blocked.id }, b.uid)).body.data.unblockRequester).toBe(true);
    expect(code(await ask(a.uid, b.handle))).toBe('FORBIDDEN');
  });

  it('limits first requests to 5 a day', async () => {
    const a = await person('cap');
    const targets = [];
    for (let i = 0; i < 6; i++) targets.push(await person(`capt${i}`));
    for (const t of targets.slice(0, 5)) expect((await ask(a.uid, t.handle)).body.data.createMoneyRequest.permission).toBe('ASKING');
    const sixth = await ask(a.uid, targets[5]!.handle);
    expect(code(sixth)).toBe('RATE_LIMITED');
    expect(field(sixth)).toBe('toHandle');
  });

  it('refuses a second first request to the same person while one is pending', async () => {
    const a = await person('dup');
    const b = await person('dupb');
    await ask(a.uid, b.handle);
    expect(code(await ask(a.uid, b.handle))).toBe('CONFLICT');
  });

  it('refuses links and phone numbers in notes', async () => {
    const a = await person('lure');
    const b = await person('lureb');
    expect(field(await ask(a.uid, b.handle, '1', 'call 024 123 4567'))).toBe('note');
    expect(field(await ask(a.uid, b.handle, '1', 'see bit.ly/abc'))).toBe('note');
  });

  it('cannot answer or list someone else’s requests', async () => {
    const a = await person('own');
    const b = await person('ownb');
    const x = await person('ownx');
    const id = (await ask(a.uid, b.handle)).body.data.createMoneyRequest.requestId;
    expect(code(await gql(RESPOND, { r: id, d: 'ALLOW' }, x.uid))).toBe('NOT_FOUND');
    expect((await gql(LIST, {}, x.uid)).body.data.moneyRequests).toEqual([]);
  });
});

describe('the requester can say how to be paid', () => {
  const SPLIT = 'mutation($i: CreateMoneyRequestInput!) { createMoneyRequest(input: $i) { requestId privacy } }';
  const APPROVE = 'mutation($i: PersonalPaymentInput!) { beginPersonalPaymentApproval(input: $i) { optionsJson } }';
  const make = async (privacy?: string | null) => {
    const a = await person('prv');
    const b = await person('prvb');
    const res = await gql(SPLIT, { i: { toHandle: b.handle, amount: '1', ...(privacy === undefined ? {} : { privacy }) } }, a.uid);
    const id = res.body.data?.createMoneyRequest.requestId;
    if (id) await gql(RESPOND, { r: id, d: 'ALLOW_ONCE' }, b.uid);
    return { a, b, res, id };
  };
  const account = '00000000-0000-4000-8000-000000000001';
  const approve = (id: string, uid: string) => gql(APPROVE, { i: { sourceAccountId: account, amount: '1000000', clientRef: 'r'.repeat(20), requestId: id } }, uid);

  it('leaves the choice to the payer when nothing is said', async () => {
    const { a, b, res, id } = await make();
    expect(res.body.data.createMoneyRequest.privacy).toBeNull();
    expect((await gql(PREPARE, { i: { amount: '1', toAccount: a.account, requestId: id } }, b.uid)).body.data.prepareTransfer.amount).toBe('1000000');
    expect(field(await approve(id, b.uid))).not.toBe('privacy');
  });

  it('refuses every public way to pay a confidential request, and shows both people the choice', async () => {
    const { a, b, res, id } = await make('CONFIDENTIAL');
    expect(res.body.data.createMoneyRequest.privacy).toBe('CONFIDENTIAL');
    expect(code(await gql(PREPARE, { i: { amount: '1', toAccount: a.account, requestId: id } }, b.uid))).toBe('CONFLICT');
    const refused = await approve(id, b.uid);
    expect([code(refused), field(refused)]).toEqual(['CONFLICT', 'privacy']);
    const seen = (await gql('query { moneyRequests(first: 5) { requestId privacy } }', {}, b.uid)).body.data.moneyRequests;
    expect(seen).toEqual([{ requestId: id, privacy: 'CONFIDENTIAL' }]);
  });

  it('refuses a choice it does not know', async () => {
    expect(field((await make('SECRET')).res)).toBe('privacy');
  });
});
