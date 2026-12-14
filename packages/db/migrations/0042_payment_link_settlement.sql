alter table ops.checkout_payments
  add column source_account_id uuid references identity.personal_accounts(id),
  add column journal_id bigint references ledger.journals(id),
  add constraint checkout_payments_ledger_pair check ((source_account_id is null) = (journal_id is null));

alter table ops.checkout_refunds
  add column journal_id bigint references ledger.journals(id);

create table ops.checkout_payment_events (
  id bigserial primary key,
  checkout_id text not null,
  payer_uid text not null references identity.users(uid),
  source_account_id uuid,
  outcome text not null check (outcome ~ '^[A-Z_]{2,32}$'),
  created_at timestamptz not null default now()
);
create index checkout_payment_events_by_checkout on ops.checkout_payment_events(checkout_id, created_at desc);
create trigger checkout_payment_events_append_only before update or delete on ops.checkout_payment_events
  for each statement execute function infra.reject_mutation();
grant select on ops.checkout_payment_events to obiba_ops;

create function ops.pay_checkout_from_account(
  p_checkout_id text,
  p_payment_id text,
  p_receipt text,
  p_source_account_id uuid,
  p_payer_name text,
  p_fee_bps integer,
  p_quote_seconds integer,
  p_expected_usdc numeric
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_c ops.checkouts;
  v_owner text;
  v_src identity.personal_accounts;
  v_src_ledger bigint;
  v_biz_ledger bigint;
  v_fee_ledger bigint;
  v_bal ledger.balances;
  v_fee numeric;
  v_entries jsonb;
  v_journal bigint;
  v_outcome text;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if p_fee_bps < 0 or p_fee_bps > 1000 then raise exception 'COMMERCE_FEE_INVALID'; end if;

  select * into v_c from ops.checkouts c where c.checkout_id = p_checkout_id for update;
  if v_c.checkout_id is null then return 'NOT_FOUND'; end if;

  v_outcome := case
    when v_c.status = 'PAID' and exists (select 1 from ops.checkout_payments p where p.payment_id = v_c.payment_id and p.payer_uid = v_me) then 'ALREADY_PAID'
    when v_c.status <> 'OPEN' then v_c.status
    when v_c.expires_at <= now() then 'EXPIRED'
  end;
  if v_outcome is null then
    select b.owner_uid into v_owner from ops.businesses b where b.business_id = v_c.business_id;
    v_outcome := case
      when v_owner = v_me then 'OWN'
      when v_c.requested_uid is not null and v_c.requested_uid is distinct from v_me then 'NOT_FOR_YOU'
      when v_c.quoted_at < now() - make_interval(secs => p_quote_seconds) then 'QUOTE_EXPIRED'
      when v_c.usdc <> p_expected_usdc then 'QUOTE_EXPIRED'
    end;
  end if;
  if v_outcome is not null then
    insert into ops.checkout_payment_events(checkout_id, payer_uid, source_account_id, outcome) values (p_checkout_id, v_me, p_source_account_id, v_outcome);
    return v_outcome;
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
  if v_outcome is null then
    v_src_ledger := ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, v_src.asset);
    select * into v_bal from ledger.balances b where b.account_id = v_src_ledger for update;
    if v_bal.posted - v_bal.held < v_c.usdc then v_outcome := 'INSUFFICIENT_FUNDS'; end if;
  end if;
  if v_outcome is not null then
    insert into ops.checkout_payment_events(checkout_id, payer_uid, source_account_id, outcome) values (p_checkout_id, v_me, v_src.id, v_outcome);
    return v_outcome;
  end if;

  v_fee := (v_c.usdc * p_fee_bps) / 10000;
  v_fee := trunc(v_fee);
  v_biz_ledger := ledger.ensure_account('REAL', 'WALLET', 'commerce:' || v_c.business_id, 'USDC');
  v_entries := jsonb_build_array(
    jsonb_build_object('account_id', v_src_ledger, 'amount', (-v_c.usdc)::text, 'currency', 'USDC'),
    jsonb_build_object('account_id', v_biz_ledger, 'amount', (v_c.usdc - v_fee)::text, 'currency', 'USDC')
  );
  if v_fee > 0 then
    v_fee_ledger := ledger.ensure_account('REAL', 'TREASURY', 'treasury:commerce_fees', 'USDC');
    v_entries := v_entries || jsonb_build_array(jsonb_build_object('account_id', v_fee_ledger, 'amount', v_fee::text, 'currency', 'USDC'));
  end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'checkout_pay:' || p_payment_id,
    'CHECKOUT_PAYMENT',
    v_entries,
    jsonb_build_object('checkout_id', v_c.checkout_id, 'payment_id', p_payment_id, 'business_id', v_c.business_id, 'source_account_id', v_src.id::text)
  );

  insert into ops.checkout_payments(payment_id, receipt, checkout_id, business_id, amount, rate, usdc, fee, method, wallet, payer_uid, payer_name, payer_account,
                                    tx_ref, settles_at, source_account_id, journal_id)
  values (p_payment_id, p_receipt, v_c.checkout_id, v_c.business_id, v_c.amount, v_c.rate, v_c.usdc, v_fee, 'OBIBA', null, v_me, p_payer_name,
          v_src.wallet_address, 'obiba-ledger-' || lpad(v_journal::text, 12, '0'), now(), v_src.id, v_journal);
  update ops.checkouts set status = 'PAID', payment_id = p_payment_id where checkout_id = v_c.checkout_id;
  insert into ops.checkout_payment_events(checkout_id, payer_uid, source_account_id, outcome) values (p_checkout_id, v_me, v_src.id, 'PAID');
  return 'OK';
end;
$$;

create or replace function ops.refund_checkout_payment(p_refund_id text, p_payment_id text, p_amount numeric, p_reason text, p_complete_seconds integer)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_p ops.checkout_payments;
  v_src identity.personal_accounts;
  v_refunded numeric;
  v_usdc numeric;
  v_biz_ledger bigint;
  v_src_ledger bigint;
  v_bal ledger.balances;
  v_journal bigint;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  select * into v_p from ops.checkout_payments p where p.payment_id = p_payment_id for update;
  if v_p.payment_id is null then return 'NOT_FOUND'; end if;
  if not ops.business_can(v_p.business_id, v_me, 'payments.refund') then return 'NOT_FOUND'; end if;
  if v_p.settles_at > now() then return 'PROCESSING'; end if;
  if p_amount <= 0 then return 'INVALID'; end if;
  select coalesce(sum(r.amount), 0) into v_refunded from ops.checkout_refunds r where r.payment_id = p_payment_id;
  if v_refunded + p_amount > v_p.amount then return 'TOO_MUCH'; end if;
  v_usdc := ceil((p_amount / v_p.amount) * v_p.usdc);
  if v_p.journal_id is null then
    insert into ops.checkout_refunds(refund_id, payment_id, amount, usdc, reason, created_by, completes_at)
    values (p_refund_id, p_payment_id, p_amount, v_usdc, p_reason, v_me, now() + make_interval(secs => p_complete_seconds));
    return 'OK';
  end if;
  select * into v_src from identity.personal_accounts pa where pa.id = v_p.source_account_id;
  v_biz_ledger := ledger.ensure_account('REAL', 'WALLET', 'commerce:' || v_p.business_id, 'USDC');
  v_src_ledger := ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC');
  select * into v_bal from ledger.balances b where b.account_id = v_biz_ledger for update;
  if v_bal.posted - v_bal.held < v_usdc then return 'MERCHANT_BALANCE_LOW'; end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'checkout_refund:' || p_refund_id,
    'CHECKOUT_REFUND',
    jsonb_build_array(
      jsonb_build_object('account_id', v_biz_ledger, 'amount', (-v_usdc)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', v_src_ledger, 'amount', v_usdc::text, 'currency', 'USDC')
    ),
    jsonb_build_object('payment_id', p_payment_id, 'refund_id', p_refund_id, 'business_id', v_p.business_id)
  );
  insert into ops.checkout_refunds(refund_id, payment_id, amount, usdc, reason, created_by, completes_at, journal_id)
  values (p_refund_id, p_payment_id, p_amount, v_usdc, p_reason, v_me, now(), v_journal);
  return 'OK';
end;
$$;

revoke all on function ops.pay_checkout_from_account(text, text, text, uuid, text, integer, integer, numeric) from public;
grant execute on function ops.pay_checkout_from_account(text, text, text, uuid, text, integer, integer, numeric) to obiba_app;
