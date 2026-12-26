alter table starknet.accounts
  drop constraint accounts_account_class_check,
  add constraint accounts_account_class_check check (account_class in ('PERSONAL', 'BUSINESS', 'PAYROLL')),
  drop constraint starknet_account_isolation,
  add constraint starknet_account_isolation check (
    (account_class = 'PERSONAL' and business_id is null)
    or (account_class = 'BUSINESS' and business_id is not null)
    or (account_class = 'PAYROLL' and business_id is null and owner_uid = 'payroll:payer' and not can_receive and not passkey_enabled)),
  add constraint starknet_account_payroll_owner check ((owner_uid = 'payroll:payer') = (account_class = 'PAYROLL'));
create unique index starknet_accounts_payroll_uniq on starknet.accounts(asset_contract)
  where account_class = 'PAYROLL' and status <> 'ARCHIVED';

create table ops.private_payout_policy (
  id integer primary key check (id = 1),
  enabled boolean not null default false,
  lot_units numeric(39, 0) not null check (lot_units > 0),
  max_units numeric(39, 0) not null check (max_units > 0),
  expiry_seconds integer not null default 86400 check (expiry_seconds between 600 and 604800),
  status_max_age_seconds integer not null default 300 check (status_max_age_seconds between 30 and 3600)
);
insert into ops.private_payout_policy(id, enabled, lot_units, max_units) values (1, false, 100000000, 20000000000);

create table starknet.payroll_payer_status (
  id integer primary key check (id = 1),
  account_id uuid not null references starknet.accounts(id),
  public_units numeric(39, 0) not null check (public_units >= 0),
  short_units numeric(39, 0) not null default 0 check (short_units >= 0),
  checked_at timestamptz not null default now()
);

create table starknet.payroll_refills (
  id uuid primary key default gen_random_uuid(),
  units numeric(39, 0) not null check (units > 0),
  origin text not null check (origin in ('FUNDER', 'FOUND')),
  state text not null default 'QUEUED' check (state in ('QUEUED', 'SENDING', 'SENT', 'DONE', 'REVIEW', 'FAILED')),
  tx_hash text check (tx_hash is null or tx_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  failure text check (failure is null or failure ~ '^[a-z_]{2,48}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (origin = 'FUNDER' or state = 'DONE'),
  check (state <> 'SENT' or tx_hash is not null)
);

create table starknet.payroll_payments (
  attempt_id uuid primary key default gen_random_uuid(),
  payout_id uuid not null references ops.payroll_payouts(payout_id),
  created_at timestamptz not null default now()
);
create index payroll_payments_by_payout on starknet.payroll_payments(payout_id, created_at desc);

alter table ops.private_payout_policy enable row level security;
alter table starknet.payroll_payer_status enable row level security;
alter table starknet.payroll_refills enable row level security;
alter table starknet.payroll_payments enable row level security;
create policy ops_read on ops.private_payout_policy for select to obiba_ops using (true);
create policy ops_read on starknet.payroll_payer_status for select to obiba_ops using (true);
create policy ops_read on starknet.payroll_refills for select to obiba_ops using (true);
create policy ops_read on starknet.payroll_payments for select to obiba_ops using (true);
grant select on ops.private_payout_policy, starknet.payroll_payer_status, starknet.payroll_refills, starknet.payroll_payments to obiba_ops;

alter table ops.withdrawal_consolidations
  add column payroll_payout_id uuid unique references ops.payroll_payouts(payout_id) deferrable initially deferred,
  add column refill_id uuid unique references starknet.payroll_refills(id),
  drop constraint withdrawal_consolidations_owner,
  add constraint withdrawal_consolidations_owner check (num_nonnulls(order_id, withdrawal_id, payroll_payout_id, refill_id) = 1),
  drop constraint withdrawal_consolidations_fee,
  add constraint withdrawal_consolidations_fee check (fee_units = 0 or withdrawal_id is not null or payroll_payout_id is not null);

create function starknet.payroll_recipient(p_uid text)
returns table(account_id uuid, account_address text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.id, a.smart_account_address
    from identity.users u join starknet.accounts a on a.owner_uid = u.uid
   where u.uid = p_uid and u.status = 'active' and a.account_class = 'PERSONAL' and a.business_id is null
     and a.status = 'ACTIVE' and a.gateway_admitted and a.passkey_enabled and a.can_receive and not a.frozen
   limit 1;
$$;

create function starknet.guard_payroll_operation()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not exists (select 1 from starknet.accounts a where a.id = new.account_id and a.account_class = 'PAYROLL') then return new; end if;
  if new.direction = 'SHIELD' then return new; end if;
  perform 1 from ops.payroll_payouts p join starknet.payroll_payments x on x.payout_id = p.payout_id where x.attempt_id = new.request_key for share of p;
  if new.direction <> 'TRANSFER' or not exists (
    select 1
      from starknet.payroll_payments x
      join ops.payroll_payouts p on p.payout_id = x.payout_id
      join starknet.accounts r on r.id = new.recipient_id
     where x.attempt_id = new.request_key and p.status = 'SHIELDING' and p.rail = 'CONFIDENTIAL' and p.provider_id = 'starknet-strk20'
       and p.units = new.amount_units and r.owner_uid = p.recipient_uid and r.account_class = 'PERSONAL'
       and x.attempt_id = (select y.attempt_id from starknet.payroll_payments y where y.payout_id = p.payout_id order by y.created_at desc, y.attempt_id limit 1)) then
    raise exception 'payroll_operation_unbound' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger guard_payroll_operation before insert on starknet.strk20_operations
  for each row execute function starknet.guard_payroll_operation();

create or replace function ops.starknet_withdrawal_room()
returns table(enabled boolean, min_units text, max_units text, daily_left text, liquidity_left text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_pol ops.starknet_withdrawal_policy;
  v_fund ops.starknet_funder_status;
  v_day numeric;
  v_open numeric;
  v_waiting numeric;
  v_reserved numeric;
  v_coming numeric;
  v_leaving numeric;
  v_refills numeric;
  v_liquid numeric;
begin
  select * into v_pol from ops.starknet_withdrawal_policy where id = 1;
  select * into v_fund from ops.starknet_funder_status where id = 1;
  select coalesce(sum(w.amount), 0) into v_day
    from ops.personal_withdrawals w
   where w.route in ('starknet_direct', 'starknet_forward') and w.state <> 'FAILED' and w.created_at > now() - interval '24 hours';
  select coalesce(sum(w.amount), 0) into v_open
    from ops.personal_withdrawals w
   where w.route in ('starknet_direct', 'starknet_forward') and w.state in ('QUEUED', 'SIGNED', 'SUBMITTED', 'REVIEW');
  select coalesce(sum(o.amount), 0), coalesce(sum(case when c.step = 'MINT' and c.pending is not null then o.amount else o.amount - c.units end), 0)
    into v_waiting, v_reserved
    from ops.withdrawal_consolidations c join ops.withdrawal_orders o on o.order_id = c.order_id
   where c.state in ('MOVING', 'REVIEW');
  select coalesce(sum(c.units), 0) into v_coming
    from ops.withdrawal_consolidations c
   where (c.withdrawal_id is not null or c.refill_id is not null) and c.destination_network like 'starknet%' and c.state in ('MOVING', 'REVIEW')
     and not (c.step = 'MINT' and c.pending is not null);
  select coalesce(sum(c.units + c.fee_units), 0) into v_leaving
    from ops.withdrawal_consolidations c
   where c.source_network like 'starknet%' and c.state in ('MOVING', 'REVIEW') and not c.evidence ? 'burnTx';
  select coalesce(sum(r.units) filter (where r.state in ('QUEUED', 'SENDING', 'SENT', 'REVIEW')), 0),
         v_day + coalesce(sum(r.units) filter (where r.state <> 'FAILED' and r.origin = 'FUNDER' and r.created_at > now() - interval '24 hours'), 0)
    into v_refills, v_day from starknet.payroll_refills r;
  v_liquid := case
    when v_fund.id is null or v_fund.checked_at < now() - make_interval(secs => v_pol.status_max_age_seconds) then 0
    else greatest(v_fund.usdc_units - v_pol.funder_reserve_units - v_open - v_reserved + v_coming - v_leaving - v_refills, 0)
  end;
  return query select coalesce(v_pol.enabled, false), v_pol.min_units::text, v_pol.max_units::text,
                      greatest(v_pol.daily_units - v_day - v_waiting, 0)::text, v_liquid::text;
end $$;

create or replace function ops.stellar_withdrawal_room(p_route text DEFAULT 'direct'::text)
 RETURNS TABLE(enabled boolean, min_units text, max_units text, daily_left text, liquidity_left text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
as $$
declare
  v_pol ops.stellar_withdrawal_policy;
  v_fund ops.stellar_funder_status;
  v_day numeric;
  v_open numeric;
  v_leaving numeric;
  v_coming numeric;
  v_private numeric;
  v_liquid numeric;
begin
  select * into v_pol from ops.stellar_withdrawal_policy where id = 1;
  select * into v_fund from ops.stellar_funder_status where id = 1;
  select coalesce(sum(w.amount), 0) into v_day from ops.personal_withdrawals w where w.state <> 'FAILED' and w.created_at > now() - interval '24 hours';
  select coalesce(sum(w.amount), 0) into v_open from ops.personal_withdrawals w
   where w.route = coalesce(p_route, 'direct') and not w.delivered_by_move and w.state in ('QUEUED', 'SIGNED', 'SUBMITTED', 'REVIEW');
  select coalesce(sum(c.units), 0) into v_leaving from ops.withdrawal_consolidations c
   where c.source_network like 'stellar%' and c.state in ('MOVING', 'REVIEW') and not (c.evidence ? 'swapTx' or c.evidence ? 'burnTx');
  select coalesce(sum(c.units), 0) into v_coming
    from ops.withdrawal_consolidations c left join ops.personal_withdrawals w on w.withdrawal_id = c.withdrawal_id
   where c.destination_network like 'stellar%' and not coalesce(w.delivered_by_move, false) and c.state in ('MOVING', 'REVIEW')
     and not (c.step = 'MINT' and c.pending is not null);
  select coalesce(sum(p.units), 0) into v_private from ops.payroll_payouts p
   where p.rail = 'CONFIDENTIAL' and p.status in ('PENDING', 'SHIELDING') and p.provider_id is distinct from 'starknet-strk20';
  v_liquid := case when v_fund.id is null or v_fund.checked_at < now() - make_interval(secs => v_pol.status_max_age_seconds) then 0
                   when coalesce(p_route, 'direct') = 'intents' then greatest(v_fund.route_usdc_units - v_pol.funder_reserve_units - v_open - v_leaving, 0)
                   else greatest(v_fund.usdc_units - v_pol.funder_reserve_units - v_open - v_leaving - v_private + v_coming, 0) end;
  return query select coalesce(v_pol.enabled, false), v_pol.min_units::text, v_pol.max_units::text,
                      greatest(v_pol.daily_units - v_day, 0)::text, v_liquid::text;
end $$;

create function ops.private_payout_room()
returns table(enabled boolean, lot_units numeric, max_units numeric, room_units numeric)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.enabled and s.id is not null and s.short_units = 0 and s.checked_at > now() - make_interval(secs => p.status_max_age_seconds),
         p.lot_units, p.max_units,
         coalesce((select sum(r.units) from starknet.payroll_refills r where r.state <> 'FAILED'), 0)
         - coalesce((select sum(x.units) from ops.payroll_payouts x
                      where x.provider_id = 'starknet-strk20' and x.rail = 'CONFIDENTIAL' and x.status in ('PENDING', 'SHIELDING', 'COMPLETED')), 0)
    from ops.private_payout_policy p left join starknet.payroll_payer_status s on s.id = 1
   where p.id = 1;
$$;

create function ops.plan_private_float(p_units numeric)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_room record;
  v_network text;
  v_need numeric;
  v_move numeric;
  v_refill uuid;
begin
  select * into v_room from ops.private_payout_room();
  if not coalesce(v_room.enabled, false) or p_units < 0 or p_units > v_room.max_units then return false; end if;
  if v_room.room_units >= p_units then return true; end if;
  v_need := ceil((p_units - v_room.room_units) / v_room.lot_units) * v_room.lot_units;
  select f.network into v_network from ops.starknet_funder_status f where f.id = 1;
  v_move := ops.payout_move_units(v_need, v_network);
  if v_move is null then return false; end if;
  insert into starknet.payroll_refills(units, origin) values (v_need, 'FUNDER') returning id into v_refill;
  if v_move > 0 then
    insert into ops.withdrawal_consolidations(refill_id, units, source_network, destination_network)
    select v_refill, v_move, r.source_network, r.destination_network from ops.consolidation_room() r;
  end if;
  return true;
end $$;

create function ops.private_payout_ready(p_units numeric)
returns boolean
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_room record;
  v_network text;
begin
  select * into v_room from ops.private_payout_room();
  if not coalesce(v_room.enabled, false) or p_units > v_room.max_units then return false; end if;
  if v_room.room_units >= p_units then return true; end if;
  select f.network into v_network from ops.starknet_funder_status f where f.id = 1;
  return ops.payout_move_units(ceil((p_units - v_room.room_units) / v_room.lot_units) * v_room.lot_units, v_network) is not null;
end $$;

drop function bridge.open_payroll_payout(uuid, text, uuid, uuid, text, text, numeric, text, text, numeric);
create or replace function bridge.open_payroll_payout(
  p_payout_id uuid,
  p_business_id text,
  p_run_id uuid,
  p_employee_id uuid,
  p_recipient_uid text,
  p_rail text,
  p_units numeric,
  p_destination text,
  p_network text,
  p_max_fee_units numeric default 0,
  p_provider_id text default null
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_biz ops.businesses;
  v_prior ops.payroll_payouts;
  v_funded bigint;
  v_sales bigint;
  v_funded_bal numeric;
  v_sales_bal numeric;
  v_from_funded numeric;
  v_from_sales numeric;
  v_target bigint;
  v_lines jsonb;
  v_journal bigint;
  v_room record;
  v_status text;
  v_withdrawal uuid;
  v_move numeric := 0;
  v_return record;
  v_back numeric := 0;
  v_delivered boolean := false;
  v_forward numeric;
  v_exec_route text := null;
  v_fee_buf numeric := greatest(coalesce(p_max_fee_units, 0), 0);
  v_total_reserve numeric;
  v_dest text := p_destination;
  v_private_move numeric := 0;
begin
  if p_network in ('starknet-sepolia', 'starknet') and v_dest is not null then
    v_dest := lower(v_dest);
  end if;
  if p_payout_id is null or p_run_id is null or p_employee_id is null or p_units is null or p_units <= 0 or p_units <> trunc(p_units) or p_units > 1000000000000000
     or v_fee_buf <> trunc(v_fee_buf) or v_fee_buf > p_units
     or p_rail is null or p_rail not in ('CONFIDENTIAL', 'PUBLIC_ACCOUNT', 'EXTERNAL_WALLET')
     or (p_provider_id is not null and (p_rail <> 'CONFIDENTIAL' or p_provider_id not in ('stellar-confidential', 'starknet-strk20')))
     or (p_rail = 'EXTERNAL_WALLET') <> (p_recipient_uid is null)
     or (p_rail = 'EXTERNAL_WALLET' and (v_dest is null or p_network is null or not ops.is_valid_payout_network(p_network) or not ops.is_valid_payout_destination(p_network, v_dest)))
     or (p_rail <> 'EXTERNAL_WALLET' and (v_dest is not null or p_network is not null)) then
    return 'INVALID';
  end if;
  select * into v_biz from ops.businesses b where b.business_id = p_business_id;
  if v_biz.business_id is null then return 'BUSINESS_NOT_FOUND'; end if;

  if p_rail = 'EXTERNAL_WALLET' then
    v_exec_route := case
      when p_network in ('stellar-testnet', 'stellar-mainnet') then 'direct'
      when p_network in ('starknet-sepolia', 'starknet') then 'starknet_direct'
      else 'intents'
    end;
    if v_exec_route <> 'intents' then
      v_fee_buf := 0;
    end if;
  else
    v_fee_buf := 0;
  end if;
  v_total_reserve := p_units + v_fee_buf;

  perform pg_advisory_xact_lock(hashtextextended('treasury_payout:' || p_business_id, 0));
  select * into v_prior from ops.payroll_payouts x where x.payout_id = p_payout_id;
  if v_prior.payout_id is not null then
    if v_prior.business_id = p_business_id and v_prior.run_id = p_run_id and v_prior.employee_id = p_employee_id and v_prior.rail = p_rail
       and v_prior.units = p_units and v_prior.recipient_uid is not distinct from p_recipient_uid and v_prior.destination is not distinct from v_dest
       and v_prior.network is not distinct from p_network and (p_provider_id is null or v_prior.provider_id is not distinct from p_provider_id) then
      if p_rail = 'CONFIDENTIAL' and p_recipient_uid is not null and p_provider_id is distinct from 'starknet-strk20' then
        perform bridge.ensure_confidential_personal_account(p_recipient_uid);
      end if;
      return 'OK';
    end if;
    return 'CONFLICT';
  end if;
  if exists (select 1 from ops.payroll_payouts x where x.run_id = p_run_id and x.employee_id = p_employee_id) then return 'CONFLICT'; end if;

  if p_recipient_uid is not null and not exists (select 1 from identity.users u where u.uid = p_recipient_uid and u.status = 'active') then
    return 'RECIPIENT_UNAVAILABLE';
  end if;

  if p_rail = 'CONFIDENTIAL' then
    perform pg_advisory_xact_lock(hashtextextended('starknet_withdrawals', 0));
    perform pg_advisory_xact_lock(hashtextextended('stellar_withdrawals', 0));
    if p_provider_id = 'starknet-strk20' then
      if not exists (select 1 from starknet.payroll_recipient(p_recipient_uid)) then return 'RECIPIENT_UNAVAILABLE'; end if;
      if not ops.plan_private_float(p_units) then return 'RAIL_BUSY'; end if;
    elsif coalesce(p_max_fee_units, 0) > 0 then
      select r.units, r.fee_units, r.whole_amount into v_return
        from ops.return_move_room() m cross join lateral ops.payout_return_move(p_units, m.destination_network) r;
      if v_return.units > 0 and not v_return.whole_amount and v_return.fee_units <= p_max_fee_units then
        v_private_move := v_return.units;
        v_fee_buf := v_return.fee_units;
        v_total_reserve := p_units + v_fee_buf;
      end if;
    end if;
  end if;

  if p_rail = 'EXTERNAL_WALLET' then
    perform pg_advisory_xact_lock(hashtextextended('starknet_withdrawals', 0));
    perform pg_advisory_xact_lock(hashtextextended('stellar_withdrawals', 0));
    if v_exec_route = 'starknet_direct' then
      v_move := ops.payout_move_units(v_total_reserve, p_network);
      if v_move is null then return 'RAIL_BUSY'; end if;
    elsif v_exec_route = 'direct' then
      select * into v_return from ops.payout_return_move(p_units, p_network);
      if v_return.units is null then return 'RAIL_BUSY'; end if;
      if v_return.fee_units > coalesce(p_max_fee_units, 0) then return 'RAIL_BUSY'; end if;
      v_back := v_return.units;
      v_fee_buf := v_return.fee_units;
      v_delivered := v_return.whole_amount;
      v_total_reserve := p_units + v_fee_buf;
    else
      select * into v_room from ops.stellar_withdrawal_room(v_exec_route);
      if not v_room.enabled or v_total_reserve > v_room.daily_left::numeric or v_total_reserve > v_room.liquidity_left::numeric then
        v_forward := ops.payout_forward_fee(p_units, p_network);
        if v_forward is null or v_forward > coalesce(p_max_fee_units, 0) then return 'RAIL_BUSY'; end if;
        v_exec_route := 'starknet_forward';
        v_fee_buf := v_forward;
        v_total_reserve := p_units + v_fee_buf;
      end if;
    end if;
  end if;

  v_funded := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || p_business_id, 'USDC');
  v_sales := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury:' || p_business_id, 'USDC');
  select b.posted - b.held into v_funded_bal from ledger.balances b where b.account_id = v_funded for update;
  select b.posted - b.held into v_sales_bal from ledger.balances b where b.account_id = v_sales for update;
  v_funded_bal := greatest(coalesce(v_funded_bal, 0), 0);
  v_sales_bal := greatest(coalesce(v_sales_bal, 0), 0);
  if v_funded_bal + v_sales_bal < v_total_reserve then return 'INSUFFICIENT_BACKING'; end if;
  v_from_funded := least(v_funded_bal, v_total_reserve);
  v_from_sales := v_total_reserve - v_from_funded;

  if p_rail = 'CONFIDENTIAL' and p_recipient_uid is not null and p_provider_id is distinct from 'starknet-strk20' then
    perform bridge.ensure_confidential_personal_account(p_recipient_uid);
  end if;

  v_target := case when p_rail = 'PUBLIC_ACCOUNT'
                   then ledger.ensure_account('REAL', 'WALLET', ops.personal_public_credit_ref(p_recipient_uid), 'USDC')
                   else ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC') end;
  v_lines := jsonb_build_array(jsonb_build_object('account_id', v_target, 'amount', v_total_reserve::text, 'currency', 'USDC'));
  if v_from_funded > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_funded, 'amount', (-v_from_funded)::text, 'currency', 'USDC'));
  end if;
  if v_from_sales > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_sales, 'amount', (-v_from_sales)::text, 'currency', 'USDC'));
  end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'payroll_payout:' || p_payout_id,
    case when p_rail = 'PUBLIC_ACCOUNT' then 'TREASURY_PAYOUT' else 'PAYROLL_ESCROW' end,
    v_lines,
    jsonb_build_object('business_id', p_business_id, 'payout_id', p_payout_id::text, 'run_id', p_run_id::text,
                       'counterparty_label', left(v_biz.name, 48) || ' Payroll', 'source', 'BUSINESS_PAYROLL',
                       'network', p_network, 'max_fee_units', v_fee_buf::text)
  );

  v_status := case p_rail when 'PUBLIC_ACCOUNT' then 'COMPLETED' when 'EXTERNAL_WALLET' then 'SENDING' else 'PENDING' end;
  v_withdrawal := case when p_rail = 'EXTERNAL_WALLET' then p_payout_id end;
  insert into ops.payroll_payouts(payout_id, business_id, run_id, employee_id, recipient_uid, rail, units, max_fee_units, execution_route, destination, network, status,
                                  escrow_journal_id, settle_journal_id, withdrawal_id, completed_at, provider_id)
  values (p_payout_id, p_business_id, p_run_id, p_employee_id, p_recipient_uid, p_rail, p_units, v_fee_buf, v_exec_route, v_dest, p_network, v_status,
          v_journal, case when p_rail = 'PUBLIC_ACCOUNT' then v_journal end, v_withdrawal, case when p_rail = 'PUBLIC_ACCOUNT' then now() end, p_provider_id);
  if v_private_move > 0 then
    insert into ops.withdrawal_consolidations(payroll_payout_id, units, fee_units, source_network, destination_network)
    select p_payout_id, v_private_move, v_fee_buf, r.source_network, r.destination_network from ops.return_move_room() r;
  end if;
  if p_rail = 'EXTERNAL_WALLET' then
    if v_exec_route = 'intents' then
      insert into ops.personal_withdrawals(withdrawal_id, client_ref, uid, source_account_id, destination, route, amount, max_fee_units, network, state, hold_ref, payroll_payout_id, quote_pending, target)
      values (v_withdrawal, 'payroll-' || replace(p_payout_id::text, '-', ''), null, null, v_dest, 'intents', p_units, v_fee_buf, p_network, 'QUEUED',
              'payroll_payout:' || p_payout_id, p_payout_id, true,
              jsonb_build_object('network', p_network, 'recipient', v_dest, 'exactSalaryUnits', p_units::text, 'maxFeeUnits', v_fee_buf::text, 'symbol', 'USDC', 'decimals', 6));
    elsif v_exec_route = 'starknet_forward' then
      insert into ops.personal_withdrawals(withdrawal_id, client_ref, uid, source_account_id, destination, route, amount, max_fee_units, network, state, hold_ref, payroll_payout_id, quote_pending, target)
      values (v_withdrawal, 'payroll-' || replace(p_payout_id::text, '-', ''), null, null, v_dest, 'starknet_forward', v_total_reserve, v_fee_buf, p_network, 'QUEUED', 'payroll_payout:' || p_payout_id, p_payout_id, false,
              jsonb_build_object('network', p_network, 'recipient', v_dest, 'exactSalaryUnits', p_units::text, 'maxFeeUnits', v_fee_buf::text, 'symbol', 'USDC', 'decimals', 6));
    else
      insert into ops.personal_withdrawals(withdrawal_id, client_ref, uid, source_account_id, destination, route, amount, max_fee_units, network, state, hold_ref, payroll_payout_id, quote_pending, delivered_by_move)
      values (v_withdrawal, 'payroll-' || replace(p_payout_id::text, '-', ''), null, null, v_dest, v_exec_route, p_units, 0, p_network, 'QUEUED',
              'payroll_payout:' || p_payout_id, p_payout_id, false, v_delivered);
    end if;
    if v_move > 0 then
      insert into ops.withdrawal_consolidations(withdrawal_id, units, source_network, destination_network)
      select v_withdrawal, v_move, r.source_network, r.destination_network from ops.consolidation_room() r;
    end if;
    if v_back > 0 then
      insert into ops.withdrawal_consolidations(withdrawal_id, units, fee_units, source_network, destination_network)
      select v_withdrawal, v_back, v_fee_buf, r.source_network, r.destination_network from ops.return_move_room() r;
    end if;
  end if;
  return 'OK';
end $$;

create or replace function ops.return_moves_due(p_limit integer)
returns table(id uuid, withdrawal_id uuid, units text, fee_units text, step text, pending jsonb, evidence jsonb, stepped_at timestamptz,
  destination text, delivered_by_move boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.id, c.withdrawal_id, c.units::text, c.fee_units::text, c.step, c.pending, c.evidence, c.stepped_at, w.destination, coalesce(w.delivered_by_move, false)
    from ops.withdrawal_consolidations c left join ops.personal_withdrawals w on w.withdrawal_id = c.withdrawal_id
   where c.state = 'MOVING' and c.source_network like 'starknet%'
   order by c.created_at, c.id limit least(greatest(p_limit, 1), 50);
$$;

create or replace function ops.settle_consolidation(p_id uuid, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.withdrawal_consolidations;
  v_order ops.withdrawal_orders;
  v_w ops.personal_withdrawals;
  v_fee numeric;
  v_rest numeric;
  v_business text;
  v_payout uuid;
  v_refund bigint;
  v_journal bigint;
begin
  if p_tx_hash is not null and p_tx_hash !~ '^(0x[0-9a-f]{1,64}|[0-9a-f]{64})$' then return 'INVALID'; end if;
  perform 1 from ops.withdrawal_orders o join ops.withdrawal_consolidations c on c.order_id = o.order_id where c.id = p_id for update of o;
  perform 1 from ops.personal_withdrawals w join ops.withdrawal_consolidations c on c.withdrawal_id = w.withdrawal_id where c.id = p_id for update of w;
  select * into v_row from ops.withdrawal_consolidations where id = p_id for update;
  if v_row.id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'SETTLED' then return 'OK'; end if;
  if v_row.state <> 'MOVING' or v_row.step <> 'MINT' or not v_row.evidence ? 'burnTx' then return 'CONFLICT'; end if;
  if v_row.payroll_payout_id is not null then
    if not exists (select 1 from ops.payroll_payouts p where p.payout_id = v_row.payroll_payout_id and p.status = 'PENDING') then return 'CONFLICT'; end if;
  elsif v_row.refill_id is not null then
    if not exists (select 1 from starknet.payroll_refills r where r.id = v_row.refill_id and r.state = 'QUEUED') then return 'CONFLICT'; end if;
  elsif v_row.withdrawal_id is not null then
    if not exists (select 1 from ops.personal_withdrawals w where w.withdrawal_id = v_row.withdrawal_id and w.state = 'QUEUED') then return 'CONFLICT'; end if;
  else
    select * into v_order from ops.withdrawal_orders where order_id = v_row.order_id;
    if v_order.state <> 'PAYING_OUT' or v_order.withdrawal_id is not null then return 'CONFLICT'; end if;
  end if;
  if v_row.source_network like 'starknet%' then
    if coalesce(v_row.evidence->>'fee', '') !~ '^[0-9]{1,20}$' then return 'CONFLICT'; end if;
    v_fee := (v_row.evidence->>'fee')::numeric;
    v_rest := v_row.fee_units - v_fee;
    if v_rest < 0 then return 'CONFLICT'; end if;
    select * into v_w from ops.personal_withdrawals where withdrawal_id = v_row.withdrawal_id;
    v_journal := ledger.post_journal_internal('REAL', 'withdrawal_consolidation:' || p_id, 'NETWORK_CONSOLIDATION',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_settlement', 'USDC'), 'amount', (v_row.units + v_row.fee_units)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', (-(v_row.units + v_rest))::text, 'currency', 'USDC'))
      || case when v_fee > 0 then jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_fee)::text, 'currency', 'USDC')) else '[]'::jsonb end,
      jsonb_build_object('transfer_id', p_id::text, 'burn_tx', v_row.evidence->>'burnTx', 'tx_hash', p_tx_hash, 'network', v_row.destination_network, 'fee_units', v_fee::text));
    v_payout := coalesce(v_row.payroll_payout_id, v_w.payroll_payout_id);
    if v_payout is not null then
      select p.business_id into v_business from ops.payroll_payouts p where p.payout_id = v_payout for update;
    else
      select t.business_id into v_business from ops.treasury_external_payouts t where t.transfer_id = v_w.treasury_transfer_id for update;
    end if;
    if v_rest > 0 then
      v_refund := ledger.post_journal_internal('REAL', 'move_fee_refund:' || p_id,
        case when v_payout is not null then 'PAYROLL_FEE_REFUND' else 'TREASURY_EXTERNAL_FEE_REFUND' end,
        jsonb_build_array(
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_rest)::text, 'currency', 'USDC'),
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || v_business, 'USDC'), 'amount', v_rest::text, 'currency', 'USDC')),
        jsonb_build_object('business_id', v_business, 'transfer_id', coalesce(v_row.withdrawal_id, v_payout)::text, 'unused_fee_units', v_rest::text));
    end if;
    update ops.payroll_payouts set max_fee_units = 0, actual_fee_units = v_fee, fee_refund_journal_id = v_refund, updated_at = now() where payout_id = v_payout;
    update ops.treasury_external_payouts set max_fee_units = 0, actual_fee_units = v_fee, fee_refund_journal_id = v_refund, updated_at = now() where transfer_id = v_w.treasury_transfer_id;
  else
    v_journal := ledger.post_journal_internal('REAL', 'withdrawal_consolidation:' || p_id, 'NETWORK_CONSOLIDATION',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', v_row.units::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_settlement', 'USDC'), 'amount', (-v_row.units)::text, 'currency', 'USDC')),
      jsonb_build_object('transfer_id', p_id::text, 'burn_tx', v_row.evidence->>'burnTx', 'tx_hash', p_tx_hash, 'network', v_row.destination_network));
  end if;
  update ops.withdrawal_consolidations set state = 'SETTLED', step = 'DONE', pending = null, journal_id = v_journal, settled_at = now(), stepped_at = now(),
         evidence = evidence || jsonb_strip_nulls(jsonb_build_object('mintTx', p_tx_hash))
   where id = p_id;
  if v_row.order_id is not null then perform ops.queue_order_payout(v_order); end if;
  return 'OK';
end $$;

create or replace function ops.stop_consolidation(p_id uuid, p_reason text, p_review boolean)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.withdrawal_consolidations;
  v_order ops.withdrawal_orders;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then raise exception 'invalid reason' using errcode = 'check_violation'; end if;
  perform 1 from ops.withdrawal_orders o join ops.withdrawal_consolidations c on c.order_id = o.order_id where c.id = p_id for update of o;
  perform 1 from ops.personal_withdrawals w join ops.withdrawal_consolidations c on c.withdrawal_id = w.withdrawal_id where c.id = p_id for update of w;
  select * into v_row from ops.withdrawal_consolidations where id = p_id for update;
  if v_row.id is null then return 'NOT_FOUND'; end if;
  if v_row.state <> 'MOVING' then return v_row.state; end if;
  if not p_review and (v_row.evidence ? 'burnTx' or v_row.pending is not null) then return 'CONFLICT'; end if;
  if v_row.payroll_payout_id is not null or v_row.refill_id is not null then
    update ops.withdrawal_consolidations set state = case when p_review then 'REVIEW' else 'FAILED' end, failure = p_reason, stepped_at = now() where id = p_id;
    update starknet.payroll_refills set state = case when p_review then 'REVIEW' else 'FAILED' end, failure = p_reason, updated_at = now()
     where id = v_row.refill_id and state = 'QUEUED';
    if v_row.payroll_payout_id is not null and not p_review then perform bridge.fail_payroll_shield(v_row.payroll_payout_id, p_reason); end if;
    return 'OK';
  end if;
  if v_row.withdrawal_id is not null then
    if not exists (select 1 from ops.personal_withdrawals w where w.withdrawal_id = v_row.withdrawal_id and w.state = 'QUEUED') then return 'CONFLICT'; end if;
    update ops.withdrawal_consolidations set state = case when p_review then 'REVIEW' else 'FAILED' end, failure = p_reason, stepped_at = now() where id = p_id;
    if p_review then
      update ops.personal_withdrawals set state = 'REVIEW', failure = p_reason, updated_at = now() where withdrawal_id = v_row.withdrawal_id;
    else
      perform ops.fail_stellar_withdrawal(v_row.withdrawal_id, p_reason);
    end if;
    return 'OK';
  end if;
  select * into v_order from ops.withdrawal_orders where order_id = v_row.order_id;
  if v_order.state <> 'PAYING_OUT' or v_order.withdrawal_id is not null then return 'CONFLICT'; end if;
  update ops.withdrawal_consolidations set state = case when p_review then 'REVIEW' else 'FAILED' end, failure = p_reason, stepped_at = now() where id = p_id;
  if not p_review then perform ledger.close_hold('withdrawal_order:' || v_order.order_id, 'RELEASED'); end if;
  update ops.withdrawal_orders set updated_at = now(), failure = p_reason,
         state = case when p_review then 'REVIEW' when source_kind = 'SAVINGS' then 'RETURNED' else 'FAILED' end
   where order_id = v_order.order_id returning * into v_order;
  if not p_review then perform ops.withdrawal_order_email(v_order, 'WITHDRAWAL_FAILED'); end if;
  return 'OK';
end $$;

create or replace function bridge.due_payroll_shields(p_limit integer)
returns table(payout_id uuid, uid text, units text, created bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.payout_id, p.recipient_uid, (p.units * 10)::numeric(39, 0)::text, extract(epoch from p.created_at)::bigint
    from ops.payroll_payouts p
   where p.rail = 'CONFIDENTIAL' and p.status = 'PENDING' and p.shield_claimed_at is null
     and (p.provider_id is null or p.provider_id = 'stellar-confidential')
     and not exists (select 1 from ops.withdrawal_consolidations c where c.payroll_payout_id = p.payout_id and c.state <> 'SETTLED')
     and coalesce(p.shield_next_at, '-infinity'::timestamptz) <= now()
   order by p.shield_next_at nulls first, p.created_at
   limit greatest(least(coalesce(p_limit, 20), 100), 1);
$$;

create or replace function bridge.claim_payroll_shield(p_payout_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p ops.payroll_payouts;
  v_journal bigint;
begin
  select * into v_p from ops.payroll_payouts where payout_id = p_payout_id for update;
  if v_p.payout_id is null or v_p.rail <> 'CONFIDENTIAL' or v_p.provider_id = 'starknet-strk20' then return 'NOT_FOUND'; end if;
  if v_p.status = 'SHIELDING' then return 'OK'; end if;
  if v_p.status <> 'PENDING' then return v_p.status; end if;
  if exists (select 1 from ops.withdrawal_consolidations c where c.payroll_payout_id = p_payout_id and c.state <> 'SETTLED') then return 'BUSY'; end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'payroll_shield:' || p_payout_id,
    'PAYROLL_TO_PRIVATE',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_p.units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', v_p.units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', v_p.business_id, 'payout_id', p_payout_id::text, 'run_id', v_p.run_id::text)
  );
  update ops.payroll_payouts
     set status = 'SHIELDING', shield_claimed_at = now(), shield_next_at = null, wait_reason = null, settle_journal_id = v_journal, updated_at = now()
   where payout_id = p_payout_id;
  return 'OK';
end $$;

create or replace function bridge.cancel_payroll_payout(p_payout_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p ops.payroll_payouts;
  v_w ops.personal_withdrawals;
begin
  select * into v_p from ops.payroll_payouts where payout_id = p_payout_id for update;
  if v_p.payout_id is null then return 'NOT_FOUND'; end if;
  if v_p.status = 'CANCELLED' then return 'OK'; end if;
  if v_p.rail = 'CONFIDENTIAL' and v_p.status = 'PENDING' then
    if exists (select 1 from ops.withdrawal_consolidations c where c.payroll_payout_id = p_payout_id and c.state in ('MOVING', 'REVIEW')) then return 'BUSY'; end if;
    perform ops.payroll_refund(v_p, 'CANCELLED', 'cancelled');
    return 'OK';
  end if;
  if v_p.rail = 'EXTERNAL_WALLET' and v_p.status = 'SENDING' then
    select * into v_w from ops.personal_withdrawals where withdrawal_id = v_p.withdrawal_id for update;
    if v_w.state <> 'QUEUED' then return 'BUSY'; end if;
    update ops.personal_withdrawals set state = 'FAILED', failure = 'cancelled', updated_at = now() where withdrawal_id = v_w.withdrawal_id;
    perform ops.payroll_refund(v_p, 'CANCELLED', 'cancelled');
    return 'OK';
  end if;
  return 'BUSY';
end $$;

create function ops.record_private_payer(p_address text, p_public_key text, p_asset text, p_public_units numeric, p_block bigint)
returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id uuid;
begin
  if p_address !~ '^0x[1-9a-f][0-9a-f]{0,63}$' or p_public_key !~ '^0x[1-9a-f][0-9a-f]{0,63}$' or p_public_units < 0 then
    raise exception 'invalid payer' using errcode = 'check_violation';
  end if;
  insert into starknet.accounts(id, owner_uid, account_class, smart_account_address, stark_public_key, asset_contract, gateway_contract, ledger_contract,
    gateway_admitted, can_shielded_fund, status)
  values (gen_random_uuid(), 'payroll:payer', 'PAYROLL', p_address, p_public_key, p_asset, '0x0', '0x0', true, true, 'ACTIVE')
  on conflict do nothing;
  select a.id into v_id from starknet.accounts a
   where a.account_class = 'PAYROLL' and a.status = 'ACTIVE' and a.smart_account_address = p_address and a.stark_public_key = p_public_key and a.asset_contract = p_asset;
  if v_id is null then raise exception 'payer changed' using errcode = 'check_violation'; end if;
  update starknet.accounts set public_balance_units = p_public_units, last_synced_block = p_block, updated_at = now() where id = v_id and last_synced_block <= p_block;
  insert into starknet.payroll_payer_status(id, account_id, public_units) values (1, v_id, p_public_units)
  on conflict (id) do update set account_id = excluded.account_id, public_units = excluded.public_units, checked_at = now();
  return v_id;
end $$;

create function ops.reconcile_private_payer()
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_status starknet.payroll_payer_status;
  v_held numeric;
  v_book numeric;
begin
  perform pg_advisory_xact_lock(hashtextextended('starknet_withdrawals', 0));
  select * into v_status from starknet.payroll_payer_status where id = 1 for update;
  if v_status.id is null then return 'UNKNOWN'; end if;
  if exists (select 1 from starknet.payroll_refills where state in ('SENDING', 'SENT'))
     or exists (select 1 from ops.payroll_payouts where provider_id = 'starknet-strk20' and status = 'SHIELDING')
     or exists (select 1 from starknet.strk20_operations o where o.account_id = v_status.account_id
                 and (o.state = 'PREPARED' or (o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED') and o.l2_confirmed_at is null)))
     or exists (select 1 from starknet.strk20_operations o left join starknet.strk20_note_snapshots s on s.account_id = o.account_id
                 where o.account_id = v_status.account_id and o.l2_confirmed_at is not null
                   and (o.l2_confirmed_block > coalesce(s.block_number, 0) or v_status.checked_at < o.l2_confirmed_at)) then return 'BUSY'; end if;
  select v_status.public_units + coalesce(sum(n.amount_units), 0) into v_held
    from starknet.strk20_notes n
   where n.account_id = v_status.account_id and n.spent_block is null
     and not exists (select 1 from starknet.strk20_note_reservations r where r.note_id = n.note_id);
  select coalesce((select sum(r.units) from starknet.payroll_refills r where r.state = 'DONE'), 0)
       - coalesce((select sum(p.units) from ops.payroll_payouts p where p.provider_id = 'starknet-strk20' and p.rail = 'CONFIDENTIAL' and p.status = 'COMPLETED'), 0)
    into v_book;
  if v_held > v_book then
    insert into starknet.payroll_refills(units, origin, state) values (v_held - v_book, 'FOUND', 'DONE');
  end if;
  update starknet.payroll_payer_status set short_units = greatest(v_book - v_held, 0) where id = 1;
  return case when v_held < v_book then 'SHORT' else 'OK' end;
end $$;

create function ops.private_refills_due()
returns table(id uuid, units text, state text, tx_hash text, updated_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.id, r.units::text, r.state, r.tx_hash, r.updated_at
    from starknet.payroll_refills r
   where r.state in ('QUEUED', 'SENDING', 'SENT')
     and not exists (select 1 from ops.withdrawal_consolidations c where c.refill_id = r.id and c.state <> 'SETTLED')
   order by r.created_at, r.id limit 20;
$$;

create function ops.advance_private_refill(p_id uuid, p_from text, p_to text, p_tx_hash text default null, p_failure text default null)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if (p_from, p_to) not in (('QUEUED', 'SENDING'), ('SENDING', 'SENT'), ('SENDING', 'QUEUED'), ('SENDING', 'REVIEW'), ('SENT', 'DONE'), ('SENT', 'QUEUED'), ('SENT', 'REVIEW')) then
    raise exception 'invalid refill step' using errcode = 'check_violation';
  end if;
  update starknet.payroll_refills
     set state = p_to, tx_hash = case when p_to = 'QUEUED' then null else coalesce(p_tx_hash, tx_hash) end, failure = p_failure, updated_at = now()
   where id = p_id and state = p_from
     and not exists (select 1 from ops.withdrawal_consolidations c where c.refill_id = p_id and c.state <> 'SETTLED');
  return found;
end $$;

create function ops.cover_private_payouts()
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('starknet_withdrawals', 0));
  perform pg_advisory_xact_lock(hashtextextended('stellar_withdrawals', 0));
  return ops.plan_private_float(0);
end $$;

create function ops.private_payouts_due(p_limit integer)
returns table(payout_id uuid, recipient_uid text, units text, status text, account_id uuid, account_address text, waiting boolean, expired boolean,
  attempts integer, attempt_id uuid, operation_id uuid, operation_state text, tx_hash text, confirmed_block bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.payout_id, p.recipient_uid, p.units::text, p.status, r.account_id, r.account_address,
         coalesce(p.shield_next_at, '-infinity'::timestamptz) > now(),
         p.created_at < now() - make_interval(secs => (select y.expiry_seconds from ops.private_payout_policy y where y.id = 1)),
         (select count(*)::integer from starknet.payroll_payments y where y.payout_id = p.payout_id),
         x.attempt_id, o.id, o.state, o.transaction_hash, o.l2_confirmed_block
    from ops.payroll_payouts p
    left join lateral starknet.payroll_recipient(p.recipient_uid) r on true
    left join lateral (select y.attempt_id from starknet.payroll_payments y where y.payout_id = p.payout_id order by y.created_at desc, y.attempt_id limit 1) x on true
    left join starknet.strk20_operations o on o.request_key = x.attempt_id
     and exists (select 1 from starknet.accounts a where a.id = o.account_id and a.account_class = 'PAYROLL')
   where p.rail = 'CONFIDENTIAL' and p.provider_id = 'starknet-strk20' and p.status in ('PENDING', 'SHIELDING')
   order by p.status desc, p.shield_next_at nulls first, p.created_at, p.payout_id
   limit greatest(least(coalesce(p_limit, 20), 100), 1);
$$;

create function ops.start_private_payout(p_payout_id uuid)
returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p ops.payroll_payouts;
  v_attempt uuid;
begin
  select * into v_p from ops.payroll_payouts where payout_id = p_payout_id for update;
  if v_p.payout_id is null or v_p.rail <> 'CONFIDENTIAL' or v_p.provider_id is distinct from 'starknet-strk20' or v_p.status <> 'PENDING' then return null; end if;
  if exists (select 1 from starknet.strk20_operations o join starknet.payroll_payments x on x.attempt_id = o.request_key
              where x.payout_id = p_payout_id and o.state not in ('EXPIRED', 'REVERTED', 'SUPERSEDED')) then return null; end if;
  insert into starknet.payroll_payments(payout_id, created_at) values (p_payout_id, clock_timestamp()) returning attempt_id into v_attempt;
  update ops.payroll_payouts set status = 'SHIELDING', shield_claimed_at = now(), shield_next_at = null, wait_reason = null, updated_at = now() where payout_id = p_payout_id;
  return v_attempt;
end $$;

create function ops.release_private_payout(p_payout_id uuid, p_reason text, p_seconds integer)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p ops.payroll_payouts;
  v_states text[];
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then return 'INVALID'; end if;
  select * into v_p from ops.payroll_payouts where payout_id = p_payout_id for update;
  if v_p.payout_id is null or v_p.provider_id is distinct from 'starknet-strk20' then return 'NOT_FOUND'; end if;
  if v_p.status not in ('PENDING', 'SHIELDING') then return 'CONFLICT'; end if;
  perform 1 from starknet.strk20_operations o join starknet.payroll_payments x on x.attempt_id = o.request_key where x.payout_id = p_payout_id for update of o;
  with stale as (
    update starknet.strk20_operations o set state = 'EXPIRED', updated_at = now()
      from starknet.payroll_payments x
     where x.attempt_id = o.request_key and x.payout_id = p_payout_id and o.state = 'PREPARED' and o.reservation_expires_at <= now()
    returning o.id
  ) delete from starknet.strk20_note_reservations r using stale where r.operation_id = stale.id;
  select array_agg(o.state) into v_states from starknet.strk20_operations o join starknet.payroll_payments x on x.attempt_id = o.request_key where x.payout_id = p_payout_id;
  if exists (select 1 from unnest(v_states) s where s not in ('EXPIRED', 'REVERTED', 'SUPERSEDED')) then return 'BUSY'; end if;
  update ops.payroll_payouts
     set status = 'PENDING', shield_claimed_at = null, wait_reason = p_reason,
         shield_next_at = now() + make_interval(secs => greatest(least(coalesce(p_seconds, 30), 3600), 1)), updated_at = now()
   where payout_id = p_payout_id;
  return 'OK';
end $$;

create function ops.fail_private_payout(p_payout_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_s text;
begin
  v_s := ops.release_private_payout(p_payout_id, p_reason, 1);
  if v_s <> 'OK' then return v_s; end if;
  return bridge.fail_payroll_shield(p_payout_id, p_reason);
end $$;

create function ops.private_payout_evidence(p_payout_id uuid)
returns table(operation_id uuid, tx_hash text, account_address text, confirmed_block bigint, balanced boolean, nullifiers text[], change_notes text[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.id, o.transaction_hash, a.smart_account_address, o.l2_confirmed_block,
         s.block_number >= o.l2_confirmed_block
           and coalesce(i.units, 0) - coalesce(g.units, 0) = p.units and o.amount_units = p.units,
         coalesce(i.ids, '{}'), coalesce(g.ids, '{}')
    from ops.payroll_payouts p
    join starknet.payroll_payments x on x.payout_id = p.payout_id
    join starknet.strk20_operations o on o.request_key = x.attempt_id and o.direction = 'TRANSFER'
    join starknet.accounts a on a.id = o.account_id and a.account_class = 'PAYROLL'
    join starknet.accounts r on r.id = o.recipient_id and r.owner_uid = p.recipient_uid
    left join starknet.strk20_note_snapshots s on s.account_id = a.id
    left join lateral (select sum(n.amount_units) as units, array_agg(n.nullifier order by n.note_id) as ids
                         from starknet.strk20_note_reservations v join starknet.strk20_notes n on n.note_id = v.note_id where v.operation_id = o.id) i on true
    left join lateral (select sum(n.amount_units) as units, array_agg(n.note_id order by n.note_id) as ids
                         from starknet.strk20_notes n where n.account_id = a.id and n.created_tx_hash = o.transaction_hash) g on true
   where p.payout_id = p_payout_id and p.status = 'SHIELDING'
     and o.state = 'SUBMITTED' and o.l2_confirmed_at is not null;
$$;

create function ops.complete_private_payout(p_payout_id uuid, p_operation_id uuid, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p ops.payroll_payouts;
  v_journal bigint;
begin
  select * into v_p from ops.payroll_payouts where payout_id = p_payout_id for update;
  if v_p.payout_id is null or v_p.provider_id is distinct from 'starknet-strk20' then return 'NOT_FOUND'; end if;
  if v_p.status = 'COMPLETED' then return case when v_p.tx_hash = p_tx_hash then 'OK' else 'CONFLICT' end; end if;
  if v_p.status <> 'SHIELDING' then return 'CONFLICT'; end if;
  if not exists (select 1 from ops.private_payout_evidence(p_payout_id) e where e.operation_id = p_operation_id and e.tx_hash = p_tx_hash and e.balanced)
     and not exists (select 1 from starknet.strk20_operations o join starknet.payroll_payments x on x.attempt_id = o.request_key
                      join starknet.accounts a on a.id = o.account_id and a.account_class = 'PAYROLL'
                      join starknet.accounts r on r.id = o.recipient_id and r.owner_uid = v_p.recipient_uid
                      where o.id = p_operation_id and x.payout_id = p_payout_id and o.transaction_hash = p_tx_hash and o.state = 'RECONCILED'
                        and o.direction = 'TRANSFER' and o.amount_units = v_p.units) then return 'UNPROVEN'; end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'payroll_shield:' || p_payout_id,
    'PAYROLL_TO_PRIVATE',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_p.units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_settlement', 'USDC'), 'amount', v_p.units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', v_p.business_id, 'payout_id', p_payout_id::text, 'run_id', v_p.run_id::text)
  );
  update ops.payroll_payouts
     set status = 'COMPLETED', settle_journal_id = v_journal, tx_hash = p_tx_hash, completed_at = now(), updated_at = now()
   where payout_id = p_payout_id;
  return 'OK';
end $$;

create function bridge.private_fee_needed(p_units numeric)
returns numeric
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.fee_units from ops.return_move_room() m cross join lateral ops.payout_return_move(p_units, m.destination_network) r
   where r.units > 0 and not r.whole_amount;
$$;

create function bridge.private_payout_recipients(p_uids text[])
returns table(uid text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select u.uid from unnest(p_uids[1:1000]) u(uid) cross join lateral starknet.payroll_recipient(u.uid) r
   where ops.private_payout_ready(0)
     and exists (select 1 from starknet.strk20_operations o where o.account_id = r.account_id and o.l2_confirmed_at is not null);
$$;

create or replace function starknet.savings_history_people(p_account uuid, p_operations uuid[])
returns table(id uuid, person text, requested boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.id, coalesce(nullif('@' || u.handle, '@'), u.display_name, b.name),
    exists (select 1 from ops.money_request_private_payments x where x.savings_operation_id = o.id)
  from starknet.accounts a
  join starknet.strk20_operations o on (o.account_id = a.id or o.recipient_id = a.id) and o.direction = 'TRANSFER'
  join starknet.accounts other on other.id = case when o.account_id = a.id then o.recipient_id else o.account_id end
  left join identity.users u on u.uid = other.owner_uid
  left join starknet.payroll_payments y on other.account_class = 'PAYROLL' and y.attempt_id = o.request_key
  left join ops.payroll_payouts p on p.payout_id = y.payout_id
  left join ops.businesses b on b.business_id = p.business_id
  where a.id = p_account and a.owner_uid = ops.current_uid() and o.id = any(p_operations)
$$;

revoke all on function starknet.payroll_recipient(text), starknet.guard_payroll_operation(), ops.private_payout_room(), ops.plan_private_float(numeric),
  ops.private_payout_ready(numeric), ops.record_private_payer(text, text, text, numeric, bigint), ops.reconcile_private_payer(), ops.private_refills_due(),
  ops.advance_private_refill(uuid, text, text, text, text), ops.cover_private_payouts(), ops.private_payouts_due(integer), ops.start_private_payout(uuid),
  ops.release_private_payout(uuid, text, integer), ops.fail_private_payout(uuid, text), ops.private_payout_evidence(uuid),
  ops.complete_private_payout(uuid, uuid, text), bridge.private_fee_needed(numeric), bridge.private_payout_recipients(text[]),
  bridge.open_payroll_payout(uuid, text, uuid, uuid, text, text, numeric, text, text, numeric, text) from public;
grant execute on function bridge.open_payroll_payout(uuid, text, uuid, uuid, text, text, numeric, text, text, numeric, text), bridge.private_fee_needed(numeric), bridge.private_payout_recipients(text[]) to obiba_confidential_bridge;
grant execute on function ops.private_payout_ready(numeric) to obiba_app;
grant execute on function ops.record_private_payer(text, text, text, numeric, bigint), ops.reconcile_private_payer(), ops.private_refills_due(),
  ops.advance_private_refill(uuid, text, text, text, text), ops.cover_private_payouts(), ops.private_payouts_due(integer), ops.start_private_payout(uuid),
  ops.release_private_payout(uuid, text, integer), ops.fail_private_payout(uuid, text), ops.private_payout_evidence(uuid),
  ops.complete_private_payout(uuid, uuid, text) to obiba_worker;
