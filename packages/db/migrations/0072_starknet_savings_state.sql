alter table starknet.strk20_notes add column created_tx_hash text
  check (created_tx_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$');

create table starknet.strk20_note_snapshots (
  account_id uuid primary key references starknet.accounts(id),
  block_number bigint not null check (block_number >= 0),
  block_hash text not null check (block_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  checked_at timestamptz not null default now()
);

alter table starknet.strk20_note_snapshots enable row level security;
create policy strk20_snapshots_worker on starknet.strk20_note_snapshots for all to obiba_worker using (true) with check (true);
grant select, insert, update on starknet.strk20_note_snapshots to obiba_worker;

create function starknet.strk20_savings_balance(p_account uuid)
returns table (available_units text, pending_units text, verified_at timestamptz)
language sql stable security definer set search_path = pg_catalog as $$
  select case when s.account_id is null or s.checked_at < now() - interval '2 minutes' then null else
           coalesce(sum(n.amount_units) filter (where n.created_block <= s.block_number - 10
             and r.note_id is null and o.id is null), 0)::text end,
         case when s.account_id is null or s.checked_at < now() - interval '2 minutes' then null else
           coalesce(sum(n.amount_units) filter (where n.created_block > s.block_number - 10
             or r.note_id is not null or o.id is not null), 0)::text end, s.checked_at
  from starknet.accounts a
  left join starknet.strk20_note_snapshots s on s.account_id = a.id
  left join starknet.strk20_notes n on n.account_id = a.id and n.spent_block is null
      and n.verified_block = s.block_number and n.verified_block_hash = s.block_hash
  left join starknet.strk20_note_reservations r on r.note_id = n.note_id
  left join starknet.strk20_operations o on o.transaction_hash = n.created_tx_hash
      and o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED')
  where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
      and a.status = 'ACTIVE' and not a.frozen and a.asset_contract in
      ('0x512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343',
       '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343')
  group by a.id, s.account_id, s.checked_at, s.block_number
$$;

create function starknet.strk20_savings_history(p_account uuid)
returns table (id uuid, direction text, amount_units text, state text, tx_hash text, updated_at timestamptz)
language sql stable security definer set search_path = pg_catalog as $$
  select o.id, case when o.recipient_id = a.id then 'RECEIVED' else o.direction end,
    o.amount_units::text, o.state, o.transaction_hash, o.updated_at
  from starknet.accounts a join starknet.strk20_operations o on o.account_id = a.id
      or (o.recipient_id = a.id and o.state = 'RECONCILED')
  where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
    and a.status = 'ACTIVE' and not a.frozen
  order by o.updated_at desc, o.id desc limit 50
$$;

revoke all on function starknet.strk20_savings_balance(uuid), starknet.strk20_savings_history(uuid) from public;
grant execute on function starknet.strk20_savings_balance(uuid), starknet.strk20_savings_history(uuid) to obiba_app;
