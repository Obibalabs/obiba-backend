create table ops.personal_payments (
  payment_id uuid primary key,
  client_ref text not null check (client_ref ~ '^[A-Za-z0-9_-]{16,64}$'),
  payer_uid text not null references identity.users(uid),
  source_account_id uuid not null references identity.personal_accounts(id),
  recipient_uid text not null references identity.users(uid),
  credit_ref text not null,
  amount numeric(39, 0) not null check (amount > 0 and amount <= 1000000000000000),
  money_request_id text references ops.money_requests(request_id),
  debit_journal_id bigint not null references ledger.journals(id),
  credit_journal_id bigint not null references ledger.journals(id),
  created_at timestamptz not null default now(),
  unique (payer_uid, client_ref),
  check (payer_uid <> recipient_uid)
);
create unique index personal_payments_one_per_request on ops.personal_payments(money_request_id) where money_request_id is not null;
create index personal_payments_by_payer on ops.personal_payments(payer_uid, created_at desc);
create index personal_payments_by_recipient on ops.personal_payments(recipient_uid, created_at desc);
alter table ops.personal_payments enable row level security;
create policy app_party on ops.personal_payments for select to obiba_app using (payer_uid = ops.current_uid() or recipient_uid = ops.current_uid());
create policy ops_read on ops.personal_payments for select to obiba_ops using (true);
grant select on ops.personal_payments to obiba_app, obiba_ops;

create function ops.party_label(p_uid text)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select left(case when u.handle is not null then u.display_name || ' (@' || u.handle || ')' else u.display_name end, 80)
    from identity.users u where u.uid = p_uid;
$$;

create function ops.pay_from_personal_account(
  p_payment_id uuid,
  p_client_ref text,
  p_source_account_id uuid,
  p_recipient_uid text,
  p_amount numeric,
  p_request_id text
)
returns table(status text, payment_id uuid, created boolean)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_prior ops.personal_payments;
  v_req ops.money_requests;
  v_src identity.personal_accounts;
  v_credit_ref text;
  v_src_ledger bigint;
  v_dst_ledger bigint;
  v_clearing bigint;
  v_avail numeric;
  v_debit bigint;
  v_credit bigint;
  v_outcome text;
begin
  if v_me is null then raise exception 'PAYMENT_UNAUTHENTICATED'; end if;
  if p_client_ref is null or p_client_ref !~ '^[A-Za-z0-9_-]{16,64}$'
     or p_amount is null or p_amount <= 0 or p_amount <> trunc(p_amount) or p_amount > 1000000000000000 then
    return query select 'INVALID'::text, null::uuid, false; return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('personal_payment:' || v_me, 0));
  select * into v_prior from ops.personal_payments x where x.payer_uid = v_me and x.client_ref = p_client_ref;
  if v_prior.payment_id is not null then
    return query select case when v_prior.source_account_id = p_source_account_id and v_prior.recipient_uid = p_recipient_uid
                                  and v_prior.amount = p_amount and v_prior.money_request_id is not distinct from p_request_id
                             then 'OK' else 'CONFLICT' end,
                        v_prior.payment_id, false;
    return;
  end if;

  if p_recipient_uid = v_me then
    return query select 'SELF'::text, null::uuid, false; return;
  end if;
  if p_recipient_uid is null or not exists (select 1 from identity.users u where u.uid = p_recipient_uid and u.status = 'active') then
    return query select 'RECIPIENT_UNAVAILABLE'::text, null::uuid, false; return;
  end if;

  if p_request_id is not null then
    select * into v_req from ops.money_requests m where m.request_id = p_request_id for update;
    v_outcome := case
      when v_req.request_id is null or v_req.payer_uid <> v_me then 'REQUEST_NOT_FOUND'
      when v_req.status = 'PAID' then 'REQUEST_ALREADY_PAID'
      when v_req.status <> 'PENDING' or v_req.permission not in ('NOT_NEEDED', 'ALLOWED', 'ALLOWED_ONCE') then 'REQUEST_CLOSED'
      when coalesce(v_req.opened_at, v_req.created_at) <= now() - (select pol.payable_ttl from ops.request_policy pol limit 1) then 'REQUEST_CLOSED'
      when exists (select 1 from ops.request_blocks b where b.blocker_uid = v_req.payer_uid and b.blocked_uid = v_req.requester_uid) then 'REQUEST_CLOSED'
      when ops.money_request_in_flight(v_req.request_id) then 'REQUEST_IN_PROGRESS'
      when v_req.requester_uid <> p_recipient_uid or v_req.amount <> p_amount then 'REQUEST_MISMATCH'
    end;
    if v_outcome is not null then
      return query select v_outcome, null::uuid, false; return;
    end if;
  end if;

  select * into v_src from identity.personal_accounts pa
   where pa.id = p_source_account_id and pa.uid = v_me and pa.status <> 'ARCHIVED'
   for update;
  v_outcome := case
    when v_src.id is null then 'SOURCE_NOT_FOUND'
    when v_src.account_type <> 'PUBLIC' or v_src.ledger_ref is null or left(v_src.ledger_ref, 7) = 'wallet:' then 'SOURCE_UNSUPPORTED'
    when v_src.status <> 'ACTIVE' then 'SOURCE_INACTIVE'
    when v_src.asset <> 'USDC' or v_src.asset_decimals <> 6 then 'ASSET_UNSUPPORTED'
  end;
  if v_outcome is not null then
    return query select v_outcome, null::uuid, false; return;
  end if;

  v_credit_ref := ops.personal_public_credit_ref(p_recipient_uid);
  if v_credit_ref = v_src.ledger_ref or left(v_credit_ref, 7) = 'wallet:' then
    return query select 'RECIPIENT_UNAVAILABLE'::text, null::uuid, false; return;
  end if;
  v_src_ledger := ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC');
  v_dst_ledger := ledger.ensure_account('REAL', 'WALLET', v_credit_ref, 'USDC');
  v_clearing := ledger.ensure_account('REAL', 'CLEARING', 'personal_payments', 'USDC');
  perform 1 from ledger.balances b where b.account_id = least(v_src_ledger, v_dst_ledger) for update;
  perform 1 from ledger.balances b where b.account_id = greatest(v_src_ledger, v_dst_ledger) for update;
  select b.posted - b.held into v_avail from ledger.balances b where b.account_id = v_src_ledger;
  if coalesce(v_avail, 0) < p_amount then
    return query select 'INSUFFICIENT_FUNDS'::text, null::uuid, false; return;
  end if;

  v_debit := ledger.post_journal_internal(
    'REAL', 'personal_payment:' || p_payment_id || ':debit', 'PERSONAL_PAYMENT_SENT',
    jsonb_build_array(
      jsonb_build_object('account_id', v_src_ledger, 'amount', (-p_amount)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', v_clearing, 'amount', p_amount::text, 'currency', 'USDC')
    ),
    jsonb_build_object('transfer_id', p_payment_id::text, 'counterparty_label', ops.party_label(p_recipient_uid),
                       'source_account_id', v_src.id::text, 'money_request_id', p_request_id)
  );
  v_credit := ledger.post_journal_internal(
    'REAL', 'personal_payment:' || p_payment_id || ':credit', 'PERSONAL_PAYMENT_RECEIVED',
    jsonb_build_array(
      jsonb_build_object('account_id', v_clearing, 'amount', (-p_amount)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', v_dst_ledger, 'amount', p_amount::text, 'currency', 'USDC')
    ),
    jsonb_build_object('transfer_id', p_payment_id::text, 'counterparty_label', ops.party_label(v_me), 'money_request_id', p_request_id)
  );
  insert into ops.personal_payments(payment_id, client_ref, payer_uid, source_account_id, recipient_uid, credit_ref, amount, money_request_id, debit_journal_id, credit_journal_id)
  values (p_payment_id, p_client_ref, v_me, v_src.id, p_recipient_uid, v_credit_ref, p_amount, p_request_id, v_debit, v_credit);

  if p_request_id is not null then
    update ops.money_requests set status = 'PAID', paid_op_id = 'personal_payment:' || p_payment_id, updated_at = now()
     where ops.money_requests.request_id = p_request_id;
    insert into ops.notifications(uid, kind, ref) values (v_req.requester_uid, 'MONEY_REQUEST_PAID', v_req.request_id) on conflict do nothing;
    perform ops.request_audit(v_me, 'request.paid_from_account', v_req.request_id, jsonb_build_object('payment_id', p_payment_id::text));
    insert into infra.outbox(topic, payload)
    select 'notify.email', jsonb_build_object('uid', v_req.requester_uid, 'kind', 'MONEY_REQUEST_PAID', 'ref', null,
             'dedupe', 'money-request:' || v_req.request_id || ':paid',
             'data', jsonb_build_object('requestId', v_req.request_id, 'name', u.display_name, 'handle', u.handle, 'units', v_req.amount::text,
                                        'decimals', 6, 'currency', 'USDC', 'note', v_req.note, 'firstTime', false,
                                        'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
      from identity.users u where u.uid = v_me;
  end if;
  return query select 'OK'::text, p_payment_id, true;
end $$;

create or replace function ops.money_request_in_flight(p_request_id text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.prepared_ops p where p.money_request_id = p_request_id and p.status in ('SUBMITTED', 'RELAYED', 'UNKNOWN', 'SETTLED'))
      or exists (select 1 from ops.personal_payments x where x.money_request_id = p_request_id)
      or ops.money_request_private_live(p_request_id);
$$;

create function ops.obiba_account_owner(p_account text)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.uid from chain.accounts a join identity.users u on u.uid = a.uid
   where a.account_id = p_account and a.status = 'active' and u.status = 'active';
$$;

revoke all on function ops.party_label(text), ops.pay_from_personal_account(uuid, text, uuid, text, numeric, text), ops.obiba_account_owner(text) from public;
grant execute on function ops.pay_from_personal_account(uuid, text, uuid, text, numeric, text), ops.obiba_account_owner(text) to obiba_app;
