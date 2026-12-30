import type { Pool } from 'pg';

export const RECOVERY_GAPS = {
  OLD_CONTRACT: 'The old contract cannot be upgraded. Open a new account and move the money there.',
  NO_PASSKEY: 'Add a passkey first.',
  NO_BACKUP: 'Ask the customer to tap "Protect my account".',
  STALE_BACKUP: 'A recovery desk has not confirmed the backup for three days. Check both desks.',
  SAVINGS_KEY_NOT_BACKED_UP: 'Ask the customer to tap "Protect my account" with the passkey that holds Savings.',
  EARN_KEY_NOT_BACKED_UP: 'Ask the customer to tap "Protect my account" with the passkey that holds Earn.',
  CONFIDENTIAL_KEY_NOT_BACKED_UP: 'Ask the customer to tap "Protect my account" on the device that holds Confidential.',
  OLD_SAVINGS_ACCOUNT: 'Open a new Savings account under the recovery council and move the money there.',
} as const;

export type RecoveryGap = keyof typeof RECOVERY_GAPS;

export interface AuditedAccount {
  account: string;
  gated: boolean;
  gaps: RecoveryGap[];
}

interface Row {
  uid: string;
  account: string;
  gated: boolean;
  version: number;
  passkeys: number;
  vault: boolean;
  stale: boolean;
  missing: string[];
  old_savings: boolean;
}

export async function auditRecovery(pool: Pool, council: string | null, confidential: Pool | null, now = Date.now()): Promise<AuditedAccount[]> {
  const { rows } = await pool.query<Row>(
    `select u.uid, a.account_id as account, u.recovery_gate as gated, a.contract_version as version,
            (select count(*)::int from identity.passkeys k where k.uid = u.uid and k.status = 'active') as passkeys,
            v.vault_id is not null as vault,
            coalesce(v.checked_at < to_timestamp($2 / 1000.0) - interval '3 days', false) as stale,
            array(select distinct r.kind from ops.recovery_refs(u.uid) r
                   where not exists (select 1 from ops.recovery_vault_items i where i.vault_id = v.vault_id and i.kind = r.kind and i.ref = r.ref)) as missing,
            exists (select 1 from starknet.accounts s where s.owner_uid = u.uid and s.account_class = 'PERSONAL' and s.status <> 'ARCHIVED'
                     and s.guardian_address is distinct from $1) as old_savings
       from chain.accounts a join identity.users u on u.uid = a.uid
       left join ops.recovery_vaults v on v.uid = u.uid and v.status = 'CURRENT'
      where a.status = 'active' order by a.account_id`,
    [council, now],
  );
  const wallets = new Map<string, string>();
  if (confidential) {
    for (const w of (await confidential.query<{ uid: string; account: string }>("select uid, account from personal_accounts where state <> 'failed'")).rows) wallets.set(w.uid, w.account);
  }
  const saved = new Set((await pool.query<{ id: string }>("select v.uid || ':' || i.ref as id from ops.recovery_vaults v join ops.recovery_vault_items i on i.vault_id = v.vault_id where v.status = 'CURRENT' and i.kind = 'STELLAR'")).rows.map((r) => r.id));
  return rows.map((r) => {
    const wallet = wallets.get(r.uid);
    const checks: Array<[RecoveryGap, boolean]> = [
      ['OLD_CONTRACT', r.version < 2],
      ['NO_PASSKEY', r.passkeys === 0],
      ['NO_BACKUP', !r.vault],
      ['STALE_BACKUP', r.stale],
      ['SAVINGS_KEY_NOT_BACKED_UP', r.missing.includes('SAVINGS')],
      ['EARN_KEY_NOT_BACKED_UP', r.missing.includes('EARN')],
      ['CONFIDENTIAL_KEY_NOT_BACKED_UP', wallet !== undefined && !saved.has(`${r.uid}:${wallet}`)],
      ['OLD_SAVINGS_ACCOUNT', r.old_savings],
    ];
    return { account: r.account, gated: r.gated, gaps: checks.filter(([, on]) => on).map(([gap]) => gap) };
  });
}
