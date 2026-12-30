do $$
begin
  if exists (select 1 from ops.private_pending_payments where rail = 'CONFIDENTIAL') then raise exception 'confidential waiting payments exist'; end if;
end $$;
drop trigger confidential_account_opened on ops.savings_earn_signers;

create or replace function ops.follow_confidential_send()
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

create or replace function bridge.claim_private_pending(
  p_token text, p_payment_id text, p_caller_uid text, p_caller_email text, p_caller_email_verified boolean,
  p_recipient_account text, p_max_mismatches integer, p_sender_grace_seconds integer, p_now bigint
)
returns table(status text, payment_id text, state text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_now timestamptz := to_timestamp(p_now);
  v_row ops.private_pending_payments;
  v_match boolean;
begin
  if p_token is not null then
    select * into v_row from ops.private_pending_payments x where x.token_hash = sha256(convert_to(p_token, 'UTF8')) for update;
  else
    select * into v_row from ops.private_pending_payments x where x.payment_id = p_payment_id and x.recipient_uid = p_caller_uid for update;
  end if;
  if not found then return query select 'INVALID'::text, null::text, null::text; return; end if;
  if v_row.state in ('READY_FOR_SETTLEMENT', 'SETTLEMENT_PROCESSING', 'COMPLETED') and v_row.recipient_uid = p_caller_uid then
    return query select 'CLAIMED'::text, v_row.payment_id, v_row.state; return;
  end if;
  if v_row.state not in ('AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM') then
    return query select 'CLOSED'::text, v_row.payment_id, v_row.state; return;
  end if;
  if v_row.expires_at <= v_now then
    perform ops.private_pending_move(v_row.payment_id, 'EXPIRED', 'system', 'expired_before_claim', v_now);
    return query select 'EXPIRED'::text, v_row.payment_id, 'EXPIRED'::text; return;
  end if;
  if v_row.rail = 'SAVINGS' then p_recipient_account := null; end if;
  v_match := case
    when p_caller_uid = v_row.sender_uid then false
    when v_row.recipient_uid is not null then v_row.recipient_uid = p_caller_uid
    else p_caller_email_verified and p_caller_email is not null and lower(p_caller_email) = v_row.recipient_email
  end;
  if not v_match then
    update ops.private_pending_payments
       set claim_mismatches = claim_mismatches + 1,
           token_hash = case when claim_mismatches + 1 >= p_max_mismatches then null else token_hash end,
           updated_at = v_now
     where ops.private_pending_payments.payment_id = v_row.payment_id;
    insert into ops.private_pending_payment_events(payment_id, from_state, to_state, actor, reason, at)
    values (v_row.payment_id, v_row.state, v_row.state, p_caller_uid,
            case when v_row.claim_mismatches + 1 >= p_max_mismatches then 'claim_link_revoked' else 'claim_identity_mismatch' end, v_now);
    return query select 'MISMATCH'::text, null::text, null::text; return;
  end if;
  if v_row.recipient_uid is null then
    update ops.private_pending_payments set recipient_uid = p_caller_uid, updated_at = v_now where ops.private_pending_payments.payment_id = v_row.payment_id;
    insert into ops.private_pending_payment_events(payment_id, from_state, to_state, actor, reason, at)
    values (v_row.payment_id, v_row.state, v_row.state, p_caller_uid, 'recipient_email_verified', v_now);
  end if;
  if p_recipient_account is null then
    if v_row.state = 'AWAITING_RECIPIENT_CLAIM' then
      perform ops.private_pending_move(v_row.payment_id, 'AWAITING_RECIPIENT_ENROLLMENT', 'system', 'recipient_account_unavailable', v_now);
    end if;
    return query select 'NEEDS_SETUP'::text, v_row.payment_id, 'AWAITING_RECIPIENT_ENROLLMENT'::text; return;
  end if;
  if v_row.state = 'AWAITING_RECIPIENT_ENROLLMENT' then
    perform ops.private_pending_move(v_row.payment_id, 'AWAITING_RECIPIENT_CLAIM', 'system', 'recipient_account_verified', v_now);
  end if;
  update ops.private_pending_payments
     set recipient_account = p_recipient_account, claimed_at = v_now,
         expires_at = greatest(expires_at, v_now + make_interval(secs => p_sender_grace_seconds))
   where ops.private_pending_payments.payment_id = v_row.payment_id
  returning * into v_row;
  perform ops.private_pending_move(v_row.payment_id, 'READY_FOR_SETTLEMENT', p_caller_uid, 'recipient_claimed', v_now);
  perform ops.private_pending_email(jsonb_build_object('uid', v_row.sender_uid), 'PRIVATE_PAYMENT_READY', 'private-pending:' || v_row.payment_id || ':ready',
    jsonb_build_object('expiresAt', ops.private_pending_iso(v_row.expires_at)));
  return query select 'CLAIMED'::text, v_row.payment_id, 'READY_FOR_SETTLEMENT'::text;
end;
$$;

create or replace function bridge.private_pending_list(p_uid text)
returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'paymentId', x.payment_id,
           'direction', case when x.sender_uid = p_uid then 'OUTGOING' else 'INCOMING' end,
           'state', x.state,
           'amount', x.amount::text,
           'counterparty', case when x.sender_uid = p_uid
                                then coalesce(nullif('@' || r.handle, '@'), r.display_name, x.recipient_email)
                                else coalesce(nullif('@' || s.handle, '@'), s.display_name) end,
           'expiresAt', ops.private_pending_iso(x.expires_at),
           'createdAt', ops.private_pending_iso(x.created_at),
           'txHash', x.tx_hash,
           'rail', x.rail,
           'recipientRef', case when x.rail = 'SAVINGS' and x.sender_uid = p_uid and x.state = 'READY_FOR_SETTLEMENT'
                                then starknet.receiving_account(x.recipient_uid) end)
         order by x.created_at desc), '[]'::jsonb)
    from ops.private_pending_payments x
    join identity.users s on s.uid = x.sender_uid
    left join identity.users r on r.uid = x.recipient_uid
   where (x.sender_uid = p_uid or x.recipient_uid = p_uid)
     and (x.state not in ('COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED') or x.updated_at > now() - interval '30 days');
$$;

create or replace function ops.private_pending_notify()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.recipient_uid is null or new.state is not distinct from old.state then
    return new;
  end if;
  if new.state = 'READY_FOR_SETTLEMENT' then
    perform ops.record_notification(new.sender_uid, 'PRIVATE_PAYMENT_READY', new.payment_id,
      'Your payment is ready to finish', case when new.rail = 'SAVINGS' then 'Open Obiba and approve it once.' else 'Open Obiba and it sends by itself.' end, '/home', 'payment', 'personal');
  end if;
  if new.state = 'AWAITING_RECIPIENT_ENROLLMENT' and old.state = 'CREATED' then
    perform ops.record_notification(new.recipient_uid, 'PRIVATE_PAYMENT_INCOMING', new.payment_id,
      'Confidential payment on its way', 'Open Obiba to receive it.', '/home', 'payment', 'personal');
  elsif new.state = 'COMPLETED' then
    perform ops.record_notification(new.recipient_uid, 'PRIVATE_PAYMENT_RECEIVED', new.payment_id,
      'Confidential payment received', 'It is in your Confidential balance.', '/home', 'payment', 'personal');
    perform ops.private_pending_email(jsonb_build_object('uid', new.recipient_uid), 'PRIVATE_PAYMENT_RECEIVED',
      'private-pending:' || new.payment_id || ':received', jsonb_build_object('at', ops.private_pending_iso(new.updated_at)));
  end if;
  return new;
end;
$$;

drop function ops.expire_confidential_pending(integer), ops.claim_confidential_pending(text, text), ops.cancel_confidential_pending(text), ops.my_confidential_pending(),
  ops.follow_confidential_pending(uuid, text, text), ops.begin_confidential_pending(text, uuid), ops.create_confidential_pending(text, text, text, text, text),
  ops.confidential_account_opened(), ops.ready_confidential_pending(text);
alter table ops.private_pending_payments
  drop constraint private_pending_payments_rail_check,
  drop constraint private_pending_settlement_reference,
  drop constraint private_pending_confidential_send,
  drop column confidential_send_id,
  add constraint private_pending_payments_rail_check check (rail in ('DEVICE', 'SAVINGS')),
  add constraint private_pending_settlement_reference check (
    state not in ('SETTLEMENT_PROCESSING', 'COMPLETED', 'RECOVERY_REQUIRED')
    or (rail = 'DEVICE' and operation_id is not null and recipient_account is not null)
    or (rail = 'SAVINGS' and savings_operation_id is not null));
