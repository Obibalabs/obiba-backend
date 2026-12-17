import { randomBytes } from 'node:crypto';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { MemorySink } from '../src/alerts';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { PERSONAL_DEFAULTS, PersonalAccounts, importAuditorKeys } from '../src/personal/service';
import { BOUND_FUNCTIONS, DEFAULT_OPTIONS, Relayer } from '../src/relayer';
import { RpcPool } from '../src/rpc';
import { FakeChain, FakeFactory, FakeRpc } from './fakes';
import { FakePersonalChain, TOKEN, keypair, point } from './personal-fixtures';
import { startTwoDatabases, type TwoDatabases } from './live-db';

const [AMA, KOFI] = ['uid-kb-ama', 'uid-kb-kofi'];
const [AMA_KEY, KOFI_KEY] = [keypair(41), keypair(42)];

let dbs: TwoDatabases;
let clock = 1_900_000_000;
const now = () => clock;
const caller = (uid: string): VerifiedCaller => ({ uid, email: null, emailVerified: true, authTime: clock });
let personal: PersonalAccounts;

beforeAll(async () => {
  dbs = await startTwoDatabases();
  for (const [uid, name, handle, n] of [
    [AMA, 'Ama Owusu', 'kbama', '1'],
    [KOFI, 'Kofi Asare', 'kbkofi', '2'],
  ] as const) {
    await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, $2, $3, $4, $5)', [
      uid,
      name,
      handle,
      `${handle}@example.com`,
      `+23324000000${n}`,
    ]);
  }
  const chain = new FakePersonalChain();
  const relayer = new Relayer(dbs.confidential, new RpcPool([new FakeRpc('a', new FakeChain())]), new FakeFactory(), new MemorySink(), {
    ...DEFAULT_OPTIONS,
    owner: 'w',
    source: Keypair.random().publicKey(),
    feeFloor: 0n,
    now,
    allow: { [TOKEN]: ['register', 'confidential_transfer', 'merge', 'withdraw'] },
    bound: BOUND_FUNCTIONS,
    quotaPerHour: { user: 30, business: 50 },
  });
  personal = new PersonalAccounts(dbs.confidential, new PgLiveDirectory(dbs.bridge), chain, relayer, {
    ...PERSONAL_DEFAULTS,
    token: TOKEN,
    passphrase: Networks.TESTNET,
    groupId: 1,
    now,
  });
  await importAuditorKeys(dbs.confidential, [2001, 2002].map((auditorId) => ({ auditorId, point: point() })));
  await personal.setup(caller(AMA), { account: AMA_KEY.publicKey(), spendingKey: point(), viewingKey: point() });
  await personal.setup(caller(KOFI), { account: KOFI_KEY.publicKey(), spendingKey: point(), viewingKey: point() });
}, 300_000);

afterAll(async () => {
  await dbs?.stop();
});

describe('personal confidential key backups', () => {
  test('saves, reads, upserts, and isolates encrypted key backups per user', async () => {
    const wrapped1 = randomBytes(82).toString('base64');
    const iv1 = randomBytes(12).toString('base64');
    const saved = await personal.saveKeyBackup(caller(AMA), {
      credentialId: 'cred-ama-passkey-1',
      account: AMA_KEY.publicKey(),
      wrappedSecret: wrapped1,
      iv: iv1,
    });
    expect(saved).toBe(true);

    const amaBackups = await personal.keyBackups(caller(AMA));
    expect(amaBackups).toEqual([
      { credentialId: 'cred-ama-passkey-1', account: AMA_KEY.publicKey(), wrappedSecret: wrapped1, iv: iv1, updatedAt: clock },
    ]);

    expect(await personal.keyBackups(caller(KOFI))).toEqual([]);

    clock += 60;
    const wrapped2 = randomBytes(82).toString('base64');
    const iv2 = randomBytes(12).toString('base64');
    await personal.saveKeyBackup(caller(AMA), {
      credentialId: 'cred-ama-passkey-1',
      account: AMA_KEY.publicKey(),
      wrappedSecret: wrapped2,
      iv: iv2,
    });
    const updated = await personal.keyBackups(caller(AMA));
    expect(updated).toHaveLength(1);
    expect(updated[0]!.wrappedSecret).toBe(wrapped2);
    expect(updated[0]!.iv).toBe(iv2);
    expect(updated[0]!.updatedAt).toBe(clock);
  });

  test('rejects mismatched account, invalid ciphertext sizes, and users without confidential setup', async () => {
    const validWrapped = randomBytes(82).toString('base64');
    const validIv = randomBytes(12).toString('base64');

    await expect(
      personal.saveKeyBackup(caller(AMA), {
        credentialId: 'cred-ama-wrong',
        account: KOFI_KEY.publicKey(),
        wrappedSecret: validWrapped,
        iv: validIv,
      }),
    ).rejects.toThrow('error code 4211');

    await expect(
      personal.saveKeyBackup(caller(AMA), {
        credentialId: 'cred-ama-short',
        account: AMA_KEY.publicKey(),
        wrappedSecret: randomBytes(16).toString('base64'),
        iv: validIv,
      }),
    ).rejects.toThrow('error code 4212');

    await expect(
      personal.saveKeyBackup(caller(AMA), {
        credentialId: 'cred-ama-badiv',
        account: AMA_KEY.publicKey(),
        wrappedSecret: validWrapped,
        iv: randomBytes(8).toString('base64'),
      }),
    ).rejects.toThrow('error code 4212');

    await expect(
      personal.saveKeyBackup(caller('uid-no-account'), {
        credentialId: 'cred-none-12345',
        account: AMA_KEY.publicKey(),
        wrappedSecret: validWrapped,
        iv: validIv,
      }),
    ).rejects.toThrow('not ready');
  });

  test('migration 0059 records enriched deduplicated notifications and runs personal_unified_activity cleanly', async () => {
    const first = await dbs.liveAdmin.query<{ ok: boolean }>(
      "select ops.record_notification($1, 'PAYMENT_RECEIVED', 'pay-1', 'Received $10.00 from Kofi', 'Added to your balance.', '/activity', 'payment', 'personal') as ok",
      [AMA],
    );
    expect(first.rows[0]?.ok).toBe(true);

    const dup = await dbs.liveAdmin.query<{ ok: boolean }>(
      "select ops.record_notification($1, 'PAYMENT_RECEIVED', 'pay-1', 'Received $10.00 from Kofi', 'Added to your balance.', '/activity', 'payment', 'personal') as ok",
      [AMA],
    );
    expect(dup.rows[0]?.ok).toBe(false);

    const unknown = await dbs.liveAdmin.query<{ ok: boolean }>(
      "select ops.record_notification('uid-missing', 'PAYMENT_RECEIVED', 'pay-2', 'Title', 'Body', '/activity', 'payment', 'personal') as ok",
    );
    expect(unknown.rows[0]?.ok).toBe(false);

    const rows = (
      await dbs.liveAdmin.query<{ kind: string; title: string; href: string; category: string; scope: string }>(
        'select kind, title, href, category, scope from ops.notifications where uid = $1',
        [AMA],
      )
    ).rows;
    expect(rows).toEqual([
      { kind: 'PAYMENT_RECEIVED', title: 'Received $10.00 from Kofi', href: '/activity', category: 'payment', scope: 'personal' },
    ]);

    const c = await dbs.liveAdmin.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('app.uid', $1, true)", [AMA]);
      const unified = await c.query('select * from ledger.personal_unified_activity(25, null, null)');
      expect(Array.isArray(unified.rows)).toBe(true);
      await c.query('rollback');
    } finally {
      c.release();
    }
  });
});
