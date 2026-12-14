drop function if exists identity.update_user_country(text, text, boolean);
drop table if exists ops.simulated_offramps;

alter table identity.users
  drop constraint if exists users_phone_e164_check;

alter table identity.users
  add constraint users_phone_e164_check
  check (phone_e164 is null or phone_e164 ~ '^\+233[0-9]{9}$');

alter table identity.users
  drop column if exists country_code;
