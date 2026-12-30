alter table ops.private_pending_payments
  add column money_request_id text references ops.money_requests(request_id),
  add constraint private_pending_request_rail check (money_request_id is null or rail = 'CONFIDENTIAL');
create unique index private_pending_one_per_request on ops.private_pending_payments(money_request_id)
  where money_request_id is not null and state in ('CREATED', 'AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM', 'READY_FOR_SETTLEMENT', 'SETTLEMENT_PROCESSING');

create function ops.hold_confidential_request(p_payment_id text, p_client_id text, p_request_id text, p_recipient_account text, p_amount text, p_token text)
returns table(payment_id text, expires_at bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_id text;
begin
  perform 1 from ops.money_requests m where m.request_id = p_request_id and m.payer_uid = v_me for update;
  if not found or not exists (
       select 1 from bridge.private_request_terms(p_request_id, v_me) t join chain.accounts a on a.uid = t.requester_uid
        where a.account_id = p_recipient_account and t.amount::numeric = p_amount::numeric) then
    raise exception 'PENDING_CONFLICT';
  end if;
  select x.payment_id into v_id from ops.private_pending_payments x
   where x.money_request_id = p_request_id and x.state in ('CREATED', 'AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM', 'READY_FOR_SETTLEMENT', 'SETTLEMENT_PROCESSING');
  if v_id is null then
    select c.payment_id into v_id from ops.create_confidential_pending(p_payment_id, p_client_id, p_recipient_account, p_amount, p_token) c;
    update ops.private_pending_payments x set money_request_id = p_request_id where x.payment_id = v_id and x.payment_id = p_payment_id;
    if not found then raise exception 'PENDING_CONFLICT'; end if;
  end if;
  return query select x.payment_id, extract(epoch from x.expires_at)::bigint from ops.private_pending_payments x where x.payment_id = v_id;
end $$;

create or replace function ops.begin_confidential_pending(p_payment_id text, p_operation_id uuid)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_row ops.private_pending_payments;
begin
  if v_me is null then return false; end if;
  perform 1 from ops.money_requests m where m.request_id = (select x.money_request_id from ops.private_pending_payments x where x.payment_id = p_payment_id and x.sender_uid = v_me) for update;
  select * into v_row from ops.private_pending_payments x where x.payment_id = p_payment_id and x.sender_uid = v_me for update;
  if not found or v_row.rail <> 'CONFIDENTIAL' then return false; end if;
  if v_row.confidential_send_id = p_operation_id then return true; end if;
  if v_row.state <> 'READY_FOR_SETTLEMENT' or v_row.expires_at <= now() or v_row.confidential_send_id is not null then return false; end if;
  if not exists (select 1 from ops.savings_earn_operations o
                  where o.id = p_operation_id and o.uid = v_me and o.verb = 'SEND' and o.state = 'AWAITING_AUTHORIZATION'
                    and o.counterparty_uid = v_row.recipient_uid and o.amount_units::numeric = v_row.amount) then
    return false;
  end if;
  if v_row.money_request_id is not null and not ops.begin_confidential_request_payment(v_row.money_request_id, p_operation_id) then return false; end if;
  update ops.private_pending_payments x set confidential_send_id = p_operation_id where x.payment_id = p_payment_id;
  return true;
end $$;

create function ops.close_held_request_payment()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id text;
begin
  for v_id in
    select x.payment_id from ops.private_pending_payments x
     where x.money_request_id = new.request_id and x.confidential_send_id is null
       and x.state in ('AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM', 'READY_FOR_SETTLEMENT') for update
  loop
    perform ops.private_pending_move(v_id, 'CANCELLED', 'system', 'request_closed', now());
  end loop;
  return null;
end $$;
create trigger held_request_payment_closed after update of status on ops.money_requests
  for each row when (old.status = 'PENDING' and new.status <> 'PENDING') execute function ops.close_held_request_payment();

revoke all on function ops.hold_confidential_request(text, text, text, text, text, text), ops.close_held_request_payment() from public;
grant execute on function ops.hold_confidential_request(text, text, text, text, text, text) to obiba_app;
