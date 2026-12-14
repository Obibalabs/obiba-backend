alter table ops.account_calls drop constraint account_calls_method_check;
alter table ops.account_calls add constraint account_calls_method_check
  check (method in ('set_limit', 'add_token', 'add_device', 'remove_device', 'cancel_recovery'));
create unique index account_calls_one_device_cancel on ops.account_calls(account_id) where method = 'cancel_recovery' and status = 'SUBMITTED';

create function ops.submit_device_cancel(p_call_id text, p_account text, p_delegate text, p_device text, p_request_id text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text;
begin
  select a.uid into v_uid from chain.accounts a where a.account_id = p_account and a.status in ('active', 'frozen');
  if v_uid is null then
    return null;
  end if;
  insert into ops.account_calls(call_id, uid, account_id, method, args_b64, status, signed_delegate)
    values (p_call_id, v_uid, p_account, 'cancel_recovery', 'e30=', 'SUBMITTED', p_delegate);
  insert into infra.outbox(topic, payload) values ('account.call', jsonb_build_object('call_id', p_call_id));
  insert into audit.log(actor, action, target, outcome, request_id, details)
    values ('device', 'recovery.cancel_device', p_call_id, 'ALLOWED', p_request_id, jsonb_build_object('account', p_account, 'device', p_device));
  return v_uid;
end;
$$;
revoke all on function ops.submit_device_cancel(text, text, text, text, text) from public;
grant execute on function ops.submit_device_cancel(text, text, text, text, text) to obiba_app;
