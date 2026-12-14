create policy guardian_read on identity.passkeys for select to obiba_guardian_ro using (true);
grant select (uid, credential_id, device_public_key, status, usable_at) on identity.passkeys to obiba_guardian_ro;
