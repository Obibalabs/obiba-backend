import { randomUUID } from 'node:crypto';
import { linkLegacyBusinesses } from '../src/business/link';
import { startTwoDatabases, type TwoDatabases } from './live-db';
import { canonicalBusiness } from './canonical';

let dbs: TwoDatabases;
const [OWNER, PARTNER, MAKER, TWICE, NOBODY] = ['uid-l-owner', 'uid-l-partner', 'uid-l-maker', 'uid-l-twice', 'uid-l-nobody'];

async function legacy(name: string, members: Array<[string, string]>): Promise<string> {
  const id = randomUUID();
  await dbs.confidential.query("INSERT INTO businesses (id, name, privacy_mode, created_by, created_at) VALUES ($1, $2, 'confidential', 'legacy', now())", [id, name]);
  for (const [uid, role] of members) {
    await dbs.confidential.query("INSERT INTO business_members (business_id, uid, role, display_name, added_by, added_at) VALUES ($1, $2, $3, 'Legacy', 'legacy', now())", [id, uid, role]);
  }
  return id;
}

beforeAll(async () => {
  dbs = await startTwoDatabases();
  let n = 0;
  for (const uid of [OWNER, PARTNER, MAKER, TWICE, NOBODY]) {
    await dbs.liveAdmin.query('insert into identity.users(uid, display_name, handle, email, phone_e164) values ($1, $1, $2, $3, $4)', [uid, `l${++n}handle`, `${uid}@example.com`, `+23328${String(n).padStart(7, '0')}`]);
  }
}, 240_000);

afterAll(async () => {
  await dbs.stop();
});

test('legacy payroll businesses link only on unambiguous ownership, never by name, and nothing is lost', async () => {
  const canonical = await canonicalBusiness(dbs.liveAdmin, OWNER, 'Kova Audio Ltd', [[PARTNER, 'viewer']]);
  const clean = await legacy('Kova Audio', [[OWNER, 'admin'], [MAKER, 'payroll_maker'], [PARTNER, 'payroll_checker']]);
  const sameName = await legacy('Gobites', [[NOBODY, 'admin']]);
  await canonicalBusiness(dbs.liveAdmin, PARTNER, 'Gobites');
  await canonicalBusiness(dbs.liveAdmin, TWICE, 'First');
  await canonicalBusiness(dbs.liveAdmin, TWICE, 'Second');
  const several = await legacy('First', [[TWICE, 'admin']]);
  const orphan = await legacy('Nobody In Charge', [[MAKER, 'viewer']]);

  const dry = await linkLegacyBusinesses(dbs.confidential, dbs.liveAdmin, false);
  expect(dry.applied).toBe(false);
  expect((await dbs.confidential.query('SELECT count(*)::int AS n FROM businesses WHERE canonical_id IS NOT NULL')).rows[0].n).toBe(0);
  expect(dry.linked).toEqual([{ id: clean, canonicalId: canonical, nameDiffers: true, membersCopied: 1, roleConflicts: [PARTNER] }]);

  const applied = await linkLegacyBusinesses(dbs.confidential, dbs.liveAdmin, true);
  expect(applied.linked).toEqual(dry.linked);
  expect(applied.unresolved).toEqual(
    expect.arrayContaining([
      { id: sameName, reason: 'no_candidate', candidates: [] },
      { id: several, reason: 'several_candidates', candidates: expect.arrayContaining([expect.stringMatching(/^[0-9a-f]{24}$/)]) },
      { id: orphan, reason: 'no_admin', candidates: [] },
    ]),
  );
  expect((await dbs.confidential.query('SELECT canonical_id FROM businesses WHERE id = $1', [clean])).rows[0].canonical_id).toBe(canonical);
  const roles = (await dbs.liveAdmin.query('SELECT uid, role FROM ops.business_members WHERE business_id = $1 ORDER BY uid', [canonical])).rows;
  expect(roles).toEqual([
    { uid: MAKER, role: 'payroll_maker' },
    { uid: OWNER, role: 'admin' },
    { uid: PARTNER, role: 'viewer' },
  ]);
  for (const id of [sameName, several, orphan]) {
    expect((await dbs.confidential.query('SELECT canonical_id, name FROM businesses WHERE id = $1', [id])).rows[0].canonical_id).toBeNull();
    expect((await dbs.confidential.query('SELECT count(*)::int AS n FROM business_members WHERE business_id = $1', [id])).rows[0].n).toBeGreaterThan(0);
  }

  const again = await linkLegacyBusinesses(dbs.confidential, dbs.liveAdmin, true);
  expect(again.linked).toEqual([]);
  expect(again.unresolved).toHaveLength(3);
  expect((await dbs.confidential.query("SELECT count(*)::int AS n FROM business_audit WHERE action = 'business.linked'")).rows[0].n).toBe(1);
});
