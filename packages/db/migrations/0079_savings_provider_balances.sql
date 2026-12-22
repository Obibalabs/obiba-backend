create function starknet.strk20_savings_balance_split(p_account uuid)
returns table (available_units text, pending_units text, confirmed_units text, verified_at timestamptz)
language sql stable security definer set search_path = pg_catalog as $$
  select case when s.account_id is null or s.checked_at < now() - interval '2 minutes' then null else
           coalesce(sum(n.amount_units) filter (where n.created_block <= s.block_number - 10
             and r.note_id is null and o.id is null), 0)::text end,
         case when s.account_id is null or s.checked_at < now() - interval '2 minutes' then null else
           coalesce(sum(n.amount_units) filter (where n.created_block > s.block_number - 10
             or r.note_id is not null or o.id is not null), 0)::text end,
         case when s.account_id is null or s.checked_at < now() - interval '2 minutes' then null else
           coalesce(sum(n.amount_units) filter (where n.created_block <= s.block_number - 10), 0)::text end,
         s.checked_at
  from starknet.accounts a
  left join starknet.strk20_note_snapshots s on s.account_id = a.id
  left join starknet.strk20_notes n on n.account_id = a.id and n.spent_block is null
      and n.verified_block = s.block_number and n.verified_block_hash = s.block_hash
  left join starknet.strk20_note_reservations r on r.note_id = n.note_id
  left join starknet.strk20_operations o on o.transaction_hash = n.created_tx_hash
      and o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED')
  where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
      and a.status = 'ACTIVE' and not a.frozen
  group by a.id, s.account_id, s.checked_at, s.block_number
$$;

revoke all on function starknet.strk20_savings_balance_split(uuid) from public;
grant execute on function starknet.strk20_savings_balance_split(uuid) to obiba_app;
