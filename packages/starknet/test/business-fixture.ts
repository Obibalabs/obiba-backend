import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';

export async function realBusiness(admin: Pool): Promise<string> {
  const id = randomBytes(12).toString('hex');
  const uid = `uid-biz-${id.slice(0, 12)}`;
  const account = `u-${id.slice(0, 10)}.obibajk.near`;
  await admin.query("insert into identity.users(uid, display_name, email) values ($1, 'Owner', $1 || '@example.com')", [uid]);
  await admin.query("insert into chain.accounts(account_id, uid, status) values ($1, $2, 'active')", [account, uid]);
  await admin.query(
    "insert into ops.businesses(business_id, owner_uid, owner_account, name, legal_name, category, city, support_email, prefix) values ($1, $2, $3, 'Shop', 'Shop Ltd', 'Services', 'Accra', 'team@example.com', 'KA')",
    [id, uid, account],
  );
  return id;
}
