create or replace function starknet.strk20_savings_balance_split(p_account uuid)
returns table (available_units text, pending_units text, confirmed_units text,
               unshielded_units text, verified_at timestamptz)
language sql stable security definer set search_path = pg_catalog as $$
  with acct as (
    select a.id, a.updated_at
    from starknet.accounts a
    where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
      and a.status = 'ACTIVE' and not a.frozen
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
  snap as (
    select s.account_id, s.block_number, s.block_hash, s.checked_at
    from starknet.strk20_note_snapshots s join acct on acct.id = s.account_id
  ),
  scanned as (
    select coalesce(sum(n.amount_units) filter (where n.created_block <= s.block_number - 10
             and r.note_id is null and o.id is null), 0) as available,
           coalesce(sum(n.amount_units) filter (where n.created_block > s.block_number - 10
             or r.note_id is not null or o.id is not null), 0) as pending,
           coalesce(sum(n.amount_units) filter (where n.created_block <= s.block_number - 10), 0) as confirmed,
           s.checked_at
    from snap s
    left join starknet.strk20_notes n on n.account_id = s.account_id and n.spent_block is null
        and n.verified_block = s.block_number and n.verified_block_hash = s.block_hash
    left join starknet.strk20_note_reservations r on r.note_id = n.note_id
    left join starknet.strk20_operations o on o.transaction_hash = n.created_tx_hash
        and o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED') and o.l2_confirmed_at is null
    group by s.account_id, s.checked_at, s.block_number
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
  ),
  observed as (
    select exists (select 1 from snap) as has_snapshot,
           exists (select 1 from starknet.strk20_notes n join acct on acct.id = n.account_id) as has_notes
  )
  select case when o.has_snapshot then coalesce(s.available, 0)::text else '0' end,
         (greatest(coalesce(case when o.has_snapshot then s.pending end, 0) - l.pending, 0) + f.units)::text,
         case when o.has_snapshot then greatest(coalesce(s.confirmed, 0) - l.confirmed, 0)::text else '0' end,
         p.waiting_units::text,
         case when o.has_snapshot then s.checked_at else a.updated_at end
  from acct a cross join observed o cross join inflight f cross join leaving l cross join lateral starknet.public_position(a.id) p left join scanned s on true
$$;
