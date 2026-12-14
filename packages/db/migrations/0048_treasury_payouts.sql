create table ops.treasury_payouts (
  transfer_id uuid primary key,
  business_id text not null references ops.businesses(business_id),
  recipient_uid text not null references identity.users(uid),
  units numeric(39, 0) not null check (units > 0 and units <= 1000000000000000),
  credit_ref text not null check (length(credit_ref) between 2 and 200),
  journal_id bigint not null references ledger.journals(id),
  created_at timestamptz not null default now()
);
create index treasury_payouts_by_business on ops.treasury_payouts(business_id, created_at desc);
create index treasury_payouts_by_recipient on ops.treasury_payouts(recipient_uid, created_at desc);
alter table ops.treasury_payouts enable row level security;
create policy app_own on ops.treasury_payouts for select to obiba_app using (recipient_uid = ops.current_uid());
create policy ops_read on ops.treasury_payouts for select to obiba_ops using (true);
grant select on ops.treasury_payouts to obiba_app, obiba_ops;

create function bridge.treasury_payout(p_transfer_id uuid, p_business_id text, p_recipient_uid text, p_units numeric)
returns table(status text, credit_ref text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_biz ops.businesses;
  v_prior ops.treasury_payouts;
  v_funded bigint;
  v_sales bigint;
  v_funded_bal numeric;
  v_sales_bal numeric;
  v_from_funded numeric;
  v_from_sales numeric;
  v_ref text;
  v_wallet bigint;
  v_lines jsonb;
  v_journal bigint;
begin
  if p_transfer_id is null or p_units is null or p_units <= 0 or p_units <> trunc(p_units) or p_units > 1000000000000000 then
    return query select 'INVALID'::text, null::text; return;
  end if;
  select * into v_biz from ops.businesses b where b.business_id = p_business_id;
  if v_biz.business_id is null then
    return query select 'BUSINESS_NOT_FOUND'::text, null::text; return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('treasury_payout:' || p_business_id, 0));
  select * into v_prior from ops.treasury_payouts x where x.transfer_id = p_transfer_id;
  if v_prior.transfer_id is not null then
    return query select case when v_prior.business_id = p_business_id and v_prior.recipient_uid = p_recipient_uid and v_prior.units = p_units
                             then 'OK' else 'CONFLICT' end,
                        v_prior.credit_ref;
    return;
  end if;

  if p_recipient_uid is null or not exists (select 1 from identity.users u where u.uid = p_recipient_uid and u.status = 'active') then
    return query select 'RECIPIENT_UNAVAILABLE'::text, null::text; return;
  end if;

  v_funded := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || p_business_id, 'USDC');
  v_sales := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury:' || p_business_id, 'USDC');
  select b.posted - b.held into v_funded_bal from ledger.balances b where b.account_id = v_funded for update;
  select b.posted - b.held into v_sales_bal from ledger.balances b where b.account_id = v_sales for update;
  v_funded_bal := greatest(coalesce(v_funded_bal, 0), 0);
  v_sales_bal := greatest(coalesce(v_sales_bal, 0), 0);
  if v_funded_bal + v_sales_bal < p_units then
    return query select 'INSUFFICIENT_BACKING'::text, null::text; return;
  end if;
  v_from_funded := least(v_funded_bal, p_units);
  v_from_sales := p_units - v_from_funded;

  v_ref := ops.personal_public_credit_ref(p_recipient_uid);
  v_wallet := ledger.ensure_account('REAL', 'WALLET', v_ref, 'USDC');
  v_lines := jsonb_build_array(jsonb_build_object('account_id', v_wallet, 'amount', p_units::text, 'currency', 'USDC'));
  if v_from_funded > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_funded, 'amount', (-v_from_funded)::text, 'currency', 'USDC'));
  end if;
  if v_from_sales > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_sales, 'amount', (-v_from_sales)::text, 'currency', 'USDC'));
  end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'treasury_payout:' || p_transfer_id,
    'TREASURY_PAYOUT',
    v_lines,
    jsonb_build_object('business_id', p_business_id, 'transfer_id', p_transfer_id::text,
                       'counterparty_label', left(v_biz.name, 48) || ' Treasury', 'source', 'BUSINESS_TREASURY')
  );
  insert into ops.treasury_payouts(transfer_id, business_id, recipient_uid, units, credit_ref, journal_id)
  values (p_transfer_id, p_business_id, p_recipient_uid, p_units, v_ref, v_journal);
  return query select 'OK'::text, v_ref;
end $$;

revoke all on function bridge.treasury_payout(uuid, text, text, numeric) from public;
grant execute on function bridge.treasury_payout(uuid, text, text, numeric) to obiba_confidential_bridge;
