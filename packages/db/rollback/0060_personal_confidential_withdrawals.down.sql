do $$
begin
  if exists (
    select 1 from ops.personal_account_transfers
     where execution_method = 'CONFIDENTIAL_WITHDRAWAL'
       and status in ('PENDING', 'PROCESSING')
  ) then
    raise exception 'confidential withdrawals are still in flight';
  end if;
end $$;

drop function if exists bridge.fail_confidential_withdrawal(uuid, text, text);
drop function if exists bridge.complete_confidential_withdrawal(uuid, text);
drop function if exists bridge.open_confidential_withdrawals(integer);
drop index if exists ops.personal_confidential_withdrawals_open;
drop index if exists ops.personal_account_transfers_withdraw_tx_uniq;
drop index if exists ops.personal_account_transfers_relay_op_uniq;
alter table ops.personal_account_transfers
  drop column if exists withdraw_destination,
  drop column if exists relay_operation_id;
