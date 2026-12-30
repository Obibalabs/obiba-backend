do $$
begin
  if exists (select 1 from ops.savings_earn_operations where verb = 'SEND') then raise exception 'confidential sends exist'; end if;
end $$;
drop trigger confidential_send_followed on ops.savings_earn_operations;
drop function ops.follow_confidential_send(), ops.begin_confidential_request_payment(text, uuid), ops.settle_confidential_send(uuid, text, text, text),
  ops.open_confidential_sends(integer), ops.my_confidential_people(integer), ops.confidential_recipient(text, uuid, text);
alter table ops.money_request_private_payments drop constraint money_request_private_payments_operation_check, drop column confidential_send_id,
  add constraint money_request_private_payments_operation_check check (
    case when savings_operation_id is null
      then operation_id ~ '^pt-[0-9a-f]{40}$' and transfer_commitment is not null
      else operation_id = 'sk-' || savings_operation_id::text and transfer_commitment is null end);
drop index ops.savings_earn_operations_sending, ops.savings_earn_operations_received;
alter table ops.savings_earn_operations drop constraint savings_earn_operations_counterparty_check, drop constraint savings_earn_operations_verb_check;
alter table ops.savings_earn_operations drop column counterparty_uid,
  add constraint savings_earn_operations_verb_check check (verb in ('ADD', 'WITHDRAW', 'EARN_ON', 'EARN_OFF', 'MOVE'));
alter table ops.savings_earn_signers drop column ref;
