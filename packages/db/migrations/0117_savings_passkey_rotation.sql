create table starknet.passkey_rotations (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references starknet.accounts(id),
  owner_uid text not null,
  from_passkey_id uuid not null references identity.passkeys(id),
  to_passkey_id uuid not null references identity.passkeys(id),
  to_x text not null check (to_x ~ '^0x[0-9a-f]{1,64}$'),
  to_y text not null check (to_y ~ '^0x[0-9a-f]{1,64}$'),
  digest text not null unique check (digest ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  transaction jsonb,
  wrapped_key text check (wrapped_key ~ '^[A-Za-z0-9+/]{64}$'),
  wrap_iv text check (wrap_iv ~ '^[A-Za-z0-9+/]{16}$'),
  state text not null default 'PREPARED' check (state in ('PREPARED', 'AUTHORIZED', 'SUBMITTED', 'COMPLETE', 'FAILED')),
  tx_hash text check (tx_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  funding_tx_hash text check (funding_tx_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  funding_started_at timestamptz,
  expires_at timestamptz not null default now() + interval '10 minutes',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (from_passkey_id <> to_passkey_id),
  check ((wrapped_key is null) = (wrap_iv is null)),
  check (state in ('COMPLETE', 'FAILED') or transaction is not null)
);
create unique index passkey_rotations_one_open on starknet.passkey_rotations(account_id) where state in ('AUTHORIZED', 'SUBMITTED');
create unique index passkey_rotations_one_prepared on starknet.passkey_rotations(account_id) where state = 'PREPARED';
create index passkey_rotations_owner on starknet.passkey_rotations(owner_uid, created_at);

alter table starknet.passkey_rotations enable row level security;
create policy worker_all on starknet.passkey_rotations for all to obiba_worker using (true) with check (true);
grant select, update on starknet.passkey_rotations to obiba_worker;

create function starknet.savings_in_flight(p_account uuid)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from starknet.strk20_operations o
                  where (o.account_id = p_account or o.recipient_id = p_account)
                    and (o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED')
                      or (o.state = 'PREPARED' and o.reservation_expires_at > statement_timestamp())))
      or exists (select 1 from starknet.operations o
                  where o.account_id = p_account and o.status in ('QUEUED', 'SUBMITTED', 'FAILED_RETRYABLE', 'RECOVERY_REQUIRED'))
      or exists (select 1 from ops.network_draws d
                  where d.starknet_account_id = p_account and d.state in ('AUTHORIZED', 'SUBMITTED', 'REVIEW'))
      or exists (select 1 from starknet.savings_returns r where r.account_id = p_account and r.state = 'QUEUED');
$$;
revoke all on function starknet.savings_in_flight(uuid) from public;
grant execute on function starknet.savings_in_flight(uuid) to obiba_worker;

create function starknet.passkey_savings_state(p_uid text, p_device text)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with key as (
    select k.id from identity.passkeys k where k.uid = p_uid and k.device_public_key = p_device
  ), bound as (
    select a.id, a.public_balance_units from starknet.account_provisioning p
      join key on key.id = p.passkey_id
      join starknet.accounts a on a.id = p.account_id and a.owner_uid = p.owner_uid
     where p.owner_uid = p_uid and a.status <> 'ARCHIVED'
  )
  select case
    when exists (select 1 from starknet.passkey_rotations r join key on key.id in (r.from_passkey_id, r.to_passkey_id)
                  where r.owner_uid = p_uid and r.state in ('AUTHORIZED', 'SUBMITTED')) then 'MOVING'
    when not exists (select 1 from bound) then 'NONE'
    when exists (
      select 1 from bound b
       where b.public_balance_units > 0
          or starknet.savings_in_flight(b.id)
          or exists (select 1 from starknet.strk20_notes n where n.account_id = b.id and n.spent_block is null)
          or exists (select 1 from starknet.deposit_tracking d where d.account_id = b.id and d.status in ('SUBMITTED', 'PENDING', 'CONFIRMED', 'PROCESSING'))
          or exists (select 1 from starknet.operations o where o.account_id = b.id and o.status = 'CONFIRMED'
                      and (o.operation_type like 'CONFIDENTIAL_%' or o.operation_type in ('DEPOSIT_SHIELD', 'SHIELDED_POOL_CLAIM')))
          or ((exists (select 1 from starknet.savings_key_backups s where s.account_id = b.id)
              or exists (select 1 from starknet.strk20_operations o where o.account_id = b.id or o.recipient_id = b.id))
            and not exists (select 1 from starknet.strk20_viewing_keys v where v.account_id = b.id and v.revoked_at is null))
    ) then 'HOLDS'
    else 'EMPTY' end;
$$;
revoke all on function starknet.passkey_savings_state(text, text) from public;
grant execute on function starknet.passkey_savings_state(text, text) to obiba_worker, obiba_guardian_ro;
grant usage on schema starknet to obiba_guardian_ro;

create function starknet.my_passkey_savings_state(p_device text)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select starknet.passkey_savings_state(ops.current_uid(), p_device);
$$;
revoke all on function starknet.my_passkey_savings_state(text) from public;
grant execute on function starknet.my_passkey_savings_state(text) to obiba_app;

create function starknet.savings_rotation_source()
returns table(account_id uuid, account_address text, credential_id text, device_public_key text, prf_salt text, wrapped_key text, wrap_iv text,
  holds boolean, in_flight boolean, moving boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.id, a.smart_account_address, k.credential_id, k.device_public_key, k.prf_salt, b.wrapped_key, b.wrap_iv, starknet.passkey_savings_state(a.owner_uid, k.device_public_key) = 'HOLDS',
         starknet.savings_in_flight(a.id),
         exists (select 1 from starknet.passkey_rotations r where r.account_id = a.id and r.state in ('AUTHORIZED', 'SUBMITTED'))
  from starknet.accounts a
  join starknet.account_provisioning p on p.account_id = a.id and p.owner_uid = a.owner_uid
  join identity.passkeys k on k.id = p.passkey_id and k.uid = a.owner_uid
  left join starknet.savings_key_backups b on b.account_id = a.id and b.passkey_id = k.id
  where a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL' and a.stark_public_key = '0x0'
    and a.passkey_enabled and a.status = 'ACTIVE' and not a.frozen;
$$;
revoke all on function starknet.savings_rotation_source() from public;
grant execute on function starknet.savings_rotation_source() to obiba_app;

create function starknet.prepare_passkey_rotation(p_account uuid, p_credential text, p_x text, p_y text, p_digest text, p_transaction jsonb)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_from uuid;
  v_to uuid;
begin
  select p.passkey_id into v_from from starknet.accounts a
    join starknet.account_provisioning p on p.account_id = a.id and p.owner_uid = a.owner_uid
   where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL' and a.stark_public_key = '0x0'
     and a.passkey_enabled and a.status = 'ACTIVE' and not a.frozen
   for update of a;
  select k.id into v_to from identity.passkeys k
    join identity.devices d on d.public_key = k.device_public_key and d.uid = k.uid and d.status = 'active'
   where k.uid = ops.current_uid() and k.credential_id = p_credential and k.status = 'active';
  if v_from is null or v_to is null or v_from = v_to or starknet.savings_in_flight(p_account)
     or exists (select 1 from starknet.passkey_rotations r where r.account_id = p_account and r.state in ('AUTHORIZED', 'SUBMITTED')) then
    return false;
  end if;
  delete from starknet.passkey_rotations where account_id = p_account and state = 'PREPARED';
  insert into starknet.passkey_rotations(account_id, owner_uid, from_passkey_id, to_passkey_id, to_x, to_y, digest, transaction)
    values (p_account, ops.current_uid(), v_from, v_to, p_x, p_y, p_digest, p_transaction);
  return true;
end $$;
revoke all on function starknet.prepare_passkey_rotation(uuid, text, text, text, text, jsonb) from public;
grant execute on function starknet.prepare_passkey_rotation(uuid, text, text, text, text, jsonb) to obiba_app;

create function starknet.prepared_passkey_rotation(p_digest text)
returns table(account_address text, credential_id text, public_key text, counter bigint, transports text[], has_backup boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.smart_account_address, k.credential_id, k.public_key, k.counter::bigint, k.transports::text[],
         exists (select 1 from starknet.savings_key_backups b where b.account_id = a.id)
  from starknet.passkey_rotations r
  join starknet.accounts a on a.id = r.account_id
  join identity.passkeys k on k.id = r.to_passkey_id and k.status = 'active'
  where r.digest = p_digest and r.owner_uid = ops.current_uid() and r.state = 'PREPARED' and r.expires_at > statement_timestamp();
$$;
revoke all on function starknet.prepared_passkey_rotation(text) from public;
grant execute on function starknet.prepared_passkey_rotation(text) to obiba_app;

create function starknet.authorize_passkey_rotation(p_digest text, p_signature jsonb, p_wrapped text, p_iv text)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  r starknet.passkey_rotations;
begin
  select * into r from starknet.passkey_rotations
   where digest = p_digest and owner_uid = ops.current_uid() and state = 'PREPARED' and expires_at > statement_timestamp()
   for update;
  if r.id is null or starknet.savings_in_flight(r.account_id)
     or not exists (select 1 from starknet.account_provisioning p where p.account_id = r.account_id and p.passkey_id = r.from_passkey_id)
     or not exists (select 1 from identity.passkeys k
          join identity.devices d on d.public_key = k.device_public_key and d.uid = k.uid and d.status = 'active'
          where k.id = r.to_passkey_id and k.uid = r.owner_uid and k.status = 'active')
     or (p_wrapped is not null) <> exists (select 1 from starknet.savings_key_backups b where b.account_id = r.account_id)
     or (select count(*) from starknet.passkey_rotations t where t.account_id = r.account_id and t.state in ('COMPLETE', 'FAILED')
          and t.funding_started_at is not null and t.created_at > now() - interval '24 hours') >= 3 then
    return false;
  end if;
  update starknet.passkey_rotations
     set state = 'AUTHORIZED', transaction = jsonb_set(transaction, '{signature}', p_signature), wrapped_key = p_wrapped, wrap_iv = p_iv, updated_at = now()
   where id = r.id;
  insert into audit.log(actor, action, target, outcome, details)
    values (r.owner_uid, 'savings.passkey.rotate', r.account_id::text, 'ALLOWED', jsonb_build_object('rotation', r.id));
  return true;
end $$;
revoke all on function starknet.authorize_passkey_rotation(text, jsonb, text, text) from public;
grant execute on function starknet.authorize_passkey_rotation(text, jsonb, text, text) to obiba_app;

create function starknet.passkey_rotation_state(p_digest text)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.state from starknet.passkey_rotations r where r.digest = p_digest and r.owner_uid = ops.current_uid();
$$;
revoke all on function starknet.passkey_rotation_state(text) from public;
grant execute on function starknet.passkey_rotation_state(text) to obiba_app;

create function starknet.settle_passkey_rotation(p_id uuid, p_moved boolean)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  r starknet.passkey_rotations;
begin
  select * into r from starknet.passkey_rotations where id = p_id and state in ('AUTHORIZED', 'SUBMITTED') for update;
  if r.id is null then return false; end if;
  if p_moved then
    update starknet.account_provisioning set passkey_id = r.to_passkey_id
     where account_id = r.account_id and passkey_id = r.from_passkey_id;
    if not found then raise exception 'savings passkey binding changed'; end if;
    update starknet.accounts set passkey_x = r.to_x, passkey_y = r.to_y, updated_at = now() where id = r.account_id;
    if r.wrapped_key is not null then
      update starknet.savings_key_backups set passkey_id = r.to_passkey_id, wrapped_key = r.wrapped_key, wrap_iv = r.wrap_iv
       where account_id = r.account_id and passkey_id = r.from_passkey_id;
      if not found then raise exception 'savings key backup changed'; end if;
    end if;
    update starknet.strk20_savings_settings set authorized_passkey_id = r.to_passkey_id, updated_at = now()
     where account_id = r.account_id and authorized_passkey_id = r.from_passkey_id;
    update starknet.strk20_approvals set state = 'SUPERSEDED', settled_at = now()
     where user_id = r.owner_uid and state = 'PENDING';
    update starknet.savings_returns set state = 'EXPIRED', call_payload = null, settled_at = now()
     where account_id = r.account_id and state = 'AUTHORIZED';
  end if;
  update starknet.passkey_rotations
     set state = case when p_moved then 'COMPLETE' else 'FAILED' end, transaction = null, wrapped_key = null, wrap_iv = null, updated_at = now()
   where id = r.id;
  insert into audit.log(actor, action, target, outcome, details)
    values ('worker', 'savings.passkey.rotate', r.account_id::text, case when p_moved then 'ALLOWED' else 'FAILED' end,
            jsonb_build_object('rotation', r.id, 'tx', r.tx_hash));
  return true;
end $$;
revoke all on function starknet.settle_passkey_rotation(uuid, boolean) from public;
grant execute on function starknet.settle_passkey_rotation(uuid, boolean) to obiba_worker;
