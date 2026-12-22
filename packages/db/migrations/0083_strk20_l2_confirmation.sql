alter table starknet.strk20_operations add column l2_confirmed_at timestamptz;

create or replace function starknet.strk20_savings_history(p_account uuid)
returns table (id uuid, direction text, amount_units text, state text, tx_hash text, updated_at timestamptz)
language sql stable security definer set search_path = pg_catalog as $$
  select o.id, case when o.recipient_id = a.id then 'RECEIVED' else o.direction end,
    o.amount_units::text,
    case when o.state = 'SUBMITTED' and o.l2_confirmed_at is not null then 'L2_CONFIRMED' else o.state end,
    o.transaction_hash, o.created_at
  from starknet.accounts a join starknet.strk20_operations o on o.account_id = a.id
      or (o.recipient_id = a.id and o.state = 'RECONCILED')
  where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
    and a.status = 'ACTIVE' and not a.frozen
  order by o.created_at desc, o.id desc limit 50
$$;
revoke all on function starknet.strk20_savings_history(uuid) from public;
grant execute on function starknet.strk20_savings_history(uuid) to obiba_app;
