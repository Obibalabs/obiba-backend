create table starknet.savings_key_backups (
  account_id uuid primary key references starknet.accounts(id),
  passkey_id uuid not null references identity.passkeys(id),
  tongo_x text not null check (tongo_x ~ '^0x[0-9a-f]{1,64}$'),
  tongo_y text not null check (tongo_y ~ '^0x[0-9a-f]{1,64}$'),
  wrapped_key text not null check (wrapped_key ~ '^[A-Za-z0-9+/]{64}$'),
  wrap_iv text not null check (wrap_iv ~ '^[A-Za-z0-9+/]{16}$')
);
alter table starknet.savings_key_backups enable row level security;

create function starknet.savings_passkey(p_account_id uuid)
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
    and a.status <> 'ARCHIVED' and d.status = 'active' and k.status = 'active'
    and (k.usable_at is null or k.usable_at <= statement_timestamp());
$$;
revoke all on function starknet.savings_passkey(uuid) from public;
grant execute on function starknet.savings_passkey(uuid) to obiba_app;

create function starknet.save_savings_key_backup(p_account uuid, p_x text, p_y text, p_wrapped text, p_iv text)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_passkey uuid;
begin
  select p.passkey_id into v_passkey from starknet.account_provisioning p
  where p.account_id = p_account and p.owner_uid = ops.current_uid()
    and exists (select 1 from starknet.savings_passkey(p_account));
  if v_passkey is null then return false; end if;
  insert into starknet.savings_key_backups(account_id, passkey_id, tongo_x, tongo_y, wrapped_key, wrap_iv)
    values (p_account, v_passkey, p_x, p_y, p_wrapped, p_iv)
    on conflict (account_id) do nothing;
  return exists (
    select 1 from starknet.savings_key_backups b
    where b.account_id = p_account and b.passkey_id = v_passkey and b.tongo_x = p_x and b.tongo_y = p_y
  );
end $$;
revoke all on function starknet.save_savings_key_backup(uuid, text, text, text, text) from public;
grant execute on function starknet.save_savings_key_backup(uuid, text, text, text, text) to obiba_app;
