alter table identity.passkeys add column activated_at timestamptz;

update identity.passkeys p
   set activated_at = p.created_at
 where p.status = 'active'
    or (p.status = 'revoked' and (
      p.last_used_at is not null
      or not exists (
        select 1 from ops.device_grants g
          join ops.account_calls a on a.call_id = g.call_id
         where g.uid = p.uid and g.kind = 'passkey_enroll' and g.ref = p.credential_id and a.status <> 'SETTLED')));

create function identity.mark_passkey_activated() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if new.status = 'active' and new.activated_at is null then
    new.activated_at := now();
  end if;
  return new;
end $$;

create trigger passkey_activated before insert or update of status on identity.passkeys
  for each row execute function identity.mark_passkey_activated();

update identity.passkeys p
   set usable_at = null
 where p.status in ('pending', 'active') and p.usable_at > now()
   and not exists (
     select 1 from identity.passkeys e
      where e.uid = p.uid and e.id <> p.id and e.activated_at is not null and e.created_at <= p.created_at)
   and not exists (select 1 from ops.recoveries r where r.uid = p.uid and r.status = 'COMPLETED');

create or replace function starknet.savings_passkey(p_account_id uuid)
returns table(credential_id text, prf_salt text, wrapped_key text, wrap_iv text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select k.credential_id, k.prf_salt, b.wrapped_key, b.wrap_iv
  from starknet.accounts a
  join starknet.account_provisioning p on p.account_id = a.id and p.owner_uid = a.owner_uid
  join identity.passkeys k on k.id = p.passkey_id and k.uid = a.owner_uid
  join identity.devices d on d.public_key = k.device_public_key and d.uid = k.uid
  left join starknet.savings_key_backups b on b.account_id = a.id and b.passkey_id = k.id
  where a.id = p_account_id and a.owner_uid = ops.current_uid()
    and a.account_class = 'PERSONAL' and a.stark_public_key = '0x0' and a.passkey_enabled
    and a.status <> 'ARCHIVED' and d.status = 'active' and k.status = 'active';
$$;

create function starknet.savings_spending_held(p_account_id uuid)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from starknet.accounts a
    join starknet.account_provisioning p on p.account_id = a.id and p.owner_uid = a.owner_uid
    join identity.passkeys k on k.id = p.passkey_id and k.uid = a.owner_uid
    where a.id = p_account_id and a.owner_uid = ops.current_uid() and k.usable_at > statement_timestamp());
$$;
revoke all on function starknet.savings_spending_held(uuid) from public;
grant execute on function starknet.savings_spending_held(uuid) to obiba_app;
