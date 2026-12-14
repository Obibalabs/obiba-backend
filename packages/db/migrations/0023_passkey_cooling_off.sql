alter table identity.passkeys add column usable_at timestamptz;
grant insert (usable_at) on identity.passkeys to obiba_app;
