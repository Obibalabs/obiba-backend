alter table ops.recoveries add column cancel_call jsonb;
grant update (cancel_call) on ops.recoveries to obiba_app;

create policy ops_read on identity.passkeys for select to obiba_ops using (true);
create policy ops_write on identity.passkeys for update to obiba_ops using (status = 'pending') with check (status = 'revoked');
grant select (uid, public_key, device_public_key, status) on identity.passkeys to obiba_ops;
grant update (status, wrapped_key, wrap_iv, revoked_at) on identity.passkeys to obiba_ops;

alter table identity.recovery_kits alter column registered_by_device drop not null, alter column device_signature drop not null;
create policy worker_all on identity.recovery_kits for all to obiba_worker using (true) with check (true);
grant select, insert on identity.recovery_kits to obiba_worker;
grant update (status, replaced_at, created_at) on identity.recovery_kits to obiba_worker;
