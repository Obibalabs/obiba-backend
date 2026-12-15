drop function if exists ops.commerce_release_reconciliation();
drop function if exists bridge.fail_treasury_refund(text, text);
drop function if exists bridge.complete_treasury_refund(text, uuid);
drop function if exists bridge.pending_treasury_refunds(integer);
drop function if exists bridge.release_due_commerce_proceeds(integer);

drop function ops.commerce_balance(text);
create function ops.commerce_balance(p_business_id text)
returns table(available text, in_transit text, transferred text, payouts jsonb)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if ops.current_uid() is null or not ops.business_can(p_business_id, ops.current_uid(), 'payments.view') then
    raise exception 'BUSINESS_FORBIDDEN';
  end if;
  return query
    select ops.commerce_ledger_units('commerce:' || p_business_id)::text,
           ops.commerce_ledger_units('treasury_inbound:' || p_business_id)::text,
           ops.commerce_ledger_units('business_treasury:' || p_business_id)::text,
           coalesce((select jsonb_agg(jsonb_build_object('payoutId', x.payout_id, 'units', x.units::text, 'state', x.state, 'failure', x.failure,
                                                        'createdAt', x.created_at, 'completedAt', x.completed_at) order by x.created_at desc)
                       from (select * from ops.commerce_payouts y where y.business_id = p_business_id order by y.created_at desc limit 20) x), '[]'::jsonb);
end $$;
revoke all on function ops.commerce_balance(text) from public;
grant execute on function ops.commerce_balance(text) to obiba_app;

create or replace function ops.payout_commerce(p_payout_id text, p_business_id text, p_client_id text, p_units numeric)
returns table(status text, payout_id text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_prior ops.commerce_payouts;
  v_biz_ledger bigint;
  v_inbound bigint;
  v_bal ledger.balances;
  v_journal bigint;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if not ops.business_can(p_business_id, v_me, 'treasury.manage') then return query select 'FORBIDDEN'::text, null::text; return; end if;
  if p_units is null or p_units <= 0 or p_units <> trunc(p_units) then return query select 'INVALID'::text, null::text; return; end if;
  perform pg_advisory_xact_lock(hashtextextended('commerce_payout:' || p_business_id, 0));
  select * into v_prior from ops.commerce_payouts x where x.business_id = p_business_id and x.client_id = p_client_id;
  if v_prior.payout_id is not null then
    return query select case when v_prior.units = p_units and v_prior.created_by = v_me then 'OK' else 'CONFLICT' end, v_prior.payout_id;
    return;
  end if;
  v_biz_ledger := ledger.ensure_account('REAL', 'WALLET', 'commerce:' || p_business_id, 'USDC');
  select * into v_bal from ledger.balances b where b.account_id = v_biz_ledger for update;
  if v_bal.posted - v_bal.held < p_units then return query select 'INSUFFICIENT_FUNDS'::text, null::text; return; end if;
  v_inbound := ledger.ensure_account('REAL', 'CLEARING', 'treasury_inbound:' || p_business_id, 'USDC');
  v_journal := ledger.post_journal_internal(
    'REAL',
    'commerce_payout:' || p_payout_id,
    'COMMERCE_PAYOUT',
    jsonb_build_array(
      jsonb_build_object('account_id', v_biz_ledger, 'amount', (-p_units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', v_inbound, 'amount', p_units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', p_business_id, 'payout_id', p_payout_id, 'destination', 'BUSINESS_TREASURY')
  );
  insert into ops.commerce_payouts(payout_id, business_id, client_id, units, state, debit_journal_id, created_by)
  values (p_payout_id, p_business_id, p_client_id, p_units, 'PENDING', v_journal, v_me);
  return query select 'OK'::text, p_payout_id;
end $$;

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

drop function if exists ops.commerce_reserved_units(text);
drop function if exists ops.checkout_payment_reserve(text);
drop index if exists ops.checkout_refunds_treasury_pending;
alter table ops.checkout_refunds drop constraint if exists checkout_refunds_state_shape;
alter table ops.checkout_refunds
  drop column if exists completed_at,
  drop column if exists treasury_transfer_id,
  drop column if exists fee_returned,
  drop column if exists net_units,
  drop column if exists failure,
  drop column if exists state,
  drop column if exists source;
drop trigger if exists checkout_payments_release_defaults on ops.checkout_payments;
drop function if exists ops.checkout_payment_release_defaults();
drop index if exists ops.checkout_payments_release_due;
alter table ops.checkout_payments drop constraint if exists checkout_payments_release_pair;
alter table ops.checkout_payments
  drop column if exists release_error,
  drop column if exists released_at,
  drop column if exists release_payout_id,
  drop column if exists released_units,
  drop column if exists release_state,
  drop column if exists release_at;
