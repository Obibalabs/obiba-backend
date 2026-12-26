alter table ops.private_pending_payments
  add column rail text not null default 'DEVICE' check (rail in ('DEVICE', 'SAVINGS')),
  add column savings_operation_id uuid unique references starknet.strk20_operations(id);

do $$
declare
  c record;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'ops.private_pending_payments'::regclass and contype = 'c'
       and pg_get_constraintdef(oid) like '%operation_id IS NOT NULL%' and pg_get_constraintdef(oid) like '%recipient_account IS NOT NULL%'
  loop
    execute format('alter table ops.private_pending_payments drop constraint %I', c.conname);
  end loop;
end $$;

alter table ops.private_pending_payments
  add constraint private_pending_settlement_reference check (
    state not in ('SETTLEMENT_PROCESSING', 'COMPLETED', 'RECOVERY_REQUIRED')
    or (rail = 'DEVICE' and operation_id is not null and recipient_account is not null)
    or (rail = 'SAVINGS' and savings_operation_id is not null)),
  add constraint private_pending_savings_operation check (savings_operation_id is null or rail = 'SAVINGS');

create table starknet.strk20_registrations (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references starknet.accounts(id),
  state text not null default 'PREPARED' check (state in ('PREPARED', 'SUBMITTED', 'FAILED')),
  transaction_hash text unique check (transaction_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (state <> 'SUBMITTED' or transaction_hash is not null)
);
create unique index strk20_one_open_registration on starknet.strk20_registrations(account_id) where state = 'PREPARED';
alter table starknet.strk20_registrations enable row level security;
create policy strk20_registrations_worker on starknet.strk20_registrations for all to obiba_worker using (true) with check (true);
grant select, insert, update on starknet.strk20_registrations to obiba_worker;

create function starknet.receiving_account(p_uid text)
returns uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.id from starknet.accounts a
   where a.owner_uid = p_uid and a.account_class = 'PERSONAL' and a.business_id is null
     and a.gateway_admitted and a.can_receive and not a.frozen and a.status = 'ACTIVE'
   order by a.created_at limit 1;
$$;
revoke all on function starknet.receiving_account(text) from public;
grant usage on schema starknet to obiba_migrator;
grant execute on function starknet.receiving_account(text) to obiba_migrator;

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

create or replace function bridge.promote_private_pending(p_recipient_uid text, p_now bigint)
returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id text;
  v_n integer := 0;
begin
  for v_id in
    select x.payment_id from ops.private_pending_payments x
     where x.recipient_uid = p_recipient_uid and x.rail = 'DEVICE' and x.state = 'AWAITING_RECIPIENT_ENROLLMENT' and x.expires_at > to_timestamp(p_now)
     order by x.created_at for update
  loop
    perform ops.private_pending_move(v_id, 'AWAITING_RECIPIENT_CLAIM', 'system', 'recipient_account_verified', to_timestamp(p_now));
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;

create or replace function bridge.begin_private_pending_settlement(
  p_payment_id text, p_sender_uid text, p_operation_id text, p_recipient_account text, p_commitment text, p_now bigint
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_now timestamptz := to_timestamp(p_now);
  v_row ops.private_pending_payments;
begin
  select * into v_row from ops.private_pending_payments x where x.payment_id = p_payment_id and x.sender_uid = p_sender_uid for update;
  if not found then return 'NOT_FOUND'; end if;
  if v_row.state in ('SETTLEMENT_PROCESSING', 'COMPLETED', 'RECOVERY_REQUIRED') and v_row.operation_id = p_operation_id then return 'OK'; end if;
  if v_row.rail <> 'DEVICE' or v_row.state <> 'READY_FOR_SETTLEMENT' then return 'NOT_READY'; end if;
  if v_row.expires_at <= v_now then
    perform ops.private_pending_move(v_row.payment_id, 'EXPIRED', 'system', 'expired_before_settlement', v_now);
    return 'EXPIRED';
  end if;
  if p_recipient_account is null or p_recipient_account is distinct from v_row.recipient_account then
    update ops.private_pending_payments set recipient_account = null where payment_id = v_row.payment_id;
    perform ops.private_pending_move(v_row.payment_id, 'AWAITING_RECIPIENT_ENROLLMENT', 'system', 'recipient_account_unavailable', v_now);
    return 'RECIPIENT_NOT_READY';
  end if;
  if exists (select 1 from ops.private_pending_payments x where x.transfer_commitment = p_commitment) then return 'DUPLICATE'; end if;
  update ops.private_pending_payments set operation_id = p_operation_id, transfer_commitment = p_commitment where payment_id = v_row.payment_id;
  perform ops.private_pending_move(v_row.payment_id, 'SETTLEMENT_PROCESSING', p_sender_uid, 'sender_submitted_transfer', v_now);
  return 'OK';
end;
$$;

create or replace function bridge.private_pending_processing(p_limit integer)
returns table(operation_id text, updated_at bigint, state text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.operation_id, extract(epoch from x.updated_at)::bigint, x.state
    from ops.private_pending_payments x
   where x.rail = 'DEVICE' and x.state in ('SETTLEMENT_PROCESSING', 'RECOVERY_REQUIRED')
   order by x.updated_at limit p_limit;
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

create function ops.create_savings_pending(p_payment_id text, p_client_id text, p_recipient_account text, p_amount text, p_token text, p_ttl_seconds integer, p_max_open integer)
returns table(payment_id text, expires_at bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_to text;
  v_out record;
begin
  if v_me is null then raise exception 'PENDING_RECIPIENT_UNKNOWN'; end if;
  select u.uid into v_to from chain.accounts a join identity.users u on u.uid = a.uid
   where a.account_id = p_recipient_account and a.status = 'active' and u.status = 'active' and u.uid <> v_me;
  if v_to is null then raise exception 'PENDING_RECIPIENT_UNKNOWN'; end if;
  select * into v_out from bridge.create_private_pending(p_payment_id, v_me, p_client_id, v_to, null, p_amount, p_token,
    p_ttl_seconds, p_max_open, extract(epoch from now())::bigint);
  if v_out.created then
    update ops.private_pending_payments x set rail = 'SAVINGS' where x.payment_id = v_out.payment_id;
  end if;
  return query select v_out.payment_id::text, v_out.expires_at::bigint;
end;
$$;

create function ops.ready_savings_pending(p_grace_seconds integer)
returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_row ops.private_pending_payments;
  v_n integer := 0;
begin
  if v_me is null then return 0; end if;
  for v_row in
    select * from ops.private_pending_payments x
     where x.recipient_uid = v_me and x.rail = 'SAVINGS' and x.state = 'AWAITING_RECIPIENT_ENROLLMENT' and x.expires_at > now()
     order by x.created_at for update
  loop
    perform ops.private_pending_move(v_row.payment_id, 'AWAITING_RECIPIENT_CLAIM', 'system', 'recipient_account_verified', now());
    update ops.private_pending_payments x
       set claimed_at = now(), expires_at = greatest(x.expires_at, now() + make_interval(secs => p_grace_seconds))
     where x.payment_id = v_row.payment_id returning * into v_row;
    perform ops.private_pending_move(v_row.payment_id, 'READY_FOR_SETTLEMENT', v_me, 'recipient_claimed', now());
    perform ops.private_pending_email(jsonb_build_object('uid', v_row.sender_uid), 'PRIVATE_PAYMENT_READY',
      'private-pending:' || v_row.payment_id || ':ready', jsonb_build_object('expiresAt', ops.private_pending_iso(v_row.expires_at)));
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;

create function ops.begin_savings_pending(p_payment_id text, p_operation_id uuid)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_row ops.private_pending_payments;
begin
  if v_me is null then return false; end if;
  select * into v_row from ops.private_pending_payments x where x.payment_id = p_payment_id and x.sender_uid = v_me for update;
  if not found or v_row.rail <> 'SAVINGS' or v_row.state <> 'READY_FOR_SETTLEMENT' or v_row.expires_at <= now()
     or v_row.savings_operation_id is not null then
    return false;
  end if;
  if not exists (
    select 1 from starknet.strk20_operations o
      join starknet.accounts s on s.id = o.account_id and s.owner_uid = v_me
      join starknet.accounts r on r.id = o.recipient_id and r.owner_uid = v_row.recipient_uid
     where o.id = p_operation_id and o.direction = 'TRANSFER' and o.state = 'PREPARED'
       and o.reservation_expires_at > now() and o.amount_units = v_row.amount) then
    return false;
  end if;
  update ops.private_pending_payments x set savings_operation_id = p_operation_id where x.payment_id = p_payment_id;
  return true;
end;
$$;

create function ops.follow_savings_pending()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.private_pending_payments;
  v_outcome text;
begin
  select * into v_row from ops.private_pending_payments x where x.savings_operation_id = new.id for update;
  if not found or v_row.state not in ('READY_FOR_SETTLEMENT', 'SETTLEMENT_PROCESSING') then return null; end if;
  if new.state = 'EXPIRED' then
    if v_row.state = 'READY_FOR_SETTLEMENT' then
      update ops.private_pending_payments x set savings_operation_id = null where x.payment_id = v_row.payment_id;
    end if;
    return null;
  end if;
  if new.state = 'PREPARED' then return null; end if;
  if v_row.state = 'READY_FOR_SETTLEMENT' then
    perform ops.private_pending_move(v_row.payment_id, 'SETTLEMENT_PROCESSING', v_row.sender_uid, 'sender_submitted_transfer', now());
  end if;
  v_outcome := case when new.state in ('REVERTED', 'SUPERSEDED') then 'FAILED'
                    when new.state = 'RECONCILED' or new.l2_confirmed_at is not null then 'COMPLETED' end;
  if v_outcome is null then return null; end if;
  if v_outcome = 'COMPLETED' then
    update ops.private_pending_payments x set tx_hash = lpad(substr(new.transaction_hash, 3), 64, '0') where x.payment_id = v_row.payment_id;
  else
    update ops.private_pending_payments x set failure = 'transfer_failed' where x.payment_id = v_row.payment_id;
  end if;
  perform ops.private_pending_move(v_row.payment_id, v_outcome, 'system',
    case v_outcome when 'COMPLETED' then 'settlement_confirmed' else 'transfer_failed' end, now());
  perform ops.private_pending_email(jsonb_build_object('uid', v_row.sender_uid), 'PRIVATE_PAYMENT_CLOSED',
    'private-pending:' || v_row.payment_id || ':closed', jsonb_build_object('outcome', v_outcome, 'at', ops.private_pending_iso(now())));
  return null;
end;
$$;

create trigger private_pending_savings_payment after update of state, l2_confirmed_at on starknet.strk20_operations
  for each row when (new.direction = 'TRANSFER') execute function ops.follow_savings_pending();

revoke all on function ops.create_savings_pending(text, text, text, text, text, integer, integer), ops.ready_savings_pending(integer),
  ops.begin_savings_pending(text, uuid), ops.follow_savings_pending() from public;
grant execute on function ops.create_savings_pending(text, text, text, text, text, integer, integer), ops.ready_savings_pending(integer),
  ops.begin_savings_pending(text, uuid) to obiba_app;
