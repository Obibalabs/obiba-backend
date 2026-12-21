create table starknet.strk20_savings_settings (
  account_id uuid primary key references starknet.accounts(id),
  auto_shield boolean not null default false,
  min_units numeric(39,0) not null default 1000000 check (min_units > 0),
  max_units numeric(39,0) not null default 1000000000 check (max_units > 0),
  max_gas_fee numeric(39,0) not null default 0 check (max_gas_fee >= 0),
  max_pool_fee numeric(39,0) not null default 0 check (max_pool_fee >= 0),
  authorized_at timestamptz,
  authorized_passkey_id uuid references identity.passkeys(id),
  updated_at timestamptz not null default now(),
  check (max_units >= min_units),
  check (not auto_shield or (authorized_at is not null and authorized_passkey_id is not null))
);

create table starknet.strk20_autoshield_queue (
  deposit_id uuid primary key references starknet.deposit_tracking(id),
  account_id uuid not null references starknet.accounts(id),
  amount_units numeric(39,0) not null check (amount_units > 0),
  request_key uuid not null unique,
  state text not null default 'PENDING' check (state in ('PENDING', 'PREPARED', 'SETTLED', 'SKIPPED')),
  operation_id uuid references starknet.strk20_operations(id),
  skip_reason text,
  attempts integer not null default 0 check (attempts >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((state in ('PREPARED', 'SETTLED')) = (operation_id is not null)),
  check ((state = 'SKIPPED') = (skip_reason is not null))
);

create index strk20_autoshield_pending on starknet.strk20_autoshield_queue(updated_at)
  where state = 'PENDING';

alter table starknet.strk20_savings_settings enable row level security;
alter table starknet.strk20_autoshield_queue enable row level security;

create policy strk20_settings_worker on starknet.strk20_savings_settings for all to obiba_worker using (true) with check (true);
create policy strk20_autoshield_worker on starknet.strk20_autoshield_queue for all to obiba_worker using (true) with check (true);
create policy strk20_settings_owner on starknet.strk20_savings_settings for select to obiba_app
  using (exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()));

grant select, insert, update on starknet.strk20_savings_settings to obiba_worker;
grant select, insert, update on starknet.strk20_autoshield_queue to obiba_worker;
grant select on starknet.strk20_savings_settings to obiba_app;

create function starknet.set_strk20_auto_shield(p_account uuid, p_enabled boolean, p_min numeric, p_max numeric,
  p_max_gas numeric, p_max_pool numeric)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_passkey uuid;
begin
  select p.passkey_id into v_passkey from starknet.account_provisioning p
  where p.account_id = p_account and p.owner_uid = ops.current_uid()
    and exists (select 1 from starknet.savings_passkey(p_account))
    and exists (select 1 from starknet.savings_key_backups b where b.account_id = p_account and b.passkey_id = p.passkey_id);
  if v_passkey is null then return false; end if;
  insert into starknet.strk20_savings_settings(account_id, auto_shield, min_units, max_units, max_gas_fee, max_pool_fee,
      authorized_at, authorized_passkey_id, updated_at)
    values (p_account, p_enabled, p_min, p_max, p_max_gas, p_max_pool,
      case when p_enabled then statement_timestamp() end, case when p_enabled then v_passkey end, statement_timestamp())
    on conflict (account_id) do update set auto_shield = excluded.auto_shield, min_units = excluded.min_units,
      max_units = excluded.max_units, max_gas_fee = excluded.max_gas_fee, max_pool_fee = excluded.max_pool_fee,
      authorized_at = excluded.authorized_at, authorized_passkey_id = excluded.authorized_passkey_id,
      updated_at = statement_timestamp();
  return true;
end $$;

revoke all on function starknet.set_strk20_auto_shield(uuid, boolean, numeric, numeric, numeric, numeric) from public;
grant execute on function starknet.set_strk20_auto_shield(uuid, boolean, numeric, numeric, numeric, numeric) to obiba_app;

create function starknet.strk20_auto_shield_state(p_account uuid)
returns table (auto_shield boolean, min_units text, max_units text, pending_count integer)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(s.auto_shield, false), coalesce(s.min_units, 0)::text, coalesce(s.max_units, 0)::text,
    (select count(*)::integer from starknet.strk20_autoshield_queue q
     where q.account_id = a.id and q.state in ('PENDING', 'PREPARED'))
  from starknet.accounts a
  left join starknet.strk20_savings_settings s on s.account_id = a.id
  where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
    and a.status = 'ACTIVE' and not a.frozen
$$;

revoke all on function starknet.strk20_auto_shield_state(uuid) from public;
grant execute on function starknet.strk20_auto_shield_state(uuid) to obiba_app;
