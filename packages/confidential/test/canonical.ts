import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { BusinessRole } from '@obiba/domain';

const accountFor = (uid: string) => `u-${createHash('sha256').update(uid).digest('hex').slice(0, 10)}.obibajk.near`;

export async function canonicalBusiness(live: Pool, owner: string, name: string, members: Array<[string, BusinessRole]> = []): Promise<string> {
  const id = randomBytes(12).toString('hex');
  await live.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active') on conflict (uid) do nothing", [accountFor(owner), owner]);
  const account = (await live.query('select account_id from chain.accounts where uid = $1', [owner])).rows[0].account_id;
  await live.query(
    "insert into ops.businesses(business_id, owner_uid, owner_account, name, legal_name, category, city, support_email, prefix) values ($1, $2, $3, $4, $4, 'Services', 'Accra', 'team@example.com', 'KA')",
    [id, owner, account, name],
  );
  await live.query("insert into ops.business_members(business_id, uid, role, added_by) values ($1, $2, 'admin', $2)", [id, owner]);
  for (const [uid, role] of members) await setRole(live, id, uid, role);
  return id;
}

export async function setRole(live: Pool, businessId: string, uid: string, role: BusinessRole | null): Promise<void> {
  if (role === null) {
    await live.query('delete from ops.business_members where business_id = $1 and uid = $2', [businessId, uid]);
    return;
  }
  await live.query(
    "insert into ops.business_members(business_id, uid, role, added_by) values ($1, $2, $3, 'test') on conflict (business_id, uid) do update set role = excluded.role",
    [businessId, uid, role],
  );
}
