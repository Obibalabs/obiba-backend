alter table ops.payroll_payouts add column if not exists provider_id text
  check (provider_id is null or provider_id ~ '^[a-z0-9][a-z0-9-]{2,40}$');

create function starknet.business_payout_recipient(p_business_id text, p_recipient_uid text)
returns table(savings_account_id uuid, account_address text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select s.id, s.smart_account_address
    from identity.users u
    join starknet.accounts s on s.owner_uid = u.uid
   where u.uid = p_recipient_uid
     and u.status = 'active'
     and s.account_class = 'PERSONAL'
     and s.business_id is null
     and s.status = 'ACTIVE'
     and s.gateway_admitted
     and s.can_receive
     and not s.frozen
     and ops.current_uid() is not null
     and (ops.business_can(p_business_id, ops.current_uid(), 'payroll.prepare')
          or ops.business_can(p_business_id, ops.current_uid(), 'treasury.manage'))
   limit 1;
$$;

revoke all on function starknet.business_payout_recipient(text, text) from public;
grant execute on function starknet.business_payout_recipient(text, text) to obiba_app;

create function ops.business_confidential_payouts(p_business_id text, p_limit integer default 25)
returns table(
  payout_id uuid,
  run_id uuid,
  rail text,
  provider_id text,
  units numeric,
  status text,
  wait_reason text,
  failure text,
  tx_hash text,
  created_at timestamptz,
  updated_at timestamptz,
  completed_at timestamptz
)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if not (ops.business_can(p_business_id, v_me, 'payroll.view') or ops.business_can(p_business_id, v_me, 'treasury.manage')) then
    raise exception 'BUSINESS_FORBIDDEN';
  end if;
  return query
    select p.payout_id, p.run_id, p.rail, p.provider_id, p.units, p.status, p.wait_reason, p.failure, p.tx_hash,
           p.created_at, p.updated_at, p.completed_at
      from ops.payroll_payouts p
     where p.business_id = p_business_id
       and p.rail = 'CONFIDENTIAL'
     order by p.created_at desc
     limit greatest(1, least(coalesce(p_limit, 25), 100));
end $$;

revoke all on function ops.business_confidential_payouts(text, integer) from public;
grant execute on function ops.business_confidential_payouts(text, integer) to obiba_app;

create function ops.business_confidential_payout_totals(p_business_id text)
returns table(
  in_flight_count integer,
  in_flight_units numeric,
  waiting_count integer,
  failed_count integer,
  delivered_count integer,
  delivered_units numeric,
  oldest_in_flight timestamptz
)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if not (ops.business_can(p_business_id, v_me, 'payroll.view') or ops.business_can(p_business_id, v_me, 'treasury.manage')) then
    raise exception 'BUSINESS_FORBIDDEN';
  end if;
  return query
    select count(*) filter (where p.status in ('PENDING', 'SHIELDING'))::integer,
           coalesce(sum(p.units) filter (where p.status in ('PENDING', 'SHIELDING')), 0),
           count(*) filter (where p.status in ('PENDING', 'SHIELDING') and p.wait_reason is not null)::integer,
           count(*) filter (where p.status = 'FAILED')::integer,
           count(*) filter (where p.status = 'COMPLETED')::integer,
           coalesce(sum(p.units) filter (where p.status = 'COMPLETED'), 0),
           min(p.created_at) filter (where p.status in ('PENDING', 'SHIELDING'))
      from ops.payroll_payouts p
     where p.business_id = p_business_id
       and p.rail = 'CONFIDENTIAL';
end $$;

revoke all on function ops.business_confidential_payout_totals(text) from public;
grant execute on function ops.business_confidential_payout_totals(text) to obiba_app;

create function bridge.set_payroll_payout_provider(p_payout_id uuid, p_provider_id text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.payroll_payouts;
begin
  if p_payout_id is null or p_provider_id is null or p_provider_id !~ '^[a-z0-9][a-z0-9-]{2,40}$' then
    return 'INVALID';
  end if;
  select * into v_row from ops.payroll_payouts p where p.payout_id = p_payout_id for update;
  if v_row.payout_id is null then return 'NOT_FOUND'; end if;
  if v_row.provider_id is not null then
    return case when v_row.provider_id = p_provider_id then 'OK' else 'CONFLICT' end;
  end if;
  if v_row.status not in ('PENDING', 'SHIELDING') then return 'CONFLICT'; end if;
  update ops.payroll_payouts set provider_id = p_provider_id, updated_at = now() where payout_id = p_payout_id;
  return 'OK';
end $$;

revoke all on function bridge.set_payroll_payout_provider(uuid, text) from public;
grant execute on function bridge.set_payroll_payout_provider(uuid, text) to obiba_confidential_bridge;
