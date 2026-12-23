create or replace function starknet.strk20_savings_balance_split(p_account uuid)
returns table (available_units text, pending_units text, confirmed_units text, verified_at timestamptz)
language sql stable security definer set search_path = pg_catalog as $$
  with acct as (
    select a.id, a.public_balance_units, a.updated_at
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
        and o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED')
    group by s.account_id, s.checked_at, s.block_number
  ),
  observed as (
    select exists (select 1 from snap) as has_snapshot,
           exists (select 1 from starknet.strk20_notes n join acct on acct.id = n.account_id) as has_notes
  )
  select case when o.has_snapshot or o.has_notes then
           case when s.checked_at >= now() - interval '2 minutes' then s.available::text end
         else '0' end,
         case when o.has_snapshot or o.has_notes then
           case when s.checked_at >= now() - interval '2 minutes'
             then (s.pending + a.public_balance_units + f.units)::text end
         else (a.public_balance_units + f.units)::text end,
         case when o.has_snapshot or o.has_notes then
           case when s.checked_at >= now() - interval '2 minutes' then s.confirmed::text end
         else '0' end,
         case when o.has_snapshot or o.has_notes then s.checked_at else a.updated_at end
  from acct a cross join observed o cross join inflight f left join scanned s on true
$$;
revoke all on function starknet.strk20_savings_balance_split(uuid) from public;
grant execute on function starknet.strk20_savings_balance_split(uuid) to obiba_app;
