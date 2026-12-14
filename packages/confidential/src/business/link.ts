import type { Pool } from 'pg';

export type Unresolved = 'no_admin' | 'no_candidate' | 'several_candidates' | 'candidate_taken';

export interface LinkReport {
  applied: boolean;
  linked: Array<{ id: string; canonicalId: string; nameDiffers: boolean; membersCopied: number; roleConflicts: string[] }>;
  unresolved: Array<{ id: string; reason: Unresolved; candidates: string[] }>;
}

export async function linkLegacyBusinesses(confidential: Pool, liveAdmin: Pool, apply: boolean): Promise<LinkReport> {
  const report: LinkReport = { applied: apply, linked: [], unresolved: [] };
  const taken = new Set<string>((await confidential.query('SELECT canonical_id FROM businesses WHERE canonical_id IS NOT NULL')).rows.map((r) => r.canonical_id));
  const legacy = (await confidential.query('SELECT id, name FROM businesses WHERE canonical_id IS NULL ORDER BY created_at, id')).rows as Array<{ id: string; name: string }>;
  for (const business of legacy) {
    const members = (await confidential.query('SELECT uid, role FROM business_members WHERE business_id = $1 ORDER BY uid', [business.id])).rows as Array<{ uid: string; role: string }>;
    const admins = members.filter((m) => m.role === 'admin').map((m) => m.uid);
    if (admins.length === 0) {
      report.unresolved.push({ id: business.id, reason: 'no_admin', candidates: [] });
      continue;
    }
    const owned = (await liveAdmin.query('SELECT business_id, name FROM ops.businesses WHERE owner_uid = ANY($1) ORDER BY business_id', [admins])).rows as Array<{ business_id: string; name: string }>;
    const free = owned.filter((b) => !taken.has(b.business_id));
    if (owned.length === 0 || free.length !== 1 || owned.length > 1) {
      const reason: Unresolved = owned.length === 0 ? 'no_candidate' : owned.length > 1 ? 'several_candidates' : 'candidate_taken';
      report.unresolved.push({ id: business.id, reason, candidates: owned.map((b) => b.business_id) });
      continue;
    }
    const target = free[0]!;
    const existing = new Map<string, string>(
      (await liveAdmin.query('SELECT uid, role FROM ops.business_members WHERE business_id = $1', [target.business_id])).rows.map((r) => [r.uid as string, r.role as string]),
    );
    const toCopy = members.filter((m) => !existing.has(m.uid));
    const roleConflicts = members.filter((m) => existing.has(m.uid) && existing.get(m.uid) !== m.role).map((m) => m.uid);
    if (apply) {
      for (const m of toCopy) {
        await liveAdmin.query(
          "INSERT INTO ops.business_members(business_id, uid, role, added_by) VALUES ($1, $2, $3, 'legacy-link') ON CONFLICT (business_id, uid) DO NOTHING",
          [target.business_id, m.uid, m.role],
        );
      }
      const client = await confidential.connect();
      try {
        await client.query('BEGIN');
        const updated = await client.query('UPDATE businesses SET canonical_id = $2 WHERE id = $1 AND canonical_id IS NULL', [business.id, target.business_id]);
        if (updated.rowCount !== 1) throw new Error('business changed while linking');
        await client.query("INSERT INTO business_audit (business_id, actor_uid, action, subject, at) VALUES ($1, NULL, 'business.linked', $2, now())", [business.id, target.business_id]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
    taken.add(target.business_id);
    report.linked.push({ id: business.id, canonicalId: target.business_id, nameDiffers: target.name !== business.name, membersCopied: toCopy.length, roleConflicts });
  }
  return report;
}
