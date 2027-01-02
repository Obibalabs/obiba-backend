import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { startDb, type Harness } from '../../../packages/db/test/harness';
import { AdminModule } from '../src/app';
import type { StaffRole } from '../src/config';
import { FeesService } from '../src/fees';
import { IapVerifier } from '../src/iap';

class FakeIap extends IapVerifier {
  async verify(assertion: string | undefined): Promise<string> {
    if (!assertion?.startsWith('iap:')) throw new Error('bad');
    return assertion.slice(4);
  }
}
let db: Harness;
let app: INestApplication;
const staff = new Map<string, StaffRole>([['ops@obiba.test', 'operator'], ['boss@obiba.test', 'admin'], ['second@obiba.test', 'admin']]);
const call = (method: 'get' | 'post', path: string, who: string | null, body: object = {}) => {
  const r = request(app.getHttpServer())[method](`/v1/ops/fees${path}`);
  if (who) void r.set('x-goog-iap-jwt-assertion', `iap:${who}@obiba.test`);
  return method === 'post' ? r.send(body) : r;
};

beforeAll(async () => {
  db = await startDb();
  const ref = await Test.createTestingModule({ imports: [AdminModule.create({} as never, new FakeIap(), staff, {} as never, { devStaff: null }, undefined, undefined, new FeesService(db.as.ops))] }).compile();
  app = ref.createNestApplication();
  await app.init();
});
afterAll(async () => {
  await app?.close();
  await db?.stop();
});

const change = { kind: 'WITHDRAWAL', bps: 50, reason: 'Promotion' };

it('lets only admins ask for a fee change, within the limits', async () => {
  expect((await call('get', '', null)).status).toBe(403);
  expect((await call('post', '/changes', null, change)).status).toBe(403);
  expect((await call('post', '/changes', 'ops', change)).status).toBe(403);
  for (const bad of [{ ...change, bps: 301 }, { ...change, bps: -1 }, { ...change, bps: 1.5 }, { ...change, bps: '50' }, { ...change, kind: 'DEPOSIT' }, { ...change, kind: 'EARN_ON' }, { ...change, kind: 'BUSINESS_COLLECTION', bps: 101 }, { ...change, reason: '' }]) {
    expect((await call('post', '/changes', 'boss', bad)).status).toBe(400);
  }
  expect((await call('post', '/changes', 'boss', { ...change, bps: 100 })).status).toBe(409);
});

it('applies a change only after a second admin approves it, and records both', async () => {
  const made = await call('post', '/changes', 'boss', change);
  expect(made.status).toBe(201);
  expect((await call('post', '/changes', 'second', { ...change, bps: 70 })).status).toBe(409);
  expect((await call('post', `/changes/${made.body.id}/approve`, 'boss')).status).toBe(403);
  expect((await call('post', `/changes/${made.body.id}/approve`, 'ops')).status).toBe(403);
  expect((await call('get', '', 'ops')).body.policies.find((p: { kind: string }) => p.kind === 'WITHDRAWAL').bps).toBe(100);
  expect((await call('post', `/changes/${made.body.id}/approve`, 'second')).status).toBe(200);
  expect((await call('post', `/changes/${made.body.id}/approve`, 'second')).status).toBe(409);
  const view = (await call('get', '', 'ops')).body;
  expect(view.policies.find((p: { kind: string }) => p.kind === 'WITHDRAWAL')).toMatchObject({ bps: 50, approvedBy: 'second@obiba.test' });
  expect(view.changes[0]).toMatchObject({ state: 'APPROVED', proposedBy: 'boss@obiba.test', decidedBy: 'second@obiba.test' });
  const log = (await db.admin.query("select actor, action, outcome from audit.log where action like 'fee.%' order by id")).rows;
  expect(log).toEqual([
    { actor: 'staff:boss@obiba.test', action: 'fee.propose', outcome: 'ALLOWED' },
    { actor: 'staff:boss@obiba.test', action: 'fee.approve', outcome: 'DENIED' },
    { actor: 'staff:second@obiba.test', action: 'fee.approve', outcome: 'ALLOWED' },
  ]);
  expect((await call('post', '/changes/not-an-id/approve', 'second')).status).toBe(404);
});
