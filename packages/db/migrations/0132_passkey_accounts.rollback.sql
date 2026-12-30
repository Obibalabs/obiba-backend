delete from ops.device_grants where call_id in (select call_id from ops.account_calls where method = 'change');
delete from ops.account_calls where method = 'change';
alter table ops.account_calls drop constraint account_calls_method_check;
alter table ops.account_calls add constraint account_calls_method_check
  check (method in ('set_limit', 'add_token', 'add_device', 'remove_device', 'cancel_recovery'));
alter table ops.account_calls drop constraint account_calls_one_authorization, drop column signed_call;
drop function ops.provisioning_passkey(text);
revoke select (public_key) on identity.passkeys from obiba_guardian_ro;
alter table ops.prepared_ops drop constraint prepared_ops_one_authorization, drop column signed_call;
alter table chain.accounts drop column contract_version;
