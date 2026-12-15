alter table ops.checkout_payments
  add column release_at timestamptz,
  add column release_state text not null default 'HELD' check (release_state in ('HELD', 'RELEASED', 'NOTHING_TO_RELEASE', 'NOT_LEDGERED')),
  add column released_units numeric(39, 0) check (released_units is null or released_units >= 0),
  add column release_payout_id text references ops.commerce_payouts(payout_id),
  add column released_at timestamptz,
  add column release_error text check (release_error is null or release_error ~ '^[a-z_]{2,48}$');

update ops.checkout_payments p
   set release_at = p.created_at,
       release_state = case when p.journal_id is null then 'NOT_LEDGERED' else 'HELD' end;
alter table ops.checkout_payments alter column release_at set not null;
alter table ops.checkout_payments add constraint checkout_payments_release_pair check ((release_state = 'RELEASED') = (release_payout_id is not null));
create index checkout_payments_release_due on ops.checkout_payments(release_at) where release_state = 'HELD';

create function ops.checkout_payment_release_defaults()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  new.release_at := coalesce(new.created_at, now());
  new.release_state := case when new.journal_id is null then 'NOT_LEDGERED' else 'HELD' end;
  new.released_units := null;
  new.release_payout_id := null;
  new.released_at := null;
  new.release_error := null;
  return new;
end $$;
create trigger checkout_payments_release_defaults before insert on ops.checkout_payments
  for each row execute function ops.checkout_payment_release_defaults();

alter table ops.checkout_refunds
  add column source text not null default 'SALES' check (source in ('SALES', 'TREASURY', 'NONE')),
  add column state text not null default 'COMPLETED' check (state in ('PENDING', 'COMPLETED', 'FAILED')),
  add column failure text check (failure is null or failure ~ '^[a-z_]{2,48}$'),
  add column net_units numeric(39, 0) check (net_units is null or net_units >= 0),
  add column fee_returned numeric(39, 0) not null default 0 check (fee_returned >= 0),
  add column treasury_transfer_id uuid,
  add column completed_at timestamptz;
update ops.checkout_refunds r
   set source = case when r.journal_id is null then 'NONE' else 'SALES' end,
       net_units = case when r.journal_id is null then 0 else r.usdc end,
       completed_at = r.completes_at;
alter table ops.checkout_refunds add constraint checkout_refunds_state_shape check (
  (state = 'FAILED') = (failure is not null)
  and (source <> 'TREASURY' or state <> 'COMPLETED' or (journal_id is not null and treasury_transfer_id is not null))
  and (source <> 'SALES' or (state = 'COMPLETED' and journal_id is not null))
);
create index checkout_refunds_treasury_pending on ops.checkout_refunds(created_at) where source = 'TREASURY' and state = 'PENDING';

create function ops.checkout_payment_reserve(p_payment_id text)
returns numeric
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select greatest(p.usdc - p.fee - coalesce((select sum(r.net_units) from ops.checkout_refunds r
                                              where r.payment_id = p.payment_id and r.source = 'SALES' and r.state <> 'FAILED'), 0), 0)
    from ops.checkout_payments p where p.payment_id = p_payment_id;
$$;

create function ops.commerce_reserved_units(p_business_id text)
returns numeric
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(sum(ops.checkout_payment_reserve(p.payment_id)), 0)
    from ops.checkout_payments p where p.business_id = p_business_id and p.release_state = 'HELD';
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
  v_fee_share numeric;
  v_net numeric;
  v_biz_ledger bigint;
  v_src_ledger bigint;
  v_bal ledger.balances;
  v_lines jsonb;
  v_journal bigint;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  select * into v_p from ops.checkout_payments p where p.payment_id = p_payment_id for update;
  if v_p.payment_id is null then return 'NOT_FOUND'; end if;
  if not ops.business_can(v_p.business_id, v_me, 'payments.refund') then return 'NOT_FOUND'; end if;
  if v_p.settles_at > now() then return 'PROCESSING'; end if;
  if p_amount <= 0 then return 'INVALID'; end if;
  select coalesce(sum(r.amount), 0) into v_refunded from ops.checkout_refunds r where r.payment_id = p_payment_id and r.state <> 'FAILED';
  if v_refunded + p_amount > v_p.amount then return 'TOO_MUCH'; end if;
  v_usdc := ceil((p_amount / v_p.amount) * v_p.usdc);
  if v_p.journal_id is null then
    insert into ops.checkout_refunds(refund_id, payment_id, amount, usdc, reason, created_by, completes_at, source, net_units, completed_at)
    values (p_refund_id, p_payment_id, p_amount, v_usdc, p_reason, v_me, now() + make_interval(secs => p_complete_seconds), 'NONE', 0,
            now() + make_interval(secs => p_complete_seconds));
    return 'OK';
  end if;
  if v_p.source_account_id is null then return 'METHOD_UNSUPPORTED'; end if;
  select * into v_src from identity.personal_accounts pa where pa.id = v_p.source_account_id;
  if v_src.id is null then return 'METHOD_UNSUPPORTED'; end if;
  v_fee_share := least(trunc((v_usdc * v_p.fee) / v_p.usdc), v_usdc);
  v_net := v_usdc - v_fee_share;

  if v_p.release_state = 'RELEASED' then
    insert into ops.checkout_refunds(refund_id, payment_id, amount, usdc, reason, created_by, completes_at, source, state, net_units, fee_returned)
    values (p_refund_id, p_payment_id, p_amount, v_usdc, p_reason, v_me, now(), 'TREASURY', 'PENDING', v_net, v_fee_share);
    return 'PENDING';
  end if;

  v_biz_ledger := ledger.ensure_account('REAL', 'WALLET', 'commerce:' || v_p.business_id, 'USDC');
  v_src_ledger := ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC');
  select * into v_bal from ledger.balances b where b.account_id = v_biz_ledger for update;
  if v_bal.posted - v_bal.held < v_net then return 'MERCHANT_BALANCE_LOW'; end if;
  v_lines := jsonb_build_array(jsonb_build_object('account_id', v_src_ledger, 'amount', v_usdc::text, 'currency', 'USDC'));
  if v_net > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_biz_ledger, 'amount', (-v_net)::text, 'currency', 'USDC'));
  end if;
  if v_fee_share > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'treasury:commerce_fees', 'USDC'),
                                                               'amount', (-v_fee_share)::text, 'currency', 'USDC'));
  end if;
  v_journal := ledger.post_journal_internal('REAL', 'checkout_refund:' || p_refund_id, 'CHECKOUT_REFUND', v_lines,
    jsonb_build_object('payment_id', p_payment_id, 'refund_id', p_refund_id, 'business_id', v_p.business_id, 'source', 'SALES', 'fee_returned', v_fee_share::text));
  insert into ops.checkout_refunds(refund_id, payment_id, amount, usdc, reason, created_by, completes_at, journal_id, source, state, net_units, fee_returned, completed_at)
  values (p_refund_id, p_payment_id, p_amount, v_usdc, p_reason, v_me, now(), v_journal, 'SALES', 'COMPLETED', v_net, v_fee_share, now());
  return 'OK';
end;
$$;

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
  if v_bal.posted - v_bal.held - ops.commerce_reserved_units(p_business_id) < p_units then return query select 'INSUFFICIENT_FUNDS'::text, null::text; return; end if;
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

create function bridge.release_due_commerce_proceeds(p_limit integer)
returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p ops.checkout_payments;
  v_units numeric;
  v_owner text;
  v_payout text;
  v_client text;
  v_prior ops.commerce_payouts;
  v_biz_ledger bigint;
  v_bal ledger.balances;
  v_journal bigint;
  v_done integer := 0;
begin
  for v_p in
    select * from ops.checkout_payments p
     where p.release_state = 'HELD' and p.release_at <= now()
     order by p.release_at, p.payment_id
     limit greatest(least(coalesce(p_limit, 20), 200), 1)
     for update skip locked
  loop
    perform pg_advisory_xact_lock(hashtextextended('commerce_payout:' || v_p.business_id, 0));
    v_units := ops.checkout_payment_reserve(v_p.payment_id);
    if v_units <= 0 then
      update ops.checkout_payments set release_state = 'NOTHING_TO_RELEASE', released_units = 0, released_at = now(), release_error = null
       where payment_id = v_p.payment_id;
      continue;
    end if;
    v_payout := substr(md5('commerce_release:' || v_p.payment_id), 1, 24);
    v_client := 'release_' || v_p.payment_id;
    select * into v_prior from ops.commerce_payouts x where x.business_id = v_p.business_id and x.client_id = v_client;
    if v_prior.payout_id is null then
      v_biz_ledger := ledger.ensure_account('REAL', 'WALLET', 'commerce:' || v_p.business_id, 'USDC');
      select * into v_bal from ledger.balances b where b.account_id = v_biz_ledger for update;
      if coalesce(v_bal.posted - v_bal.held, 0) < v_units then
        update ops.checkout_payments set release_error = 'sales_balance_low' where payment_id = v_p.payment_id;
        continue;
      end if;
      select b.owner_uid into v_owner from ops.businesses b where b.business_id = v_p.business_id;
      v_journal := ledger.post_journal_internal(
        'REAL',
        'commerce_payout:' || v_payout,
        'COMMERCE_PAYOUT',
        jsonb_build_array(
          jsonb_build_object('account_id', v_biz_ledger, 'amount', (-v_units)::text, 'currency', 'USDC'),
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'treasury_inbound:' || v_p.business_id, 'USDC'), 'amount', v_units::text, 'currency', 'USDC')
        ),
        jsonb_build_object('business_id', v_p.business_id, 'payout_id', v_payout, 'destination', 'BUSINESS_TREASURY', 'release_of', v_p.payment_id)
      );
      insert into ops.commerce_payouts(payout_id, business_id, client_id, units, state, debit_journal_id, created_by)
      values (v_payout, v_p.business_id, v_client, v_units, 'PENDING', v_journal, v_owner);
    else
      v_units := v_prior.units;
    end if;
    update ops.checkout_payments
       set release_state = 'RELEASED', released_units = v_units, release_payout_id = v_payout, released_at = now(), release_error = null
     where payment_id = v_p.payment_id;
    v_done := v_done + 1;
  end loop;
  return v_done;
end $$;

create function bridge.pending_treasury_refunds(p_limit integer)
returns table(refund_id text, business_id text, business_name text, net_units text, created_by text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.refund_id, p.business_id, b.name, r.net_units::text, r.created_by
    from ops.checkout_refunds r
    join ops.checkout_payments p on p.payment_id = r.payment_id
    join ops.businesses b on b.business_id = p.business_id
   where r.source = 'TREASURY' and r.state = 'PENDING'
   order by r.created_at
   limit greatest(least(coalesce(p_limit, 20), 200), 1);
$$;

create function bridge.complete_treasury_refund(p_refund_id text, p_transfer_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_r ops.checkout_refunds;
  v_p ops.checkout_payments;
  v_src identity.personal_accounts;
  v_sales bigint;
  v_funded bigint;
  v_sales_bal numeric;
  v_funded_bal numeric;
  v_from_sales numeric;
  v_from_funded numeric;
  v_lines jsonb;
  v_journal bigint;
begin
  if p_transfer_id is null then return 'INVALID'; end if;
  select * into v_r from ops.checkout_refunds r where r.refund_id = p_refund_id for update;
  if v_r.refund_id is null or v_r.source <> 'TREASURY' then return 'NOT_FOUND'; end if;
  if v_r.state = 'COMPLETED' then return case when v_r.treasury_transfer_id = p_transfer_id then 'OK' else 'CONFLICT' end; end if;
  if v_r.state <> 'PENDING' then return v_r.state; end if;
  select * into v_p from ops.checkout_payments p where p.payment_id = v_r.payment_id;
  select * into v_src from identity.personal_accounts pa where pa.id = v_p.source_account_id;
  if v_src.id is null then return 'METHOD_UNSUPPORTED'; end if;
  perform pg_advisory_xact_lock(hashtextextended('treasury_payout:' || v_p.business_id, 0));
  v_sales := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury:' || v_p.business_id, 'USDC');
  v_funded := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || v_p.business_id, 'USDC');
  select greatest(b.posted - b.held, 0) into v_sales_bal from ledger.balances b where b.account_id = v_sales for update;
  select greatest(b.posted - b.held, 0) into v_funded_bal from ledger.balances b where b.account_id = v_funded for update;
  v_sales_bal := coalesce(v_sales_bal, 0);
  v_funded_bal := coalesce(v_funded_bal, 0);
  if v_sales_bal + v_funded_bal < v_r.net_units then return 'INSUFFICIENT_BACKING'; end if;
  v_from_sales := least(v_sales_bal, v_r.net_units);
  v_from_funded := v_r.net_units - v_from_sales;
  v_lines := jsonb_build_array(jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC'), 'amount', v_r.usdc::text, 'currency', 'USDC'));
  if v_from_sales > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_sales, 'amount', (-v_from_sales)::text, 'currency', 'USDC'));
  end if;
  if v_from_funded > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_funded, 'amount', (-v_from_funded)::text, 'currency', 'USDC'));
  end if;
  if v_r.fee_returned > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'treasury:commerce_fees', 'USDC'),
                                                               'amount', (-v_r.fee_returned)::text, 'currency', 'USDC'));
  end if;
  v_journal := ledger.post_journal_internal('REAL', 'checkout_refund:' || p_refund_id, 'CHECKOUT_REFUND', v_lines,
    jsonb_build_object('payment_id', v_r.payment_id, 'refund_id', p_refund_id, 'business_id', v_p.business_id, 'source', 'TREASURY',
                       'treasury_transfer_id', p_transfer_id::text, 'fee_returned', v_r.fee_returned::text));
  update ops.checkout_refunds
     set state = 'COMPLETED', journal_id = v_journal, treasury_transfer_id = p_transfer_id, completed_at = now(), completes_at = now()
   where refund_id = p_refund_id;
  return 'OK';
end $$;

create function bridge.fail_treasury_refund(p_refund_id text, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_r ops.checkout_refunds;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then return 'INVALID'; end if;
  select * into v_r from ops.checkout_refunds r where r.refund_id = p_refund_id for update;
  if v_r.refund_id is null or v_r.source <> 'TREASURY' then return 'NOT_FOUND'; end if;
  if v_r.state = 'FAILED' then return 'OK'; end if;
  if v_r.state <> 'PENDING' then return v_r.state; end if;
  update ops.checkout_refunds set state = 'FAILED', failure = p_reason, completed_at = now() where refund_id = p_refund_id;
  return 'OK';
end $$;

drop function ops.commerce_balance(text);
create function ops.commerce_balance(p_business_id text)
returns table(available text, in_transit text, transferred text, payouts jsonb, held text, next_release_at timestamptz, released text, refunding text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if ops.current_uid() is null or not ops.business_can(p_business_id, ops.current_uid(), 'payments.view') then
    raise exception 'BUSINESS_FORBIDDEN';
  end if;
  return query
    select greatest(ops.commerce_ledger_units('commerce:' || p_business_id) - ops.commerce_reserved_units(p_business_id), 0)::text,
           ops.commerce_ledger_units('treasury_inbound:' || p_business_id)::text,
           ops.commerce_ledger_units('business_treasury:' || p_business_id)::text,
           coalesce((select jsonb_agg(jsonb_build_object('payoutId', x.payout_id, 'units', x.units::text, 'state', x.state, 'failure', x.failure,
                                                        'createdAt', x.created_at, 'completedAt', x.completed_at, 'automatic', x.client_id like 'release\_%') order by x.created_at desc)
                       from (select * from ops.commerce_payouts y where y.business_id = p_business_id order by y.created_at desc limit 20) x), '[]'::jsonb),
           ops.commerce_reserved_units(p_business_id)::text,
           (select min(p.release_at) from ops.checkout_payments p where p.business_id = p_business_id and p.release_state = 'HELD'),
           coalesce((select sum(p.released_units) from ops.checkout_payments p where p.business_id = p_business_id and p.release_state = 'RELEASED'), 0)::text,
           coalesce((select sum(r.net_units) from ops.checkout_refunds r join ops.checkout_payments p on p.payment_id = r.payment_id
                      where p.business_id = p_business_id and r.source = 'TREASURY' and r.state = 'PENDING'), 0)::text;
end $$;

create function ops.commerce_release_reconciliation()
returns table(business_id text, sales_balance text, reserved text, unreserved text, held_payments bigint, release_errors bigint,
              released text, payouts_pending text, treasury_refunds_pending text, treasury_refunds_failed bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select b.business_id,
         ops.commerce_ledger_units('commerce:' || b.business_id)::text,
         ops.commerce_reserved_units(b.business_id)::text,
         (ops.commerce_ledger_units('commerce:' || b.business_id) - ops.commerce_reserved_units(b.business_id))::text,
         (select count(*) from ops.checkout_payments p where p.business_id = b.business_id and p.release_state = 'HELD'),
         (select count(*) from ops.checkout_payments p where p.business_id = b.business_id and p.release_state = 'HELD' and p.release_error is not null),
         coalesce((select sum(p.released_units) from ops.checkout_payments p where p.business_id = b.business_id and p.release_state = 'RELEASED'), 0)::text,
         coalesce((select sum(x.units) from ops.commerce_payouts x where x.business_id = b.business_id and x.state = 'PENDING'), 0)::text,
         coalesce((select sum(r.net_units) from ops.checkout_refunds r join ops.checkout_payments p on p.payment_id = r.payment_id
                    where p.business_id = b.business_id and r.source = 'TREASURY' and r.state = 'PENDING'), 0)::text,
         (select count(*) from ops.checkout_refunds r join ops.checkout_payments p on p.payment_id = r.payment_id
           where p.business_id = b.business_id and r.source = 'TREASURY' and r.state = 'FAILED')
    from ops.businesses b
   where exists (select 1 from ops.checkout_payments p where p.business_id = b.business_id);
$$;

revoke all on function ops.checkout_payment_release_defaults(), ops.checkout_payment_reserve(text), ops.commerce_reserved_units(text), ops.commerce_balance(text),
  bridge.release_due_commerce_proceeds(integer), bridge.pending_treasury_refunds(integer), bridge.complete_treasury_refund(text, uuid),
  bridge.fail_treasury_refund(text, text), ops.commerce_release_reconciliation() from public;
grant execute on function ops.commerce_balance(text) to obiba_app;
grant execute on function bridge.release_due_commerce_proceeds(integer), bridge.pending_treasury_refunds(integer), bridge.complete_treasury_refund(text, uuid),
  bridge.fail_treasury_refund(text, text) to obiba_confidential_bridge;
grant execute on function ops.commerce_release_reconciliation() to obiba_ops;
