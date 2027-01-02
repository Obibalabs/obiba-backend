import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { startDb, type Harness } from './harness';

let db: Harness;
let key = 0;
const b64url = (n: number) => randomBytes(n).toString('base64url').slice(0, n);

async function user(c: Client, uid: string) {
  await c.query("insert into identity.users(uid, display_name, email) values ($1, 'Ama', $1 || '@example.com')", [uid]);
  await c.query("insert into chain.accounts(account_id, uid, status) values ('u-' || left(md5($1), 10) || '.obibajk.near', $1, 'active')", [uid]);
}

async function passkey(c: Client, uid: string, o: { status: string; call: string; held?: boolean; used?: boolean; daysOld?: number }) {
  key += 1;
  const device = 'ed25519:' + String.fromCharCode(96 + key).repeat(43);
  const credential = b64url(24);
  const call = randomBytes(16).toString('hex');
  await c.query("insert into identity.devices(uid, public_key, status, kind) values ($1, $2, $3, 'passkey')", [uid, device, o.status]);
  await c.query(
    `insert into identity.passkeys(uid, credential_id, public_key, device_public_key, wrapped_key, wrap_iv, prf_salt, status, created_at, usable_at, last_used_at, revoked_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, now() - make_interval(days => $9), $10, $11, $12)`,
    [uid, credential, b64url(40), device, o.status === 'revoked' ? null : randomBytes(48).toString('base64'), o.status === 'revoked' ? null : randomBytes(12).toString('base64'),
      b64url(43), o.status, o.daysOld ?? 0, o.held ? new Date(Date.now() + 80_000_000) : null, o.used ? new Date() : null, o.status === 'revoked' ? new Date() : null],
  );
  await c.query("insert into ops.account_calls(call_id, uid, account_id, method, args_b64, status) values ($1, $2, 'u-' || left(md5($2), 10) || '.obibajk.near', 'add_device', 'e30=', $3)", [call, uid, o.call]);
  await c.query("insert into ops.device_grants(call_id, uid, public_key, kind, ref, expires_at) values ($1, $2, $3, 'passkey_enroll', $4, now())", [call, uid, device, credential]);
}

beforeAll(async () => {
  db = await startDb({ before: '0116', seed: async (c) => {
    for (const uid of ['u-first', 'u-retry', 'u-replaced', 'u-recovered', 'u-usedonce']) await user(c, uid);
    await passkey(c, 'u-first', { status: 'active', call: 'SETTLED', held: true });
    await passkey(c, 'u-retry', { status: 'revoked', call: 'FAILED', daysOld: 1 });
    await passkey(c, 'u-retry', { status: 'active', call: 'SETTLED', held: true });
    await passkey(c, 'u-replaced', { status: 'revoked', call: 'SETTLED', daysOld: 1 });
    await passkey(c, 'u-replaced', { status: 'active', call: 'SETTLED', held: true });
    await passkey(c, 'u-usedonce', { status: 'revoked', call: 'FAILED', used: true, daysOld: 1 });
    await passkey(c, 'u-usedonce', { status: 'active', call: 'SETTLED', held: true });
    await passkey(c, 'u-recovered', { status: 'active', call: 'SETTLED', held: true });
    await c.query(`insert into ops.recoveries(uid, account_id, new_public_key, status, method) values ('u-recovered', 'u-' || left(md5('u-recovered'), 10) || '.obibajk.near', $1, 'COMPLETED', 'KIT')`, ['ed25519:' + 'r'.repeat(43)]);
  } });
});

afterAll(async () => {
  await db?.stop();
});

const held = async (uid: string) =>
  (await db.admin.query("select usable_at is not null as held from identity.passkeys where uid = $1 and status = 'active'", [uid])).rows[0].held as boolean;

describe('migration 0116', () => {
  it('releases accounts whose first passkey is being held, even after a failed attempt', async () => {
    expect([await held('u-first'), await held('u-retry')]).toEqual([false, false]);
  });

  it('keeps the hold on replacements and recovered accounts', async () => {
    expect([await held('u-replaced'), await held('u-usedonce'), await held('u-recovered')]).toEqual([true, true, true]);
  });

  it('remembers that a passkey was active after it is removed', async () => {
    await db.as.worker.query("update identity.passkeys set status = 'revoked', wrapped_key = null, wrap_iv = null, revoked_at = now() where uid = 'u-first'");
    expect((await db.admin.query("select activated_at is not null as was from identity.passkeys where uid = 'u-first'")).rows).toEqual([{ was: true }]);
  });

  it('marks a pending passkey when the worker activates it, and not one that fails', async () => {
    const c = await db.admin.connect();
    try {
      await user(c as unknown as Client, 'u-newest');
      await passkey(c as unknown as Client, 'u-newest', { status: 'pending', call: 'SUBMITTED' });
    } finally {
      c.release();
    }
    const mark = async () => (await db.admin.query("select activated_at is not null as was from identity.passkeys where uid = 'u-newest'")).rows[0].was as boolean;
    expect(await mark()).toBe(false);
    await db.as.worker.query("update identity.passkeys set status = 'active' where uid = 'u-newest'");
    expect(await mark()).toBe(true);
  });
});
