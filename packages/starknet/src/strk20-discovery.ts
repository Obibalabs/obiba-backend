import type { Pool } from 'pg';

export interface Strk20DiscoveryTarget {
  accountId: string;
  ownerUid: string;
  maxPoolFee: bigint;
}

export interface Strk20DiscoveryOptions {
  limit?: number;
  staleAfterSeconds?: number;
}

export async function pendingStrk20Discovery(
  db: Pool,
  options: Strk20DiscoveryOptions = {},
): Promise<Strk20DiscoveryTarget[]> {
  const limit = Math.max(1, Math.min(500, options.limit ?? 50));
  const staleAfter = Math.max(1, Math.min(3_600, options.staleAfterSeconds ?? 45));
  const { rows } = await db.query<{ account_id: string; owner_uid: string; max_pool_fee: string }>(
    `select a.id as account_id, a.owner_uid, coalesce(max(o.max_pool_fee)::text, '0') as max_pool_fee
       from starknet.accounts a
       join starknet.strk20_viewing_keys k on k.account_id = a.id and k.revoked_at is null
       left join starknet.strk20_operations o on o.account_id = a.id
       left join starknet.strk20_note_snapshots s on s.account_id = a.id
      where a.status = 'ACTIVE' and not a.frozen and a.account_class = 'PERSONAL'
      group by a.id, a.owner_uid, s.checked_at
     having s.checked_at is null
         or s.checked_at < now() - make_interval(secs => $1::double precision)
         or max(o.updated_at) filter (
              where o.state in ('SUBMITTED', 'SUBMISSION_UNKNOWN', 'RECONCILED')) > s.checked_at
      order by s.checked_at nulls first
      limit $2`,
    [staleAfter, limit],
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    ownerUid: row.owner_uid,
    maxPoolFee: BigInt(row.max_pool_fee),
  }));
}

export async function revokeStrk20OrphanKeys(db: Pool): Promise<string[]> {
  const { rows } = await db.query<{ account_address: string }>(
    `update starknet.strk20_viewing_keys k
        set sealed = decode(repeat('00', 60), 'hex'), revoked_at = now()
       from starknet.accounts a
      where a.id = k.account_id and k.revoked_at is null
        and (a.status <> 'ACTIVE' or a.frozen or a.account_class <> 'PERSONAL')
     returning k.account_address`,
  );
  return rows.map((row) => row.account_address);
}
