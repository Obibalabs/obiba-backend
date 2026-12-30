alter table ops.savings_earn_signers add column ref uuid not null default gen_random_uuid() unique;

alter table ops.savings_earn_operations drop constraint savings_earn_operations_verb_check;
alter table ops.savings_earn_operations
  add column counterparty_uid text references identity.users(uid),
  add constraint savings_earn_operations_verb_check check (verb in ('ADD', 'WITHDRAW', 'EARN_ON', 'EARN_OFF', 'MOVE', 'SEND')),
  add constraint savings_earn_operations_counterparty_check check ((verb = 'SEND') = (counterparty_uid is not null) and counterparty_uid is distinct from uid);
create index savings_earn_operations_received on ops.savings_earn_operations(counterparty_uid, occurred_at desc) where verb = 'SEND' and state = 'CONFIRMED';
create index savings_earn_operations_sending on ops.savings_earn_operations(updated_at) where verb = 'SEND' and state in ('AWAITING_AUTHORIZATION', 'AUTHORIZED', 'SUBMITTED', 'SUBMISSION_UNKNOWN');

create function ops.confidential_recipient(p_account text, p_ref uuid, p_uid text)
returns table(uid text, handle text, display_name text, ref uuid, signer_id text, sender_held boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select u.uid, u.handle, u.display_name, s.ref, ops.near_payout_account(u.uid), ops.recovery_open(ops.current_uid())
    from identity.users u left join ops.savings_earn_signers s on s.uid = u.uid
   where u.status = 'active' and case when p_ref is not null then s.ref = p_ref
         when p_uid is not null then u.uid = p_uid and exists (select 1 from ops.savings_earn_operations o where o.uid = ops.current_uid() and o.verb = 'SEND' and o.counterparty_uid = p_uid)
         else u.uid = (select a.uid from chain.accounts a where a.account_id = p_account) end;
$$;

create function ops.my_confidential_people(p_limit integer)
returns table(id uuid, received boolean, units text, person text, occurred_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.id, o.counterparty_uid = ops.current_uid(), o.amount_units,
         coalesce('@' || u.handle, left(u.display_name, 80)), o.occurred_at
    from ops.savings_earn_operations o
    join identity.users u on u.uid = case when o.uid = ops.current_uid() then o.counterparty_uid else o.uid end
   where o.verb = 'SEND' and (o.uid = ops.current_uid() or (o.counterparty_uid = ops.current_uid() and o.state = 'CONFIRMED'))
   order by o.occurred_at desc limit least(greatest(p_limit, 1), 200);
$$;

create function ops.open_confidential_sends(p_limit integer)
returns table(id uuid, uid text, counterparty_uid text, state text, deposit_address text, deposit_memo text, quote_deadline timestamptz)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  update ops.savings_earn_operations o set state = 'EXPIRED', reason = 'approval_expired', updated_at = now()
   where o.verb = 'SEND' and o.state = 'AWAITING_AUTHORIZATION' and o.auth_expires_at < now() - interval '30 seconds';
  return query
  select o.id, o.uid, o.counterparty_uid, o.state, o.deposit_address, o.deposit_memo, o.quote_deadline from ops.savings_earn_operations o
   where o.verb = 'SEND' and o.state in ('AUTHORIZED', 'SUBMITTED', 'SUBMISSION_UNKNOWN') and o.deposit_address is not null
     and o.updated_at < now() - interval '5 seconds'
   order by random() limit least(greatest(p_limit, 1), 100);
end $$;

create function ops.settle_confidential_send(p_id uuid, p_from text, p_state text, p_reason text)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_from not in ('AUTHORIZED', 'SUBMITTED', 'SUBMISSION_UNKNOWN') or p_state not in ('SUBMITTED', 'CONFIRMED', 'FAILED') then return false; end if;
  update ops.savings_earn_operations set state = p_state, reason = p_reason, updated_at = now() where id = p_id and verb = 'SEND' and state = p_from;
  return found;
end $$;

alter table ops.money_request_private_payments
  drop constraint money_request_private_payments_operation_check,
  add column confidential_send_id uuid unique references ops.savings_earn_operations(id),
  add constraint money_request_private_payments_operation_check check (
    case when confidential_send_id is not null then operation_id = 'cs-' || confidential_send_id::text and savings_operation_id is null and transfer_commitment is null
         when savings_operation_id is null then operation_id ~ '^pt-[0-9a-f]{40}$' and transfer_commitment is not null
         else operation_id = 'sk-' || savings_operation_id::text and transfer_commitment is null end);

create function ops.begin_confidential_request_payment(p_request_id text, p_operation_id uuid)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_op ops.savings_earn_operations;
begin
  if v_me is null then return false; end if;
  perform ops.expire_money_requests();
  perform 1 from ops.money_requests m where m.request_id = p_request_id and m.payer_uid = v_me for update;
  if not found then return false; end if;
  select o.* into v_op from ops.savings_earn_operations o where o.id = p_operation_id and o.uid = v_me and o.verb = 'SEND' for update;
  if v_op.id is null then return false; end if;
  if exists (select 1 from ops.money_request_private_payments x where x.confidential_send_id = p_operation_id and x.request_id = p_request_id) then return true; end if;
  if v_op.state <> 'AWAITING_AUTHORIZATION' or not exists (
       select 1 from bridge.private_request_terms(p_request_id, v_me) t
        where t.requester_uid = v_op.counterparty_uid and t.amount::numeric = v_op.amount_units::numeric) then
    return false;
  end if;
  insert into ops.money_request_private_payments(operation_id, request_id, payer_uid, confidential_send_id)
  values ('cs-' || p_operation_id::text, p_request_id, v_me, p_operation_id);
  perform ops.request_audit(v_me, 'request.private_payment_started', p_request_id, jsonb_build_object('operation_id', 'cs-' || p_operation_id::text));
  return true;
end $$;

create function ops.follow_confidential_send()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.state is not distinct from old.state then return null; end if;
  if new.state in ('EXPIRED', 'SUPERSEDED', 'FAILED') then
    perform bridge.fail_private_request_payment('cs-' || new.id::text);
    if new.state = 'FAILED' and old.state <> 'AWAITING_AUTHORIZATION' then
      perform ops.record_notification(new.uid, 'PRIVATE_PAYMENT_FAILED', new.id::text, 'Payment not sent', 'The money is still in your Confidential balance.', '/home', 'payment', 'personal');
    end if;
  elsif new.state = 'CONFIRMED' then
    perform bridge.settle_private_request_payment('cs-' || new.id::text);
    perform ops.record_notification(new.counterparty_uid, 'PRIVATE_PAYMENT_RECEIVED', new.id::text, 'Confidential payment received', 'It is in your Confidential balance.', '/home', 'payment', 'personal');
    perform ops.private_pending_email(jsonb_build_object('uid', new.counterparty_uid), 'PRIVATE_PAYMENT_RECEIVED', 'confidential-send:' || new.id::text || ':received',
      jsonb_build_object('at', ops.private_pending_iso(now())));
  end if;
  return null;
end $$;
create trigger confidential_send_followed after update of state on ops.savings_earn_operations
  for each row when (new.verb = 'SEND') execute function ops.follow_confidential_send();

revoke all on function ops.confidential_recipient(text, uuid, text), ops.my_confidential_people(integer), ops.open_confidential_sends(integer),
  ops.settle_confidential_send(uuid, text, text, text), ops.begin_confidential_request_payment(text, uuid), ops.follow_confidential_send() from public;
grant execute on function ops.confidential_recipient(text, uuid, text), ops.my_confidential_people(integer), ops.begin_confidential_request_payment(text, uuid) to obiba_app;
grant execute on function ops.open_confidential_sends(integer), ops.settle_confidential_send(uuid, text, text, text) to obiba_worker;
