alter table starknet.strk20_savings_settings
  add column authorized_until timestamptz,
  add column daily_units_cap numeric(39,0) check (daily_units_cap > 0);

update starknet.strk20_savings_settings
   set auto_shield = false, authorized_at = null, authorized_passkey_id = null
 where auto_shield;

alter table starknet.strk20_savings_settings
  add constraint strk20_settings_authority check (
    not auto_shield or (authorized_until is not null and daily_units_cap is not null and daily_units_cap >= max_units)
  );

drop function if exists starknet.set_strk20_auto_shield(uuid, boolean, numeric, numeric, numeric, numeric);

create function starknet.set_strk20_auto_shield(p_account uuid, p_enabled boolean, p_min numeric, p_max numeric,
  p_max_gas numeric, p_max_pool numeric, p_daily numeric, p_days integer)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_passkey uuid;
begin
  if p_enabled and (p_daily is null or p_daily < p_max or p_days is null or p_days < 1 or p_days > 365) then
    return false;
  end if;
  select p.passkey_id into v_passkey from starknet.account_provisioning p
  where p.account_id = p_account and p.owner_uid = ops.current_uid()
    and exists (select 1 from starknet.savings_passkey(p_account))
    and exists (select 1 from starknet.savings_key_backups b where b.account_id = p_account and b.passkey_id = p.passkey_id);
  if v_passkey is null then return false; end if;
  insert into starknet.strk20_savings_settings(account_id, auto_shield, min_units, max_units, max_gas_fee, max_pool_fee,
      authorized_at, authorized_passkey_id, authorized_until, daily_units_cap, updated_at)
    values (p_account, p_enabled, p_min, p_max, p_max_gas, p_max_pool,
      case when p_enabled then statement_timestamp() end, case when p_enabled then v_passkey end,
      case when p_enabled then statement_timestamp() + make_interval(days => p_days) end,
      case when p_enabled then p_daily end, statement_timestamp())
    on conflict (account_id) do update set auto_shield = excluded.auto_shield, min_units = excluded.min_units,
      max_units = excluded.max_units, max_gas_fee = excluded.max_gas_fee, max_pool_fee = excluded.max_pool_fee,
      authorized_at = excluded.authorized_at, authorized_passkey_id = excluded.authorized_passkey_id,
      authorized_until = excluded.authorized_until, daily_units_cap = excluded.daily_units_cap,
      updated_at = statement_timestamp();
  insert into audit.log (actor, action, target, outcome, details)
    values (ops.current_uid(), 'savings.auto_shield', p_account::text, 'ALLOWED',
            jsonb_build_object('enabled', p_enabled, 'days', case when p_enabled then p_days end));
  return true;
end $$;

revoke all on function starknet.set_strk20_auto_shield(uuid, boolean, numeric, numeric, numeric, numeric, numeric, integer) from public;
grant execute on function starknet.set_strk20_auto_shield(uuid, boolean, numeric, numeric, numeric, numeric, numeric, integer) to obiba_app;

drop function if exists starknet.strk20_auto_shield_state(uuid);

create function starknet.strk20_auto_shield_state(p_account uuid)
returns table (auto_shield boolean, min_units text, max_units text, pending_count integer,
  authorized_until timestamptz, daily_units_cap text, spent_today text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(s.auto_shield, false), coalesce(s.min_units, 0)::text, coalesce(s.max_units, 0)::text,
    (select count(*)::integer from starknet.strk20_autoshield_queue q
     where q.account_id = a.id and q.state in ('PENDING', 'PREPARED')),
    s.authorized_until, coalesce(s.daily_units_cap, 0)::text,
    coalesce((select sum(o.amount_units) from starknet.strk20_operations o
      where o.account_id = a.id and o.direction = 'SHIELD'
        and o.state in ('PREPARED', 'SUBMISSION_UNKNOWN', 'SUBMITTED', 'RECONCILED')
        and o.created_at >= date_trunc('day', statement_timestamp())), 0)::text
  from starknet.accounts a
  left join starknet.strk20_savings_settings s on s.account_id = a.id
  where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
    and a.status = 'ACTIVE' and not a.frozen
$$;

revoke all on function starknet.strk20_auto_shield_state(uuid) from public;
grant execute on function starknet.strk20_auto_shield_state(uuid) to obiba_app;
