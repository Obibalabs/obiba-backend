alter table chain.accounts add column contract_version smallint not null default 1 check (contract_version in (1, 2));

alter table ops.prepared_ops add column signed_call jsonb;
alter table ops.prepared_ops add constraint prepared_ops_one_authorization check (signed_delegate is null or signed_call is null);

grant select (public_key) on identity.passkeys to obiba_guardian_ro;

create function ops.provisioning_passkey(p_uid text)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.public_key
    from identity.passkeys p
   where p.uid = p_uid and p.status <> 'revoked'
   order by p.created_at
   limit 1;
$$;
revoke all on function ops.provisioning_passkey(text) from public;
grant execute on function ops.provisioning_passkey(text) to obiba_worker;

alter table ops.account_calls add column signed_call jsonb;
alter table ops.account_calls add constraint account_calls_one_authorization check (signed_delegate is null or signed_call is null);
alter table ops.account_calls drop constraint account_calls_method_check;
alter table ops.account_calls add constraint account_calls_method_check
  check (method in ('set_limit', 'add_token', 'add_device', 'remove_device', 'cancel_recovery', 'change'));
grant update (signed_call) on ops.account_calls to obiba_app;
