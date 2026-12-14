revoke execute on function
  ops.credit_verified_stellar_public_deposit(uuid, text, numeric, bigint, text, text),
  ops.record_verified_stellar_confidential_deposit(uuid, text, numeric, text, text, numeric)
  from obiba_app, obiba_worker;

drop function if exists ops.record_verified_stellar_confidential_deposit(uuid, text, numeric, text, text, numeric);
drop function if exists ops.credit_verified_stellar_public_deposit(uuid, text, numeric, bigint, text, text);
