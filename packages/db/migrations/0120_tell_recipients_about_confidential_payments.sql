create function ops.private_pending_notify()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.recipient_uid is null or new.state is not distinct from old.state then
    return new;
  end if;
  if new.state = 'READY_FOR_SETTLEMENT' then
    perform ops.record_notification(new.sender_uid, 'PRIVATE_PAYMENT_READY', new.payment_id,
      'Your payment is ready to finish', 'Open Obiba and it sends by itself.', '/home', 'payment', 'personal');
  end if;
  if new.state = 'AWAITING_RECIPIENT_ENROLLMENT' and old.state = 'CREATED' then
    perform ops.record_notification(new.recipient_uid, 'PRIVATE_PAYMENT_INCOMING', new.payment_id,
      'Confidential payment on its way', 'We are getting your account ready.', '/home', 'payment', 'personal');
  elsif new.state = 'COMPLETED' then
    perform ops.record_notification(new.recipient_uid, 'PRIVATE_PAYMENT_RECEIVED', new.payment_id,
      'Confidential payment received', 'It is in your Confidential balance.', '/home', 'payment', 'personal');
    perform ops.private_pending_email(jsonb_build_object('uid', new.recipient_uid), 'PRIVATE_PAYMENT_RECEIVED',
      'private-pending:' || new.payment_id || ':received', jsonb_build_object('at', ops.private_pending_iso(new.updated_at)));
  end if;
  return new;
end;
$$;

revoke all on function ops.private_pending_notify() from public;

create trigger private_pending_notify after update of state on ops.private_pending_payments
  for each row execute function ops.private_pending_notify();
