create or replace function starknet.strk20_savings_history(p_account uuid)
returns table(id uuid, direction text, amount_units text, state text, tx_hash text, updated_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.id, case when o.recipient_id = a.id then 'RECEIVED' else o.direction end,
    o.amount_units::text,
    case when o.state = 'SUBMITTED' and o.l2_confirmed_at is not null then 'L2_CONFIRMED'
         when o.state = 'PREPARED' and o.reservation_expires_at <= now() then 'EXPIRED' else o.state end,
    o.transaction_hash, o.created_at
  from starknet.accounts a join starknet.strk20_operations o on o.account_id = a.id
      or (o.recipient_id = a.id and (o.state = 'RECONCILED' or (o.state = 'SUBMITTED' and o.l2_confirmed_at is not null)))
  where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
    and a.status = 'ACTIVE' and not a.frozen
  order by o.created_at desc, o.id desc limit 50
$$;

create function starknet.savings_history_people(p_account uuid, p_operations uuid[])
returns table(id uuid, person text, requested boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.id, coalesce(nullif('@' || u.handle, '@'), u.display_name),
    exists (select 1 from ops.money_request_private_payments x where x.savings_operation_id = o.id)
  from starknet.accounts a
  join starknet.strk20_operations o on (o.account_id = a.id or o.recipient_id = a.id) and o.direction = 'TRANSFER'
  join starknet.accounts other on other.id = case when o.account_id = a.id then o.recipient_id else o.account_id end
  join identity.users u on u.uid = other.owner_uid
  where a.id = p_account and a.owner_uid = ops.current_uid() and o.id = any(p_operations)
$$;
revoke all on function starknet.savings_history_people(uuid, uuid[]) from public;
grant execute on function starknet.savings_history_people(uuid, uuid[]) to obiba_app;
