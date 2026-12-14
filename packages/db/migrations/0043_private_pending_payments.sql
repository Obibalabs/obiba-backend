create table ops.private_pending_payments (
  payment_id text primary key check (payment_id ~ '^[0-9a-f]{32}$'),
  sender_uid text not null references identity.users(uid),
  client_id text not null check (client_id ~ '^[A-Za-z0-9_-]{16,64}$'),
  recipient_uid text references identity.users(uid),
  recipient_email text check (recipient_email is null or (length(recipient_email) between 3 and 254 and recipient_email = lower(recipient_email))),
  amount numeric(39, 0) not null check (amount > 0),
  state text not null check (state in ('CREATED', 'AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM', 'READY_FOR_SETTLEMENT',
                                       'SETTLEMENT_PROCESSING', 'COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED', 'RECOVERY_REQUIRED')),
  token_hash bytea unique check (token_hash is null or length(token_hash) = 32),
  claim_mismatches integer not null default 0 check (claim_mismatches >= 0),
  recipient_account text check (recipient_account is null or recipient_account ~ '^G[A-Z2-7]{55}$'),
  operation_id text unique check (operation_id is null or operation_id ~ '^pt-[0-9a-f]{40}$'),
  transfer_commitment text unique check (transfer_commitment is null or transfer_commitment ~ '^[0-9a-f]{128}$'),
  tx_hash text check (tx_hash is null or tx_hash ~ '^[0-9a-f]{64}$'),
  failure text check (failure is null or failure ~ '^[a-z_]{2,48}$'),
  expires_at timestamptz not null,
  reminded_at timestamptz,
  sender_reminded_at timestamptz,
  claimed_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (sender_uid, client_id),
  check (recipient_uid is not null or recipient_email is not null),
  check (recipient_uid is distinct from sender_uid),
  check (state not in ('SETTLEMENT_PROCESSING', 'COMPLETED', 'RECOVERY_REQUIRED') or (operation_id is not null and recipient_account is not null)),
  check (state not in ('AWAITING_RECIPIENT_CLAIM', 'READY_FOR_SETTLEMENT') or recipient_uid is not null),
  check (state in ('CREATED', 'AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM') or token_hash is null)
);
create index private_pending_by_sender on ops.private_pending_payments(sender_uid, created_at desc);
create index private_pending_by_recipient on ops.private_pending_payments(recipient_uid, created_at desc) where recipient_uid is not null;
create index private_pending_due on ops.private_pending_payments(expires_at)
  where state in ('AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM', 'READY_FOR_SETTLEMENT');

create table ops.private_pending_payment_events (
  id bigserial primary key,
  payment_id text not null references ops.private_pending_payments(payment_id),
  from_state text,
  to_state text not null,
  actor text not null check (length(actor) between 1 and 64),
  reason text not null check (reason ~ '^[a-z_]{2,48}$'),
  at timestamptz not null
);
create index private_pending_events_by_payment on ops.private_pending_payment_events(payment_id, id);
create trigger private_pending_events_append_only before update or delete on ops.private_pending_payment_events
  for each statement execute function infra.reject_mutation();

alter table ops.private_pending_payments enable row level security;
alter table ops.private_pending_payment_events enable row level security;
create policy ops_read on ops.private_pending_payments for select to obiba_ops using (true);
create policy ops_read on ops.private_pending_payment_events for select to obiba_ops using (true);
grant select on ops.private_pending_payments, ops.private_pending_payment_events to obiba_ops;

create function ops.private_pending_allowed(p_from text, p_to text)
returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select (p_from, p_to) in (
    ('CREATED', 'AWAITING_RECIPIENT_ENROLLMENT'),
    ('AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM'),
    ('AWAITING_RECIPIENT_ENROLLMENT', 'CANCELLED'),
    ('AWAITING_RECIPIENT_ENROLLMENT', 'EXPIRED'),
    ('AWAITING_RECIPIENT_CLAIM', 'READY_FOR_SETTLEMENT'),
    ('AWAITING_RECIPIENT_CLAIM', 'AWAITING_RECIPIENT_ENROLLMENT'),
    ('AWAITING_RECIPIENT_CLAIM', 'CANCELLED'),
    ('AWAITING_RECIPIENT_CLAIM', 'EXPIRED'),
    ('READY_FOR_SETTLEMENT', 'SETTLEMENT_PROCESSING'),
    ('READY_FOR_SETTLEMENT', 'AWAITING_RECIPIENT_ENROLLMENT'),
    ('READY_FOR_SETTLEMENT', 'CANCELLED'),
    ('READY_FOR_SETTLEMENT', 'EXPIRED'),
    ('SETTLEMENT_PROCESSING', 'COMPLETED'),
    ('SETTLEMENT_PROCESSING', 'FAILED'),
    ('SETTLEMENT_PROCESSING', 'RECOVERY_REQUIRED'),
    ('RECOVERY_REQUIRED', 'COMPLETED'),
    ('RECOVERY_REQUIRED', 'FAILED')
  );
$$;

create function ops.private_pending_guard()
returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if new.state is distinct from old.state and not ops.private_pending_allowed(old.state, new.state) then
    raise exception 'private pending transition % -> % is not allowed', old.state, new.state using errcode = 'check_violation';
  end if;
  if new.sender_uid <> old.sender_uid or new.amount <> old.amount or new.client_id <> old.client_id
     or (old.recipient_uid is not null and new.recipient_uid is distinct from old.recipient_uid)
     or (old.operation_id is not null and new.operation_id is distinct from old.operation_id) then
    raise exception 'private pending payment terms are fixed' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
create trigger private_pending_guard before update on ops.private_pending_payments
  for each row execute function ops.private_pending_guard();

create function ops.private_pending_move(p_payment_id text, p_to text, p_actor text, p_reason text, p_now timestamptz)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_from text;
begin
  select state into v_from from ops.private_pending_payments where payment_id = p_payment_id;
  update ops.private_pending_payments
     set state = p_to,
         updated_at = p_now,
         token_hash = case when p_to in ('AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM') then token_hash else null end,
         completed_at = case when p_to = 'COMPLETED' then p_now else completed_at end
   where payment_id = p_payment_id;
  insert into ops.private_pending_payment_events(payment_id, from_state, to_state, actor, reason, at) values (p_payment_id, v_from, p_to, p_actor, p_reason, p_now);
end;
$$;

create function ops.private_pending_email(p_target jsonb, p_kind text, p_dedupe text, p_data jsonb)
returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  insert into infra.outbox(topic, payload)
  values ('notify.email', p_target || jsonb_build_object('kind', p_kind, 'ref', null, 'dedupe', p_dedupe, 'data', p_data));
$$;

create function ops.private_pending_iso(p_at timestamptz)
returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
$$;

create function bridge.create_private_pending(
  p_payment_id text, p_sender_uid text, p_client_id text, p_recipient_uid text, p_recipient_email text,
  p_amount text, p_token text, p_ttl_seconds integer, p_max_open integer, p_now bigint
)
returns table(payment_id text, state text, expires_at bigint, created boolean)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_now timestamptz := to_timestamp(p_now);
  v_row ops.private_pending_payments;
  v_target jsonb;
begin
  if p_recipient_email is not null and p_recipient_uid is not null then raise exception 'PENDING_RECIPIENT_AMBIGUOUS'; end if;
  if p_ttl_seconds < 3600 or p_ttl_seconds > 2592000 then raise exception 'PENDING_TTL_INVALID'; end if;
  perform pg_advisory_xact_lock(hashtextextended('private_pending:' || p_sender_uid, 0));
  select * into v_row from ops.private_pending_payments x where x.sender_uid = p_sender_uid and x.client_id = p_client_id;
  if found then
    if v_row.amount::text <> p_amount or v_row.recipient_uid is distinct from p_recipient_uid or v_row.recipient_email is distinct from p_recipient_email then
      raise exception 'PENDING_CONFLICT';
    end if;
    return query select v_row.payment_id, v_row.state, extract(epoch from v_row.expires_at)::bigint, false;
    return;
  end if;
  if (select count(*) from ops.private_pending_payments x
       where x.sender_uid = p_sender_uid and x.state in ('AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM', 'READY_FOR_SETTLEMENT', 'SETTLEMENT_PROCESSING')) >= p_max_open then
    raise exception 'PENDING_LIMIT';
  end if;
  insert into ops.private_pending_payments(payment_id, sender_uid, client_id, recipient_uid, recipient_email, amount, state, token_hash, expires_at, created_at, updated_at)
  values (p_payment_id, p_sender_uid, p_client_id, p_recipient_uid, p_recipient_email, p_amount::numeric, 'CREATED',
          sha256(convert_to(p_token, 'UTF8')), v_now + make_interval(secs => p_ttl_seconds), v_now, v_now)
  returning * into v_row;
  insert into ops.private_pending_payment_events(payment_id, from_state, to_state, actor, reason, at) values (p_payment_id, null, 'CREATED', p_sender_uid, 'sender_initiated', v_now);
  perform ops.private_pending_move(p_payment_id, 'AWAITING_RECIPIENT_ENROLLMENT', 'system', 'recipient_not_enrolled', v_now);
  v_target := case when p_recipient_uid is not null then jsonb_build_object('uid', p_recipient_uid) else jsonb_build_object('email', p_recipient_email) end;
  perform ops.private_pending_email(v_target, 'PRIVATE_PAYMENT_WAITING', 'private-pending:' || p_payment_id || ':waiting',
    jsonb_build_object('token', p_token, 'expiresAt', ops.private_pending_iso(v_row.expires_at), 'reminder', false));
  return query select v_row.payment_id, 'AWAITING_RECIPIENT_ENROLLMENT'::text, extract(epoch from v_row.expires_at)::bigint, true;
end;
$$;

create function bridge.claim_private_pending(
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

create function bridge.promote_private_pending(p_recipient_uid text, p_now bigint)
returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id text;
  v_n integer := 0;
begin
  for v_id in
    select x.payment_id from ops.private_pending_payments x
     where x.recipient_uid = p_recipient_uid and x.state = 'AWAITING_RECIPIENT_ENROLLMENT' and x.expires_at > to_timestamp(p_now)
     order by x.created_at for update
  loop
    perform ops.private_pending_move(v_id, 'AWAITING_RECIPIENT_CLAIM', 'system', 'recipient_account_verified', to_timestamp(p_now));
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;

create function bridge.private_pending_target(p_payment_id text, p_sender_uid text)
returns table(state text, recipient_uid text, recipient_account text, amount text, expires_at bigint, operation_id text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.state, x.recipient_uid, x.recipient_account, x.amount::text, extract(epoch from x.expires_at)::bigint, x.operation_id
    from ops.private_pending_payments x
   where x.payment_id = p_payment_id and x.sender_uid = p_sender_uid;
$$;

create function bridge.begin_private_pending_settlement(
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
  if v_row.state <> 'READY_FOR_SETTLEMENT' then return 'NOT_READY'; end if;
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

create function bridge.finish_private_pending_settlement(p_operation_id text, p_outcome text, p_tx_hash text, p_reason text, p_now bigint)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_now timestamptz := to_timestamp(p_now);
  v_row ops.private_pending_payments;
begin
  if p_outcome not in ('COMPLETED', 'FAILED', 'RECOVERY_REQUIRED') then raise exception 'PENDING_OUTCOME_INVALID'; end if;
  select * into v_row from ops.private_pending_payments x where x.operation_id = p_operation_id for update;
  if not found then return 'NOT_FOUND'; end if;
  if v_row.state = p_outcome then return 'OK'; end if;
  if not ops.private_pending_allowed(v_row.state, p_outcome) then return v_row.state; end if;
  if p_outcome = 'COMPLETED' then
    update ops.private_pending_payments set tx_hash = p_tx_hash where payment_id = v_row.payment_id;
  else
    update ops.private_pending_payments set failure = p_reason where payment_id = v_row.payment_id;
  end if;
  perform ops.private_pending_move(v_row.payment_id, p_outcome, 'system', p_reason, v_now);
  if p_outcome <> 'RECOVERY_REQUIRED' then
    perform ops.private_pending_email(jsonb_build_object('uid', v_row.sender_uid), 'PRIVATE_PAYMENT_CLOSED', 'private-pending:' || v_row.payment_id || ':closed',
      jsonb_build_object('outcome', p_outcome, 'at', ops.private_pending_iso(v_now)));
  end if;
  return 'OK';
end;
$$;

create function bridge.cancel_private_pending(p_payment_id text, p_sender_uid text, p_now bigint)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.private_pending_payments;
begin
  select * into v_row from ops.private_pending_payments x where x.payment_id = p_payment_id and x.sender_uid = p_sender_uid for update;
  if not found then return 'NOT_FOUND'; end if;
  if v_row.state = 'CANCELLED' then return 'CANCELLED'; end if;
  if v_row.state in ('SETTLEMENT_PROCESSING', 'RECOVERY_REQUIRED') then return 'SETTLING'; end if;
  if v_row.state not in ('AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM', 'READY_FOR_SETTLEMENT') then return v_row.state; end if;
  perform ops.private_pending_move(v_row.payment_id, 'CANCELLED', p_sender_uid, 'sender_cancelled', to_timestamp(p_now));
  return 'CANCELLED';
end;
$$;

create function bridge.sweep_private_pending(p_now bigint, p_remind_after_seconds integer, p_sender_remind_after_seconds integer, p_limit integer)
returns table(payment_id text, action text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_now timestamptz := to_timestamp(p_now);
  v_row ops.private_pending_payments;
begin
  for v_row in
    select * from ops.private_pending_payments x
     where x.state in ('AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM', 'READY_FOR_SETTLEMENT') and x.expires_at <= v_now
     order by x.expires_at limit p_limit for update skip locked
  loop
    perform ops.private_pending_move(v_row.payment_id, 'EXPIRED', 'system', 'expired', v_now);
    perform ops.private_pending_email(jsonb_build_object('uid', v_row.sender_uid), 'PRIVATE_PAYMENT_CLOSED', 'private-pending:' || v_row.payment_id || ':closed',
      jsonb_build_object('outcome', 'EXPIRED', 'at', ops.private_pending_iso(v_now)));
    return query select v_row.payment_id, 'EXPIRED'::text;
  end loop;
  for v_row in
    select * from ops.private_pending_payments x
     where x.state = 'READY_FOR_SETTLEMENT' and x.sender_reminded_at is null and x.expires_at > v_now
       and x.claimed_at + make_interval(secs => p_sender_remind_after_seconds) <= v_now
     order by x.claimed_at limit p_limit for update skip locked
  loop
    update ops.private_pending_payments set sender_reminded_at = v_now, updated_at = v_now where ops.private_pending_payments.payment_id = v_row.payment_id;
    insert into ops.private_pending_payment_events(payment_id, from_state, to_state, actor, reason, at) values (v_row.payment_id, v_row.state, v_row.state, 'system', 'sender_reminder_sent', v_now);
    perform ops.private_pending_email(jsonb_build_object('uid', v_row.sender_uid), 'PRIVATE_PAYMENT_READY', 'private-pending:' || v_row.payment_id || ':ready-reminder',
      jsonb_build_object('expiresAt', ops.private_pending_iso(v_row.expires_at)));
    return query select v_row.payment_id, 'REMIND_SENDER'::text;
  end loop;
  return query
    select x.payment_id, 'REMIND'::text from ops.private_pending_payments x
     where x.state in ('AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM') and x.reminded_at is null and x.token_hash is not null
       and x.created_at + make_interval(secs => p_remind_after_seconds) <= v_now and x.expires_at > v_now
     order by x.created_at limit p_limit;
end;
$$;

create function bridge.remind_private_pending(p_payment_id text, p_token text, p_now bigint)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.private_pending_payments;
  v_target jsonb;
begin
  select * into v_row from ops.private_pending_payments x where x.payment_id = p_payment_id for update;
  if not found or v_row.reminded_at is not null or v_row.token_hash is null or v_row.state not in ('AWAITING_RECIPIENT_ENROLLMENT', 'AWAITING_RECIPIENT_CLAIM') then return false; end if;
  update ops.private_pending_payments set token_hash = sha256(convert_to(p_token, 'UTF8')), reminded_at = to_timestamp(p_now), updated_at = to_timestamp(p_now)
   where payment_id = p_payment_id;
  insert into ops.private_pending_payment_events(payment_id, from_state, to_state, actor, reason, at) values (p_payment_id, v_row.state, v_row.state, 'system', 'reminder_sent', to_timestamp(p_now));
  v_target := case when v_row.recipient_uid is not null then jsonb_build_object('uid', v_row.recipient_uid) else jsonb_build_object('email', v_row.recipient_email) end;
  perform ops.private_pending_email(v_target, 'PRIVATE_PAYMENT_WAITING', 'private-pending:' || p_payment_id || ':reminder',
    jsonb_build_object('token', p_token, 'expiresAt', ops.private_pending_iso(v_row.expires_at), 'reminder', true));
  return true;
end;
$$;

create function bridge.private_pending_processing(p_limit integer)
returns table(operation_id text, updated_at bigint, state text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.operation_id, extract(epoch from x.updated_at)::bigint, x.state
    from ops.private_pending_payments x
   where x.state in ('SETTLEMENT_PROCESSING', 'RECOVERY_REQUIRED')
   order by x.updated_at limit p_limit;
$$;

create function bridge.private_pending_list(p_uid text)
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
           'txHash', x.tx_hash)
         order by x.created_at desc), '[]'::jsonb)
    from ops.private_pending_payments x
    join identity.users s on s.uid = x.sender_uid
    left join identity.users r on r.uid = x.recipient_uid
   where (x.sender_uid = p_uid or x.recipient_uid = p_uid)
     and (x.state not in ('COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED') or x.updated_at > now() - interval '30 days');
$$;

revoke all on function ops.private_pending_allowed(text, text), ops.private_pending_move(text, text, text, text, timestamptz),
  ops.private_pending_email(jsonb, text, text, jsonb), ops.private_pending_iso(timestamptz),
  bridge.create_private_pending(text, text, text, text, text, text, text, integer, integer, bigint),
  bridge.claim_private_pending(text, text, text, text, boolean, text, integer, integer, bigint),
  bridge.promote_private_pending(text, bigint), bridge.private_pending_target(text, text),
  bridge.begin_private_pending_settlement(text, text, text, text, text, bigint),
  bridge.finish_private_pending_settlement(text, text, text, text, bigint), bridge.cancel_private_pending(text, text, bigint),
  bridge.sweep_private_pending(bigint, integer, integer, integer), bridge.remind_private_pending(text, text, bigint),
  bridge.private_pending_processing(integer), bridge.private_pending_list(text) from public;
grant execute on function bridge.create_private_pending(text, text, text, text, text, text, text, integer, integer, bigint),
  bridge.claim_private_pending(text, text, text, text, boolean, text, integer, integer, bigint),
  bridge.promote_private_pending(text, bigint), bridge.private_pending_target(text, text),
  bridge.begin_private_pending_settlement(text, text, text, text, text, bigint),
  bridge.finish_private_pending_settlement(text, text, text, text, bigint), bridge.cancel_private_pending(text, text, bigint),
  bridge.sweep_private_pending(bigint, integer, integer, integer), bridge.remind_private_pending(text, text, bigint),
  bridge.private_pending_processing(integer), bridge.private_pending_list(text) to obiba_confidential_bridge;
