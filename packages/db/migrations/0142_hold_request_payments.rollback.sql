do $$
begin
  if exists (select 1 from ops.private_pending_payments where money_request_id is not null) then raise exception 'held request payments exist'; end if;
end $$;
drop trigger held_request_payment_closed on ops.money_requests;
drop function ops.close_held_request_payment(), ops.hold_confidential_request(text, text, text, text, text, text);

create or replace function ops.begin_confidential_pending(p_payment_id text, p_operation_id uuid)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_row ops.private_pending_payments;
begin
  if v_me is null then return false; end if;
  select * into v_row from ops.private_pending_payments x where x.payment_id = p_payment_id and x.sender_uid = v_me for update;
  if not found or v_row.rail <> 'CONFIDENTIAL' then return false; end if;
  if v_row.confidential_send_id = p_operation_id then return true; end if;
  if v_row.state <> 'READY_FOR_SETTLEMENT' or v_row.expires_at <= now() or v_row.confidential_send_id is not null then return false; end if;
  if not exists (select 1 from ops.savings_earn_operations o
                  where o.id = p_operation_id and o.uid = v_me and o.verb = 'SEND' and o.state = 'AWAITING_AUTHORIZATION'
                    and o.counterparty_uid = v_row.recipient_uid and o.amount_units::numeric = v_row.amount) then
    return false;
  end if;
  update ops.private_pending_payments x set confidential_send_id = p_operation_id where x.payment_id = p_payment_id;
  return true;
end $$;

drop index ops.private_pending_one_per_request;
alter table ops.private_pending_payments drop constraint private_pending_request_rail, drop column money_request_id;
