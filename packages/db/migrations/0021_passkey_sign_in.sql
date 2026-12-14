grant update (status, wrapped_key, wrap_iv, revoked_at) on identity.passkeys to obiba_app;
grant update (reason) on ops.account_calls to obiba_app;
create index device_grants_by_uid on ops.device_grants(uid, created_at desc);
alter table identity.passkeys drop constraint passkeys_credential_id_check;
alter table identity.passkeys add constraint passkeys_credential_id_check check (length(credential_id) between 16 and 1366 and credential_id ~ '^[A-Za-z0-9_-]+$');
alter table identity.passkeys drop constraint passkeys_public_key_check;
alter table identity.passkeys add constraint passkeys_public_key_check check (length(public_key) between 20 and 2000 and public_key ~ '^[A-Za-z0-9_-]+$');
