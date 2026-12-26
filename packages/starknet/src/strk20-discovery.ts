import type { Pool } from 'pg';

export interface Strk20DiscoveryTarget {
  accountId: string;
  ownerUid: string;
  maxPoolFee: bigint;
}

export interface Strk20DiscoveryOptions {
  limit?: number;
  staleAfterSeconds?: number;
  holder?: string;
  leaseSeconds?: number;
}

export async function pendingStrk20Discovery(
  db: Pool,
  options: Strk20DiscoveryOptions = {},
): Promise<Strk20DiscoveryTarget[]> {
  const limit = Math.max(1, Math.min(500, options.limit ?? 50));
  const staleAfter = Math.max(1, Math.min(3_600, options.staleAfterSeconds ?? 45));
  const holder = (options.holder ?? 'worker').slice(0, 64) || 'worker';
  const lease = Math.max(5, Math.min(900, options.leaseSeconds ?? 120));
  const { rows } = await db.query<{ account_id: string; owner_uid: string; max_pool_fee: string }>(
    `with due as (
       select a.id as account_id, a.owner_uid, coalesce(max(o.max_pool_fee)::text, '0') as max_pool_fee,
              s.checked_at
         from starknet.accounts a
         join starknet.strk20_viewing_keys k on k.account_id = a.id and k.revoked_at is null
         join starknet.strk20_background_sync c on c.account_id = a.id and c.enabled
         left join starknet.strk20_operations o on o.account_id = a.id
         left join starknet.strk20_note_snapshots s on s.account_id = a.id
        where a.status = 'ACTIVE' and not a.frozen and a.account_class = 'PERSONAL'
        group by a.id, a.owner_uid, s.checked_at
       having s.checked_at is null
           or s.checked_at < now() - make_interval(secs => $1::double precision)
           or max(o.updated_at) filter (
                where o.state in ('SUBMITTED', 'SUBMISSION_UNKNOWN', 'RECONCILED')) > s.checked_at
        order by s.checked_at nulls first
        limit $2
     ),
     claimed as (
       insert into starknet.strk20_scan_leases (account_id, holder, leased_at, expires_at)
       select account_id, $3, now(), now() + make_interval(secs => $4::double precision) from due
       on conflict (account_id) do update
         set holder = excluded.holder, leased_at = now(), expires_at = excluded.expires_at
         where starknet.strk20_scan_leases.expires_at <= now()
       returning account_id
     )
     select d.account_id, d.owner_uid, d.max_pool_fee
       from due d join claimed c on c.account_id = d.account_id
      order by d.checked_at nulls first`,
    [staleAfter, limit, holder, lease],
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    ownerUid: row.owner_uid,
    maxPoolFee: BigInt(row.max_pool_fee),
  }));
}

export async function pendingStrk20Receipts(
  db: Pool,
  keyedAddresses: readonly string[],
  options: Pick<Strk20DiscoveryOptions, 'limit' | 'holder' | 'leaseSeconds'> = {},
): Promise<Strk20DiscoveryTarget[]> {
  if (keyedAddresses.length === 0) return [];
  const limit = Math.max(1, Math.min(500, options.limit ?? 50));
  const holder = (options.holder ?? 'worker').slice(0, 64) || 'worker';
  const lease = Math.max(5, Math.min(900, options.leaseSeconds ?? 120));
  const { rows } = await db.query<{ account_id: string; owner_uid: string; max_pool_fee: string }>(
    `with due as (
       select a.id as account_id, a.owner_uid,
              coalesce((select max(o.max_pool_fee) from starknet.strk20_operations o
                         where o.account_id = a.id or o.recipient_id = a.id), 0)::text as max_pool_fee
         from starknet.accounts a
        where starknet.felt_key(a.smart_account_address) in (select starknet.felt_key(k) from unnest($1::text[]) k)
          and a.status = 'ACTIVE' and not a.frozen and a.account_class = 'PERSONAL'
          and starknet.receipts_need_reading(a.id)
        limit $2
     ),
     claimed as (
       insert into starknet.strk20_scan_leases (account_id, holder, leased_at, expires_at)
       select account_id, $3, now(), now() + make_interval(secs => $4::double precision) from due
       on conflict (account_id) do update
         set holder = excluded.holder, leased_at = now(), expires_at = excluded.expires_at
         where starknet.strk20_scan_leases.expires_at <= now()
       returning account_id
     )
     select d.account_id, d.owner_uid, d.max_pool_fee from due d join claimed c on c.account_id = d.account_id`,
    [[...keyedAddresses], limit, holder, lease],
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    ownerUid: row.owner_uid,
    maxPoolFee: BigInt(row.max_pool_fee),
  }));
}

export async function releaseStrk20Scan(db: Pool, accountId: string): Promise<void> {
  await db.query('delete from starknet.strk20_scan_leases where account_id = $1', [accountId]);
}

export async function revokeStrk20OrphanKeys(db: Pool): Promise<string[]> {
  const { rows } = await db.query<{ account_address: string }>(
    `update starknet.strk20_viewing_keys k
        set sealed = decode(repeat('00', 60), 'hex'), revoked_at = now()
       from starknet.accounts a
      where a.id = k.account_id and k.revoked_at is null
        and (a.status <> 'ACTIVE' or a.frozen or a.account_class <> 'PERSONAL'
             or not exists (select 1 from starknet.strk20_background_sync c
                             where c.account_id = k.account_id and c.enabled))
     returning k.account_address`,
  );
  return rows.map((row) => row.account_address);
}

export interface Strk20BalanceSnapshot {
  accountId: string;
  ownerUid: string;
  decimals: number;
  availableUnits: bigint;
  pendingUnits: bigint;
  confirmedUnits: bigint;
  unshieldedUnits: bigint;
  blockNumber: number;
  blockHash: string;
  verifiedAt: string;
}

const SNAPSHOT_PROVIDER = 'starknet-strk20';

export async function readStrk20BalanceSnapshot(db: Pool, accountId: string): Promise<Strk20BalanceSnapshot | null> {
  const { rows } = await db.query<{
    owner_uid: string;
    available_units: string;
    pending_units: string;
    confirmed_units: string;
    unshielded_units: string;
    block_number: string;
    block_hash: string;
    checked_at: Date;
  }>(
    `with acct as (
       select a.id, a.owner_uid
         from starknet.accounts a
        where a.id = $1 and a.account_class = 'PERSONAL' and a.status = 'ACTIVE' and not a.frozen
     ),
     snap as (
       select s.account_id, s.block_number, s.block_hash, s.checked_at
         from starknet.strk20_note_snapshots s join acct on acct.id = s.account_id
     ),
     inflight as (
       select coalesce(sum(o.amount_units), 0) as units
         from starknet.strk20_operations o join acct on acct.id = o.account_id
        where o.direction = 'SHIELD' and o.state in ('SUBMITTED', 'SUBMISSION_UNKNOWN')
          and o.l2_confirmed_at is not null
          and not exists (
            select 1 from starknet.strk20_notes n
             where n.account_id = o.account_id and n.created_tx_hash = o.transaction_hash)
     ),
     scanned as (
       select coalesce(sum(n.amount_units) filter (where n.created_block <= s.block_number - 10
                and r.note_id is null and o.id is null), 0) as available,
              coalesce(sum(n.amount_units) filter (where n.created_block > s.block_number - 10
                or r.note_id is not null or o.id is not null), 0) as pending,
              coalesce(sum(n.amount_units) filter (where n.created_block <= s.block_number - 10), 0) as confirmed
         from snap s
         left join starknet.strk20_notes n on n.account_id = s.account_id and n.spent_block is null
             and n.verified_block = s.block_number and n.verified_block_hash = s.block_hash
         left join starknet.strk20_note_reservations r on r.note_id = n.note_id
         left join starknet.strk20_operations o on o.transaction_hash = n.created_tx_hash
             and o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED') and o.l2_confirmed_at is null
     ),
     leaving as (
       select coalesce(sum(least(h.units, case when h.change then h.units else h.amount_units end)), 0) as pending,
              coalesce(sum(h.units), 0) as confirmed
         from (
           select o.id, o.amount_units, sum(n.amount_units) as units,
                  exists (select 1 from starknet.strk20_notes c
                           where c.account_id = o.account_id and c.created_tx_hash = o.transaction_hash and c.spent_block is null
                             and c.verified_block = s.block_number and c.verified_block_hash = s.block_hash) as change
             from snap s
             join starknet.strk20_operations o on o.account_id = s.account_id and o.direction <> 'SHIELD'
               and o.state in ('SUBMITTED', 'SUBMISSION_UNKNOWN') and o.l2_confirmed_at is not null
             join starknet.strk20_note_reservations r on r.operation_id = o.id
             join starknet.strk20_notes n on n.note_id = r.note_id and n.account_id = o.account_id and n.spent_block is null
               and n.verified_block = s.block_number and n.verified_block_hash = s.block_hash
            group by o.id, s.block_number, s.block_hash
         ) h
     )
     select a.owner_uid,
            c.available::text as available_units,
            (greatest(c.pending - l.pending, 0) + f.units)::text as pending_units,
            p.waiting_units::text as unshielded_units,
            greatest(c.confirmed - l.confirmed, 0)::text as confirmed_units,
            s.block_number::text as block_number,
            s.block_hash,
            s.checked_at
       from acct a join snap s on true cross join inflight f cross join leaving l cross join lateral starknet.public_position(a.id) p cross join scanned c`,
    [accountId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    accountId,
    ownerUid: row.owner_uid,
    decimals: 6,
    availableUnits: BigInt(row.available_units),
    pendingUnits: BigInt(row.pending_units),
    confirmedUnits: BigInt(row.confirmed_units),
    unshieldedUnits: BigInt(row.unshielded_units),
    blockNumber: Number(row.block_number),
    blockHash: row.block_hash,
    verifiedAt: row.checked_at.toISOString(),
  };
}

export async function writeStrk20BalanceSnapshot(
  db: Pool,
  snapshot: Strk20BalanceSnapshot,
): Promise<{ written: boolean; changed: boolean }> {
  const { rows } = await db.query<{ written: boolean; changed: boolean }>(
    `with prior as (
       select available_units, pending_units, confirmed_units, unshielded_units
         from indexing.balance_snapshots where provider_id = $1 and account_ref = $2
     ),
     upsert as (
       insert into indexing.balance_snapshots (provider_id, account_ref, owner_uid, decimals, available_units,
         pending_units, confirmed_units, unshielded_units, block_number, block_hash, providers_agreed, verified_at)
       values ($1, $2, $3, $4, $5, $6, $7, $11, $8, $9, true, $10)
       on conflict (provider_id, account_ref) do update
         set owner_uid = excluded.owner_uid, decimals = excluded.decimals,
             available_units = excluded.available_units, pending_units = excluded.pending_units,
             confirmed_units = excluded.confirmed_units, unshielded_units = excluded.unshielded_units,
             block_number = excluded.block_number,
             block_hash = excluded.block_hash, providers_agreed = excluded.providers_agreed,
             verified_at = excluded.verified_at
         where indexing.balance_snapshots.block_number <= excluded.block_number
       returning account_ref
     )
     select exists (select 1 from upsert) as written,
            coalesce((select (available_units, pending_units, confirmed_units, unshielded_units)
                        is distinct from ($5::numeric, $6::numeric, $7::numeric, $11::numeric) from prior), true) as changed`,
    [
      SNAPSHOT_PROVIDER,
      snapshot.accountId,
      snapshot.ownerUid,
      snapshot.decimals,
      snapshot.availableUnits.toString(),
      snapshot.pendingUnits.toString(),
      snapshot.confirmedUnits.toString(),
      snapshot.blockNumber,
      snapshot.blockHash,
      snapshot.verifiedAt,
      snapshot.unshieldedUnits.toString(),
    ],
  );
  const row = rows[0];
  return { written: row?.written === true, changed: row?.written === true && row.changed === true };
}
