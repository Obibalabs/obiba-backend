import { Pool } from 'pg';
import { EmailNotifier } from '../../../apps/worker/src/email/notifier';
import { PREVIEW_BRAND } from '../../../apps/worker/src/email/fixtures';
import { MailProviderError, ResendMailer } from '../../../apps/worker/src/mailer';
import { MemorySink } from '../src/alerts';
import { EmailHandoff, HANDOFF_DEFAULTS } from '../src/business/handoff';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { TEAM_DEFAULTS, Team } from '../src/business/team';
import { startTwoDatabases, type TwoDatabases } from './live-db';
import { canonicalBusiness } from './canonical';

const SENDER = 'Obiba <no-reply@auth.obibajk.finance>';
const REPLY_TO = 'hello@obibajk.com';
const ADMIN = 'uid-e2e-admin';
const AMA = 'uid-e2e-ama';
const now = () => 1_800_000_000;
const caller = (uid: string, email: string | null): VerifiedCaller => ({ uid, email, emailVerified: true, authTime: 0 });

interface Call { url: string; headers: Record<string, string>; body: { from: string; to: string[]; reply_to: string; subject: string; text: string; html: string; tags: Array<{ name: string; value: string }> } }

let dbs: TwoDatabases;
let worker: Pool;
let calls: Call[];
let failures: number[];
let logs: string;
let mailer: ResendMailer;
let notifier: EmailNotifier;

const fetchFake = async (url: string, init: { headers: Record<string, string>; body: string }) => {
  const status = failures.shift();
  if (status) return { ok: false, status, json: async () => ({ name: 'internal_server_error' }) };
  calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
  return { ok: true, status: 200, json: async () => ({ id: `re_${calls.length}` }) };
};

const log = { info: (o: unknown, m?: string) => { logs += JSON.stringify(o) + (m ?? ''); }, error: (o: unknown, m?: string) => { logs += JSON.stringify(o) + (m ?? ''); }, warn: () => undefined, debug: () => undefined } as unknown as ConstructorParameters<typeof EmailNotifier>[4];

async function dispatchOutbox(): Promise<Array<{ kind: string; outcome: string }>> {
  const { rows } = await dbs.liveAdmin.query("update infra.outbox set dispatched_at = now() where topic = 'notify.email' and dispatched_at is null returning id, payload");
  const out = [];
  for (const row of rows.sort((a, b) => Number(a.id) - Number(b.id))) {
    out.push({ kind: row.payload.kind, outcome: await notifier.deliver(row.payload, `outbox-${row.id}`) });
  }
  return out;
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  await dbs.liveAdmin.query("create role e2e_worker_user login password 'worker'");
  await dbs.liveAdmin.query('grant obiba_worker to e2e_worker_user');
  const uri = new URL(dbs.container.getConnectionUri());
  worker = new Pool({ connectionString: `postgres://e2e_worker_user:worker@${uri.host}/obiba` });
  await dbs.liveAdmin.query("insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, 'Abena Admin', 'abena', 'abena@kova.example', '+233240000001'), ($2, 'Ama Mensah', 'ama', 'ama.account@example.com', '+233240000002')", [ADMIN, AMA]);
  calls = [];
  failures = [];
  logs = '';
  mailer = new ResendMailer('re_test_key_0123456789', SENDER, REPLY_TO, fetchFake as never);
  notifier = new EmailNotifier(worker, mailer, PREVIEW_BRAND, null, log, () => Date.now());
}, 240_000);

afterAll(async () => {
  await worker.end();
  await dbs.stop();
});

test('confidential invitation and onboarding events reach the existing Resend mailer, once, with the right recipients and templates', async () => {
  const live = new PgLiveDirectory(dbs.bridge);
  const team = new Team(dbs.confidential, live, { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.obibajk.com' });
  const handoff = new EmailHandoff(dbs.confidential, live, new MemorySink(), { ...HANDOFF_DEFAULTS, now });
  const business = (await team.provision(caller(ADMIN, 'abena@kova.example'), await canonicalBusiness(dbs.liveAdmin, ADMIN, 'Kova Audio'))).id;
  await team.invite(caller(ADMIN, null), business, { name: 'Ama Mensah', email: 'ama.work@example.com' });
  await handoff.drain();

  failures.push(500);
  const outage = await dbs.liveAdmin.query("select id, payload from infra.outbox where payload->>'kind' = 'EMPLOYEE_INVITED'");
  await expect(notifier.deliver(outage.rows[0].payload, `outbox-${outage.rows[0].id}`)).rejects.toBeInstanceOf(MailProviderError);
  const failed = await dbs.liveAdmin.query('select status, last_error from ops.email_deliveries where dedupe_key = $1', [outage.rows[0].payload.dedupe]);
  expect(failed.rows[0]).toEqual({ status: 'failed', last_error: 'internal_server_error' });

  expect(await dispatchOutbox()).toEqual([{ kind: 'EMPLOYEE_INVITED', outcome: 'sent' }]);
  const invite = calls[0]!;
  expect(invite.url).toBe('https://api.resend.com/emails');
  expect(invite.body).toMatchObject({ from: SENDER, reply_to: REPLY_TO, to: ['ama.work@example.com'], subject: 'Kova Audio invited you to get paid with Obiba', tags: [{ name: 'kind', value: 'EMPLOYEE_INVITED' }] });
  expect(invite.headers['idempotency-key']).toBe(outage.rows[0].payload.dedupe);
  const token = outage.rows[0].payload.data.token as string;
  expect(invite.body.html).toContain(`https://app.obibajk.com/invite?token=${token}`);
  expect(logs).not.toContain(token);
  expect(logs).not.toContain('ama.work@example.com');

  await expect(notifier.deliver(outage.rows[0].payload, `outbox-${outage.rows[0].id}`)).resolves.toBe('duplicate');
  expect(calls).toHaveLength(1);

  await expect(team.accept(caller(AMA, 'ama.work@example.com'), token)).resolves.toMatchObject({ status: 'LINKED', payoutReady: false });
  await handoff.drain();
  const sent = await dispatchOutbox();
  expect(sent).toEqual([
    { kind: 'EMPLOYEE_LINKED', outcome: 'sent' },
    { kind: 'EMPLOYEE_ONBOARDED', outcome: 'sent' },
    { kind: 'EMPLOYEE_ACTION_REQUIRED', outcome: 'sent' },
    { kind: 'EMPLOYEE_ACTION_REQUIRED', outcome: 'sent' },
  ]);
  const byKind = calls.slice(1).map((c) => [c.body.tags[0]!.value, c.body.to[0], c.body.subject]);
  expect(byKind).toEqual([
    ['EMPLOYEE_LINKED', 'ama.account@example.com', 'Your Obiba account is now linked to Kova Audio'],
    ['EMPLOYEE_ONBOARDED', 'abena@kova.example', 'Ama Mensah joined your team on Obiba'],
    ['EMPLOYEE_ACTION_REQUIRED', 'ama.account@example.com', 'Finish setting up your account to get paid by Kova Audio'],
    ['EMPLOYEE_ACTION_REQUIRED', 'abena@kova.example', 'Ama Mensah needs one more step before payroll'],
  ]);
  const deliveries = await dbs.liveAdmin.query("select kind, status from ops.email_deliveries where dedupe_key like 'confidential:%' order by kind");
  expect(deliveries.rows.every((r) => r.status === 'sent')).toBe(true);
  expect(deliveries.rowCount).toBe(5);
});
