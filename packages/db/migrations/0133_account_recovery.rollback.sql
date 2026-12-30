revoke select, insert on identity.recovery_kits from obiba_worker;
revoke update (status, replaced_at, created_at) on identity.recovery_kits from obiba_worker;
drop policy worker_all on identity.recovery_kits;
delete from identity.recovery_kits where registered_by_device is null or device_signature is null;
alter table identity.recovery_kits alter column registered_by_device set not null, alter column device_signature set not null;

revoke update (status, wrapped_key, wrap_iv, revoked_at) on identity.passkeys from obiba_ops;
revoke select (uid, public_key, device_public_key, status) on identity.passkeys from obiba_ops;
drop policy ops_write on identity.passkeys;
drop policy ops_read on identity.passkeys;

alter table ops.recoveries drop column cancel_call;
