alter table ops.deposits
  add column shielding_next_at timestamptz,
  add column shielding_claimed_at timestamptz,
  add column shielding_batch text check (shielding_batch is null or shielding_batch ~ '^[0-9a-f]{24}$');

create function ops.shieldable_deposit(d ops.deposits)
returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select d.destination_chain = 'stellar' and d.requires_shielding and coalesce(d.privacy_mode, 'public') = 'confidential'
     and d.destination_tx_hash is not null and coalesce(d.actual_settled_amount, 0) > 0;
$$;

update ops.deposits d
   set status = 'SHIELDING_PENDING', shielding_status = 'PENDING', shielding_error = null, shielding_next_at = now(), updated_at = now()
 where d.status = 'SHIELDING_FAILED' and ops.shieldable_deposit(d);

create index deposits_shield_due on ops.deposits(shielding_next_at) where status = 'SHIELDING_PENDING' and shielding_claimed_at is null;

create function bridge.due_shield_deposits(p_limit integer)
returns table(deposit_id uuid, uid text, settled_units text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select d.id, d.uid, d.actual_settled_amount::text
    from ops.deposits d
   where d.status = 'SHIELDING_PENDING' and d.shielding_claimed_at is null and ops.shieldable_deposit(d)
     and coalesce(d.shielding_next_at, '-infinity'::timestamptz) <= now()
   order by d.shielding_next_at nulls first, d.updated_at
   limit greatest(least(coalesce(p_limit, 20), 100), 1);
$$;

create function bridge.claim_shield_deposit(p_deposit_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_d ops.deposits;
begin
  select * into v_d from ops.deposits d where d.id = p_deposit_id for update;
  if v_d.id is null or not ops.shieldable_deposit(v_d) then return 'NOT_FOUND'; end if;
  if v_d.status <> 'SHIELDING_PENDING' then return v_d.status; end if;
  if v_d.shielding_claimed_at is not null then return 'OK'; end if;
  update ops.deposits
     set shielding_claimed_at = now(), shielding_attempts = shielding_attempts + 1, shielding_error = null, updated_at = now()
   where id = p_deposit_id;
  return 'OK';
end $$;

create function bridge.complete_shield_deposit(p_deposit_id uuid, p_batch text, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_d ops.deposits;
  v_out record;
begin
  if p_batch is null or p_batch !~ '^[0-9a-f]{24}$' or p_tx_hash is null or p_tx_hash !~ '^[0-9a-f]{64}$' then return 'INVALID'; end if;
  select * into v_d from ops.deposits d where d.id = p_deposit_id for update;
  if v_d.id is null then return 'NOT_FOUND'; end if;
  if v_d.status = 'CREDITED' then
    return case when v_d.shielding_batch = p_batch and v_d.shielding_tx_hash = p_tx_hash then 'OK' else 'CONFLICT' end;
  end if;
  if v_d.status <> 'SHIELDING_PENDING' or v_d.shielding_claimed_at is null then return 'CONFLICT'; end if;
  update ops.deposits set shielding_batch = p_batch where id = p_deposit_id;
  select * into v_out from ops.record_verified_stellar_confidential_deposit(
    v_d.id, v_d.destination_tx_hash, v_d.actual_settled_amount, p_tx_hash, 'stellar-shield:' || p_batch || ':' || v_d.id::text, v_d.actual_settled_amount);
  update ops.deposits set shielding_next_at = null where id = p_deposit_id;
  return 'OK';
end $$;

create function bridge.defer_shield_deposit(p_deposit_id uuid, p_reason text, p_seconds integer)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_d ops.deposits;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then return 'INVALID'; end if;
  select * into v_d from ops.deposits d where d.id = p_deposit_id for update;
  if v_d.id is null then return 'NOT_FOUND'; end if;
  if v_d.status <> 'SHIELDING_PENDING' or v_d.shielding_claimed_at is not null then return 'BUSY'; end if;
  update ops.deposits
     set shielding_error = p_reason,
         shielding_next_at = now() + make_interval(secs => greatest(least(coalesce(p_seconds, 60), 86400), 1)),
         updated_at = now()
   where id = p_deposit_id;
  return 'OK';
end $$;

create function bridge.fail_shield_deposit(p_deposit_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_d ops.deposits;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then return 'INVALID'; end if;
  select * into v_d from ops.deposits d where d.id = p_deposit_id for update;
  if v_d.id is null then return 'NOT_FOUND'; end if;
  if v_d.status <> 'SHIELDING_PENDING' then return v_d.status; end if;
  if v_d.shielding_claimed_at is not null then return 'BUSY'; end if;
  update ops.deposits
     set status = 'SHIELDING_FAILED', shielding_status = 'FAILED', shielding_error = p_reason, shielding_next_at = null, updated_at = now()
   where id = p_deposit_id;
  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
  values (v_d.id, v_d.uid, 'SHIELDING_PENDING', 'SHIELDING_FAILED', 'destination_adapter', null, jsonb_build_object('reason', p_reason));
  return 'OK';
end $$;

create function ops.request_shield_retry(p_deposit_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_d ops.deposits;
begin
  select * into v_d from ops.deposits d where d.id = p_deposit_id and d.uid = ops.current_uid() for update;
  if v_d.id is null then return 'NOT_FOUND'; end if;
  if v_d.status in ('CREDITED', 'CONFIDENTIAL_VERIFIED') then return 'DONE'; end if;
  if v_d.status = 'SHIELDING_PENDING' then
    if v_d.shielding_claimed_at is null then update ops.deposits set shielding_next_at = now() where id = p_deposit_id; end if;
    return 'PENDING';
  end if;
  if v_d.status <> 'SHIELDING_FAILED' or not ops.shieldable_deposit(v_d) then return 'CONFLICT'; end if;
  update ops.deposits
     set status = 'SHIELDING_PENDING', shielding_status = 'PENDING', shielding_error = null, shielding_next_at = now(), updated_at = now()
   where id = p_deposit_id;
  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference) values (v_d.id, v_d.uid, 'SHIELDING_FAILED', 'SHIELDING_PENDING', 'api', 'retry');
  return 'PENDING';
end $$;

create function ops.shielding_reconciliation()
returns table(state text, deposits bigint, settled_units text, oldest timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case when d.status = 'CREDITED' then 'SHIELDED'
              when d.status = 'SHIELDING_PENDING' and d.shielding_claimed_at is not null then 'QUEUED'
              when d.status = 'SHIELDING_PENDING' then 'WAITING'
              else d.status end,
         count(*), coalesce(sum(d.actual_settled_amount), 0)::text, min(d.updated_at)
    from ops.deposits d
   where ops.shieldable_deposit(d) and d.status in ('SHIELDING_PENDING', 'SHIELDING_FAILED', 'CREDITED')
   group by 1;
$$;

revoke all on function ops.shieldable_deposit(ops.deposits), bridge.due_shield_deposits(integer), bridge.claim_shield_deposit(uuid),
  bridge.complete_shield_deposit(uuid, text, text), bridge.defer_shield_deposit(uuid, text, integer), bridge.fail_shield_deposit(uuid, text),
  ops.request_shield_retry(uuid), ops.shielding_reconciliation() from public;
grant execute on function ops.shieldable_deposit(ops.deposits) to obiba_app, obiba_worker, obiba_confidential_bridge, obiba_ops;
grant execute on function bridge.due_shield_deposits(integer), bridge.claim_shield_deposit(uuid), bridge.complete_shield_deposit(uuid, text, text),
  bridge.defer_shield_deposit(uuid, text, integer), bridge.fail_shield_deposit(uuid, text) to obiba_confidential_bridge;
grant execute on function ops.request_shield_retry(uuid) to obiba_app;
grant execute on function ops.shielding_reconciliation() to obiba_ops;
