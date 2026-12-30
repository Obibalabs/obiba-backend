alter table ops.private_pending_payments
  drop constraint private_pending_payments_rail_check,
  drop constraint private_pending_settlement_reference,
  add column confidential_send_id uuid unique references ops.savings_earn_operations(id),
  add constraint private_pending_payments_rail_check check (rail in ('DEVICE', 'SAVINGS', 'CONFIDENTIAL')),
  add constraint private_pending_confidential_send check (confidential_send_id is null or rail = 'CONFIDENTIAL'),
  add constraint private_pending_settlement_reference check (
    state not in ('SETTLEMENT_PROCESSING', 'COMPLETED', 'RECOVERY_REQUIRED')
    or (rail = 'DEVICE' and operation_id is not null and recipient_account is not null)
    or (rail = 'SAVINGS' and savings_operation_id is not null)
    or (rail = 'CONFIDENTIAL' and confidential_send_id is not null));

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
  if v_row.rail <> 'DEVICE' then p_recipient_account := null; end if;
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
                                then starknet.receiving_account(x.recipient_uid)::text
                                when x.rail = 'CONFIDENTIAL' and x.sender_uid = p_uid and x.state = 'READY_FOR_SETTLEMENT'
                                then (select g.ref::text from ops.savings_earn_signers g where g.uid = x.recipient_uid) end)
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
      'Your payment is ready to finish', case when new.rail <> 'DEVICE' then 'Open Obiba and approve it once.' else 'Open Obiba and it sends by itself.' end, '/home', 'payment', 'personal');
  end if;
  if new.state = 'AWAITING_RECIPIENT_ENROLLMENT' and old.state = 'CREATED' then
    perform ops.record_notification(new.recipient_uid, 'PRIVATE_PAYMENT_INCOMING', new.payment_id,
      'Confidential payment on its way', 'Open Obiba to receive it.', '/home', 'payment', 'personal');
  elsif new.state = 'COMPLETED' and new.rail <> 'CONFIDENTIAL' then
    perform ops.record_notification(new.recipient_uid, 'PRIVATE_PAYMENT_RECEIVED', new.payment_id,
      'Confidential payment received', 'It is in your Confidential balance.', '/home', 'payment', 'personal');
    perform ops.private_pending_email(jsonb_build_object('uid', new.recipient_uid), 'PRIVATE_PAYMENT_RECEIVED',
      'private-pending:' || new.payment_id || ':received', jsonb_build_object('at', ops.private_pending_iso(new.updated_at)));
  end if;
  return new;
end;
$$;

create function ops.ready_confidential_pending(p_uid text)
returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.private_pending_payments;
  v_n integer := 0;
begin
  if not exists (select 1 from ops.savings_earn_signers s where s.uid = p_uid) then return 0; end if;
  for v_row in
    select * from ops.private_pending_payments x
     where x.recipient_uid = p_uid and x.rail = 'CONFIDENTIAL' and x.state = 'AWAITING_RECIPIENT_ENROLLMENT' and x.expires_at > now()
     order by x.created_at for update
  loop
    perform ops.private_pending_move(v_row.payment_id, 'AWAITING_RECIPIENT_CLAIM', 'system', 'recipient_account_verified', now());
    update ops.private_pending_payments x set claimed_at = now(), expires_at = greatest(x.expires_at, now() + interval '3 days')
     where x.payment_id = v_row.payment_id returning * into v_row;
    perform ops.private_pending_move(v_row.payment_id, 'READY_FOR_SETTLEMENT', p_uid, 'recipient_claimed', now());
    perform ops.private_pending_email(jsonb_build_object('uid', v_row.sender_uid), 'PRIVATE_PAYMENT_READY',
      'private-pending:' || v_row.payment_id || ':ready', jsonb_build_object('expiresAt', ops.private_pending_iso(v_row.expires_at)));
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

create function ops.confidential_account_opened()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('confidential-account:' || new.uid, 0));
  perform ops.ready_confidential_pending(new.uid);
  return null;
end $$;
create trigger confidential_account_opened after insert on ops.savings_earn_signers
  for each row execute function ops.confidential_account_opened();

create function ops.create_confidential_pending(p_payment_id text, p_client_id text, p_recipient_account text, p_amount text, p_token text)
returns table(payment_id text, expires_at bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_to text;
  v_out record;
begin
  select u.uid into v_to from chain.accounts a join identity.users u on u.uid = a.uid
   where a.account_id = p_recipient_account and a.status = 'active' and u.status = 'active' and u.uid <> v_me;
  if v_me is null or v_to is null then raise exception 'PENDING_RECIPIENT_UNKNOWN'; end if;
  perform pg_advisory_xact_lock(hashtextextended('confidential-account:' || v_to, 0));
  if exists (select 1 from ops.savings_earn_signers s where s.uid = v_to) and ops.near_payout_account(v_to) is null then
    raise exception 'PENDING_RECIPIENT_UNKNOWN';
  end if;
  select * into v_out from bridge.create_private_pending(p_payment_id, v_me, p_client_id, v_to, null, p_amount, p_token, 604800, 20, extract(epoch from now())::bigint);
  if v_out.created then
    update ops.private_pending_payments x set rail = 'CONFIDENTIAL' where x.payment_id = v_out.payment_id;
    perform ops.ready_confidential_pending(v_to);
  end if;
  return query select x.payment_id, extract(epoch from x.expires_at)::bigint from ops.private_pending_payments x where x.payment_id = v_out.payment_id;
end $$;

create function ops.begin_confidential_pending(p_payment_id text, p_operation_id uuid)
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

create function ops.follow_confidential_pending(p_operation_id uuid, p_state text, p_from text)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.private_pending_payments;
  v_outcome text;
begin
  select * into v_row from ops.private_pending_payments x where x.confidential_send_id = p_operation_id for update;
  if not found or v_row.state not in ('READY_FOR_SETTLEMENT', 'SETTLEMENT_PROCESSING', 'CANCELLED', 'EXPIRED') then return; end if;
  if p_state in ('EXPIRED', 'SUPERSEDED') or (p_state = 'FAILED' and p_from = 'AWAITING_AUTHORIZATION') then
    if v_row.state <> 'SETTLEMENT_PROCESSING' then
      update ops.private_pending_payments x set confidential_send_id = null where x.payment_id = v_row.payment_id;
    end if;
    return;
  end if;
  if v_row.state in ('CANCELLED', 'EXPIRED') then
    if p_state = 'AUTHORIZED' then raise exception 'PENDING_CLOSED'; end if;
    return;
  end if;
  if v_row.state = 'READY_FOR_SETTLEMENT' then
    perform ops.private_pending_move(v_row.payment_id, 'SETTLEMENT_PROCESSING', v_row.sender_uid, 'sender_submitted_transfer', now());
  end if;
  v_outcome := case p_state when 'CONFIRMED' then 'COMPLETED' when 'FAILED' then 'FAILED' end;
  if v_outcome is null then return; end if;
  if v_outcome = 'FAILED' then
    update ops.private_pending_payments x set failure = 'transfer_failed' where x.payment_id = v_row.payment_id;
  end if;
  perform ops.private_pending_move(v_row.payment_id, v_outcome, 'system', case v_outcome when 'COMPLETED' then 'settlement_confirmed' else 'transfer_failed' end, now());
  perform ops.private_pending_email(jsonb_build_object('uid', v_row.sender_uid), 'PRIVATE_PAYMENT_CLOSED',
    'private-pending:' || v_row.payment_id || ':closed', jsonb_build_object('outcome', v_outcome, 'at', ops.private_pending_iso(now())));
end $$;

create or replace function ops.follow_confidential_send()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.state is not distinct from old.state then return null; end if;
  perform ops.follow_confidential_pending(new.id, new.state, old.state);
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

create function ops.my_confidential_pending()
returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(x.item), '[]'::jsonb) from jsonb_array_elements(bridge.private_pending_list(ops.current_uid())) as x(item)
   where x.item ->> 'rail' = 'CONFIDENTIAL';
$$;

create function ops.cancel_confidential_pending(p_payment_id text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not exists (select 1 from ops.private_pending_payments x where x.payment_id = p_payment_id and x.rail = 'CONFIDENTIAL') then return 'NOT_FOUND'; end if;
  update ops.savings_earn_operations o set state = 'SUPERSEDED', reason = 'payment_cancelled', updated_at = now()
   where o.uid = ops.current_uid() and o.verb = 'SEND' and o.state = 'AWAITING_AUTHORIZATION'
     and o.id = (select x.confidential_send_id from ops.private_pending_payments x where x.payment_id = p_payment_id and x.sender_uid = ops.current_uid());
  return bridge.cancel_private_pending(p_payment_id, ops.current_uid(), extract(epoch from now())::bigint);
end $$;

create function ops.claim_confidential_pending(p_token text, p_payment_id text)
returns table(status text, payment_id text, state text)
language sql security definer set search_path = pg_catalog, pg_temp as $$
  select c.status, c.payment_id, c.state from bridge.claim_private_pending(p_token, p_payment_id, ops.current_uid(), null, false, null, 5, 259200, extract(epoch from now())::bigint) c
   where ops.current_uid() is not null;
$$;

create function ops.expire_confidential_pending(p_limit integer)
returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.private_pending_payments;
  v_n integer := 0;
begin
  for v_row in
    select * from ops.private_pending_payments x
     where x.rail = 'CONFIDENTIAL' and x.state in ('AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM', 'READY_FOR_SETTLEMENT') and x.expires_at <= now() and x.confidential_send_id is null
     order by x.expires_at limit least(greatest(p_limit, 1), 100) for update skip locked
  loop
    perform ops.private_pending_move(v_row.payment_id, 'EXPIRED', 'system', 'expired', now());
    perform ops.private_pending_email(jsonb_build_object('uid', v_row.sender_uid), 'PRIVATE_PAYMENT_CLOSED', 'private-pending:' || v_row.payment_id || ':closed',
      jsonb_build_object('outcome', 'EXPIRED', 'at', ops.private_pending_iso(now())));
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

revoke all on function ops.ready_confidential_pending(text), ops.confidential_account_opened(), ops.create_confidential_pending(text, text, text, text, text),
  ops.begin_confidential_pending(text, uuid), ops.follow_confidential_pending(uuid, text, text), ops.my_confidential_pending(),
  ops.cancel_confidential_pending(text), ops.claim_confidential_pending(text, text), ops.expire_confidential_pending(integer) from public;
grant execute on function ops.create_confidential_pending(text, text, text, text, text), ops.begin_confidential_pending(text, uuid), ops.my_confidential_pending(),
  ops.cancel_confidential_pending(text), ops.claim_confidential_pending(text, text) to obiba_app;
grant execute on function ops.expire_confidential_pending(integer) to obiba_worker;
