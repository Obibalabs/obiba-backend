alter table ops.withdrawal_consolidations
  alter column order_id drop not null,
  add column withdrawal_id uuid unique references ops.personal_withdrawals(withdrawal_id),
  add column fee_units numeric(39, 0) not null default 0 check (fee_units >= 0),
  add constraint withdrawal_consolidations_owner check (num_nonnulls(order_id, withdrawal_id) = 1),
  add constraint withdrawal_consolidations_fee check (fee_units = 0 or withdrawal_id is not null);

alter table ops.personal_withdrawals
  add column delivered_by_move boolean not null default false,
  add constraint personal_withdrawals_delivered check (not delivered_by_move or route = 'direct');

alter table ops.consolidation_policy
  drop constraint consolidation_policy_id_check,
  add constraint consolidation_policy_id_check check (id in (1, 2)),
  add column max_fee_bps integer not null default 0 check (max_fee_bps between 0 and 100);
insert into ops.consolidation_policy(id, max_fee_bps) values (2, 30);

alter table ops.consolidation_status
  drop constraint consolidation_status_id_check,
  add constraint consolidation_status_id_check check (id in (1, 2)),
  add column fee_bps integer not null default 0 check (fee_bps between 0 and 1000),
  add column whole_amount boolean not null default false;

create function ops.record_return_move_status(p_source_network text, p_destination_network text, p_account text, p_fee_bps integer, p_whole_amount boolean)
returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  insert into ops.consolidation_status(id, source_network, destination_network, account, checked_at, fee_bps, whole_amount)
  values (2, p_source_network, p_destination_network, p_account, now(), p_fee_bps, p_whole_amount)
  on conflict (id) do update set source_network = excluded.source_network, destination_network = excluded.destination_network,
    account = excluded.account, checked_at = now(), fee_bps = excluded.fee_bps, whole_amount = excluded.whole_amount;
$$;

create or replace function ops.consolidation_room()
returns table(enabled boolean, source_network text, destination_network text, min_units text, max_units text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.enabled and s.id is not null and s.checked_at > now() - make_interval(secs => p.status_max_age_seconds),
         s.source_network, s.destination_network, p.min_units::text,
         greatest(least(p.max_units, p.daily_units - coalesce((select sum(c.units) from ops.withdrawal_consolidations c
           where c.state <> 'FAILED' and c.source_network like 'stellar%' and c.created_at > now() - interval '24 hours'), 0)), 0)::text
    from ops.consolidation_policy p left join ops.consolidation_status s on s.id = 1
   where p.id = 1;
$$;

create function ops.return_move_room()
returns table(enabled boolean, source_network text, destination_network text, min_units numeric, max_units numeric, fee_bps integer, whole_amount boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.enabled and s.id is not null and s.checked_at > now() - make_interval(secs => p.status_max_age_seconds) and s.fee_bps <= p.max_fee_bps,
         s.source_network, s.destination_network, p.min_units,
         greatest(least(p.max_units, p.daily_units - coalesce((select sum(c.units) from ops.withdrawal_consolidations c
           where c.state <> 'FAILED' and c.source_network like 'starknet%' and c.created_at > now() - interval '24 hours'), 0)), 0),
         s.fee_bps, s.whole_amount
    from ops.consolidation_policy p left join ops.consolidation_status s on s.id = 2
   where p.id = 2;
$$;

alter table ops.personal_withdrawals
  drop constraint personal_withdrawals_route_valid,
  add constraint personal_withdrawals_route_valid check (route in ('direct', 'intents', 'starknet_direct', 'starknet_forward')),
  drop constraint personal_withdrawals_state_tx,
  add constraint personal_withdrawals_state_tx check (
    (route in ('starknet_direct', 'starknet_forward') and (state not in ('SUBMITTED', 'COMPLETED') or tx_hash is not null))
    or (route not in ('starknet_direct', 'starknet_forward') and (state not in ('SIGNED', 'SUBMITTED', 'ROUTING', 'COMPLETED') or (tx_hash is not null and valid_until is not null)))),
  drop constraint personal_withdrawals_dest_valid,
  add constraint personal_withdrawals_dest_valid check (
    (route = 'direct' and destination ~ '^G[A-Z2-7]{55}$')
    or (route = 'starknet_direct' and destination ~ '^0x[0-9a-f]{64}$' and destination <> '0x' || repeat('0', 64))
    or (route = 'starknet_forward' and (payroll_payout_id is not null or treasury_transfer_id is not null) and not quote_pending
        and destination ~ '^0x[0-9a-fA-F]{40}$' and destination <> '0x' || repeat('0', 40) and memo is null)
    or (route = 'intents' and (
      (quote_pending = false and destination ~ '^G[A-Z2-7]{55}$' and target is not null and memo_id is not null and memo is null)
      or (quote_pending = true and (payroll_payout_id is not null or treasury_transfer_id is not null or order_id is not null)
          and target is not null and memo is null and ops.is_valid_payout_destination(network, destination)))));

alter table ops.treasury_external_payouts
  drop constraint treasury_external_payouts_execution_route_check,
  add constraint treasury_external_payouts_execution_route_check check (execution_route in ('direct', 'starknet_direct', 'starknet_forward', 'intents'));

create table ops.forward_status (
  destination_network text primary key check (ops.is_valid_payout_network(destination_network)),
  fee_bps integer not null check (fee_bps between 0 and 1000),
  delivery_units numeric(39, 0) not null check (delivery_units > 0),
  checked_at timestamptz not null default now()
);
alter table ops.forward_status enable row level security;
create policy ops_read on ops.forward_status for select to obiba_ops using (true);
grant select on ops.forward_status to obiba_ops;

create function ops.record_forward_status(p_network text, p_fee_bps integer, p_delivery_units numeric)
returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  insert into ops.forward_status(destination_network, fee_bps, delivery_units, checked_at) values (p_network, p_fee_bps, p_delivery_units, now())
  on conflict (destination_network) do update set fee_bps = excluded.fee_bps, delivery_units = excluded.delivery_units, checked_at = now();
$$;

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
   where c.withdrawal_id is not null and c.destination_network like 'starknet%' and c.state in ('MOVING', 'REVIEW')
     and not (c.step = 'MINT' and c.pending is not null);
  select coalesce(sum(c.units + c.fee_units), 0) into v_leaving
    from ops.withdrawal_consolidations c
   where c.source_network like 'starknet%' and c.state in ('MOVING', 'REVIEW') and not c.evidence ? 'burnTx';
  v_liquid := case
    when v_fund.id is null or v_fund.checked_at < now() - make_interval(secs => v_pol.status_max_age_seconds) then 0
    else greatest(v_fund.usdc_units - v_pol.funder_reserve_units - v_open - v_reserved + v_coming - v_leaving, 0)
  end;
  return query select coalesce(v_pol.enabled, false), v_pol.min_units::text, v_pol.max_units::text,
                      greatest(v_pol.daily_units - v_day - v_waiting, 0)::text, v_liquid::text;
end $$;

create function ops.payout_move_units(p_units numeric, p_network text)
returns numeric
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_room record;
  v_source record;
  v_move record;
  v_short numeric;
  v_units numeric;
begin
  select * into v_room from ops.starknet_withdrawal_room();
  if not coalesce(v_room.enabled, false) or p_units > v_room.daily_left::numeric then return null; end if;
  v_short := p_units - v_room.liquidity_left::numeric;
  if v_short <= 0 then return 0; end if;
  select * into v_move from ops.consolidation_room();
  if not coalesce(v_move.enabled, false) or v_move.destination_network is distinct from p_network then return null; end if;
  select * into v_source from ops.stellar_withdrawal_room('direct');
  v_units := greatest(v_short, v_move.min_units::numeric);
  if v_units > p_units or v_units > v_move.max_units::numeric or v_units > v_source.liquidity_left::numeric then return null; end if;
  return v_units;
end $$;

cREATE OR REPLACE FUNCTION ops.stellar_withdrawal_room(p_route text DEFAULT 'direct'::text)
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
    from ops.withdrawal_consolidations c join ops.personal_withdrawals w on w.withdrawal_id = c.withdrawal_id
   where c.destination_network like 'stellar%' and not w.delivered_by_move and c.state in ('MOVING', 'REVIEW')
     and not (c.step = 'MINT' and c.pending is not null);
  v_liquid := case when v_fund.id is null or v_fund.checked_at < now() - make_interval(secs => v_pol.status_max_age_seconds) then 0
                   when coalesce(p_route, 'direct') = 'intents' then greatest(v_fund.route_usdc_units - v_pol.funder_reserve_units - v_open - v_leaving, 0)
                   else greatest(v_fund.usdc_units - v_pol.funder_reserve_units - v_open - v_leaving + v_coming, 0) end;
  return query select coalesce(v_pol.enabled, false), v_pol.min_units::text, v_pol.max_units::text,
                      greatest(v_pol.daily_units - v_day, 0)::text, v_liquid::text;
end $$;

create function ops.payout_return_move(p_units numeric, p_network text)
returns table(units numeric, fee_units numeric, whole_amount boolean)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_room record;
  v_source record;
  v_move record;
  v_units numeric;
  v_fee numeric;
begin
  select * into v_room from ops.stellar_withdrawal_room('direct');
  if not coalesce(v_room.enabled, false) or p_units > v_room.daily_left::numeric then return; end if;
  if p_units <= v_room.liquidity_left::numeric then
    return query select 0::numeric, 0::numeric, false;
    return;
  end if;
  select * into v_move from ops.return_move_room();
  if not coalesce(v_move.enabled, false) or v_move.destination_network is distinct from p_network then return; end if;
  v_units := case when v_move.whole_amount then p_units else greatest(p_units - v_room.liquidity_left::numeric, v_move.min_units) end;
  v_fee := ceil(v_units * 10000 / (10000 - v_move.fee_bps)) - v_units;
  select * into v_source from ops.starknet_withdrawal_room();
  if not coalesce(v_source.enabled, false) or v_units > p_units or v_units < v_move.min_units or v_units > v_move.max_units
     or v_units + v_fee > v_source.liquidity_left::numeric then return; end if;
  return query select v_units, v_fee, v_move.whole_amount;
end $$;

create function ops.payout_forward_fee(p_units numeric, p_network text)
returns numeric
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_status ops.forward_status;
  v_pol ops.consolidation_policy;
  v_room record;
  v_fee numeric;
begin
  select * into v_pol from ops.consolidation_policy where id = 2;
  select * into v_status from ops.forward_status where destination_network = p_network;
  if v_status.destination_network is null or not v_pol.enabled or p_units > v_pol.max_units
     or v_status.checked_at < now() - make_interval(secs => v_pol.status_max_age_seconds) then return null; end if;
  v_fee := ceil((p_units + v_status.delivery_units) * 10000 / (10000 - v_status.fee_bps)) - p_units;
  select * into v_room from ops.starknet_withdrawal_room();
  if not coalesce(v_room.enabled, false) or p_units + v_fee > v_room.daily_left::numeric or p_units + v_fee > v_room.liquidity_left::numeric then return null; end if;
  return v_fee;
end $$;

create function bridge.payout_fee_needed(p_network text, p_units numeric)
returns numeric
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.fee_units from ops.payout_return_move(p_units, p_network) r where p_network in ('stellar-testnet', 'stellar-mainnet');
$$;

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
  p_max_fee_units numeric default 0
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
begin
  if p_network in ('starknet-sepolia', 'starknet') and v_dest is not null then
    v_dest := lower(v_dest);
  end if;
  if p_payout_id is null or p_run_id is null or p_employee_id is null or p_units is null or p_units <= 0 or p_units <> trunc(p_units) or p_units > 1000000000000000
     or v_fee_buf <> trunc(v_fee_buf) or v_fee_buf > p_units
     or p_rail is null or p_rail not in ('CONFIDENTIAL', 'PUBLIC_ACCOUNT', 'EXTERNAL_WALLET')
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
       and v_prior.network is not distinct from p_network then
      if p_rail = 'CONFIDENTIAL' and p_recipient_uid is not null then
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

  if p_rail = 'CONFIDENTIAL' and p_recipient_uid is not null then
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
                                  escrow_journal_id, settle_journal_id, withdrawal_id, completed_at)
  values (p_payout_id, p_business_id, p_run_id, p_employee_id, p_recipient_uid, p_rail, p_units, v_fee_buf, v_exec_route, v_dest, p_network, v_status,
          v_journal, case when p_rail = 'PUBLIC_ACCOUNT' then v_journal end, v_withdrawal, case when p_rail = 'PUBLIC_ACCOUNT' then now() end);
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

create or replace function bridge.open_treasury_external_payout(
  p_transfer_id uuid,
  p_business_id text,
  p_units numeric,
  p_destination text,
  p_network text,
  p_max_fee_units numeric default 0
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_biz ops.businesses;
  v_prior ops.treasury_external_payouts;
  v_funded bigint;
  v_sales bigint;
  v_funded_bal numeric;
  v_sales_bal numeric;
  v_from_funded numeric;
  v_from_sales numeric;
  v_lines jsonb;
  v_journal bigint;
  v_room record;
  v_exec_route text;
  v_fee_buf numeric := greatest(coalesce(p_max_fee_units, 0), 0);
  v_total_reserve numeric;
  v_dest text := p_destination;
  v_move numeric := 0;
  v_return record;
  v_back numeric := 0;
  v_delivered boolean := false;
  v_forward numeric;
begin
  if p_network in ('starknet-sepolia', 'starknet') and v_dest is not null then
    v_dest := lower(v_dest);
  end if;
  if p_transfer_id is null or p_units is null or p_units <= 0 or p_units <> trunc(p_units) or p_units > 1000000000000000
     or v_fee_buf <> trunc(v_fee_buf) or v_fee_buf > p_units
     or v_dest is null or p_network is null or not ops.is_valid_payout_network(p_network)
     or not ops.is_valid_payout_destination(p_network, v_dest) then
    return 'INVALID';
  end if;
  select * into v_biz from ops.businesses b where b.business_id = p_business_id;
  if v_biz.business_id is null then return 'BUSINESS_NOT_FOUND'; end if;

  v_exec_route := case
    when p_network in ('stellar-testnet', 'stellar-mainnet') then 'direct'
    when p_network in ('starknet-sepolia', 'starknet') then 'starknet_direct'
    else 'intents'
  end;
  if v_exec_route <> 'intents' then
    v_fee_buf := 0;
  end if;
  v_total_reserve := p_units + v_fee_buf;

  perform pg_advisory_xact_lock(hashtextextended('treasury_payout:' || p_business_id, 0));
  select * into v_prior from ops.treasury_external_payouts x where x.transfer_id = p_transfer_id;
  if v_prior.transfer_id is not null then
    if v_prior.business_id = p_business_id and v_prior.units = p_units and v_prior.destination = v_dest and v_prior.network = p_network then
      return 'OK';
    end if;
    return 'CONFLICT';
  end if;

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

  v_funded := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || p_business_id, 'USDC');
  v_sales := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury:' || p_business_id, 'USDC');
  select b.posted - b.held into v_funded_bal from ledger.balances b where b.account_id = v_funded for update;
  select b.posted - b.held into v_sales_bal from ledger.balances b where b.account_id = v_sales for update;
  v_funded_bal := greatest(coalesce(v_funded_bal, 0), 0);
  v_sales_bal := greatest(coalesce(v_sales_bal, 0), 0);
  if v_funded_bal + v_sales_bal < v_total_reserve then return 'INSUFFICIENT_BACKING'; end if;
  v_from_funded := least(v_funded_bal, v_total_reserve);
  v_from_sales := v_total_reserve - v_from_funded;

  v_lines := jsonb_build_array(
    jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', v_total_reserve::text, 'currency', 'USDC')
  );
  if v_from_funded > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_funded, 'amount', (-v_from_funded)::text, 'currency', 'USDC'));
  end if;
  if v_from_sales > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_sales, 'amount', (-v_from_sales)::text, 'currency', 'USDC'));
  end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'treasury_ext_payout:' || p_transfer_id,
    'TREASURY_EXTERNAL_ESCROW',
    v_lines,
    jsonb_build_object('business_id', p_business_id, 'transfer_id', p_transfer_id::text,
                       'counterparty_label', left(v_biz.name, 48) || ' Treasury', 'source', 'BUSINESS_TREASURY',
                       'network', p_network, 'max_fee_units', v_fee_buf::text)
  );

  insert into ops.treasury_external_payouts(
    transfer_id, business_id, units, max_fee_units, execution_route, destination, network, status, escrow_journal_id, withdrawal_id
  ) values (
    p_transfer_id, p_business_id, p_units, v_fee_buf, v_exec_route, v_dest, p_network, 'SENDING', v_journal, p_transfer_id
  );

  if v_exec_route = 'intents' then
    insert into ops.personal_withdrawals(
      withdrawal_id, client_ref, uid, source_account_id, destination, route, amount, max_fee_units, network, state, hold_ref, treasury_transfer_id, quote_pending, target
    ) values (
      p_transfer_id, 'trext-' || replace(p_transfer_id::text, '-', ''), null, null, v_dest, 'intents', p_units, v_fee_buf, p_network, 'QUEUED',
      'treasury_ext:' || p_transfer_id, p_transfer_id, true,
      jsonb_build_object('network', p_network, 'recipient', v_dest, 'exactSalaryUnits', p_units::text, 'maxFeeUnits', v_fee_buf::text, 'symbol', 'USDC', 'decimals', 6)
    );
  elsif v_exec_route = 'starknet_forward' then
      insert into ops.personal_withdrawals(withdrawal_id, client_ref, uid, source_account_id, destination, route, amount, max_fee_units, network, state, hold_ref, treasury_transfer_id, quote_pending, target)
      values (p_transfer_id, 'trext-' || replace(p_transfer_id::text, '-', ''), null, null, v_dest, 'starknet_forward', v_total_reserve, v_fee_buf, p_network, 'QUEUED', 'treasury_ext:' || p_transfer_id, p_transfer_id, false,
              jsonb_build_object('network', p_network, 'recipient', v_dest, 'exactSalaryUnits', p_units::text, 'maxFeeUnits', v_fee_buf::text, 'symbol', 'USDC', 'decimals', 6));
    else
    insert into ops.personal_withdrawals(
      withdrawal_id, client_ref, uid, source_account_id, destination, route, amount, max_fee_units, network, state, hold_ref, treasury_transfer_id, quote_pending, delivered_by_move
    ) values (
      p_transfer_id, 'trext-' || replace(p_transfer_id::text, '-', ''), null, null, v_dest, v_exec_route, p_units, 0, p_network, 'QUEUED',
      'treasury_ext:' || p_transfer_id, p_transfer_id, false, v_delivered
    );
  end if;
  if v_move > 0 then
    insert into ops.withdrawal_consolidations(withdrawal_id, units, source_network, destination_network)
    select p_transfer_id, v_move, r.source_network, r.destination_network from ops.consolidation_room() r;
  end if;
  if v_back > 0 then
    insert into ops.withdrawal_consolidations(withdrawal_id, units, fee_units, source_network, destination_network)
    select p_transfer_id, v_back, v_fee_buf, r.source_network, r.destination_network from ops.return_move_room() r;
  end if;
  return 'OK';
end $$;

create or replace function ops.starknet_withdrawals_due(p_limit integer)
returns setof ops.personal_withdrawals
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from ops.personal_withdrawals w
   where route = 'starknet_direct' and state in ('QUEUED', 'SUBMITTED')
     and not exists (select 1 from ops.withdrawal_consolidations c where c.withdrawal_id = w.withdrawal_id and c.state <> 'SETTLED')
   order by created_at asc
   limit greatest(1, least(coalesce(p_limit, 20), 100));
$$;

create or replace function ops.mark_starknet_withdrawal_submitted(p_withdrawal_id uuid, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_hash text := lower(p_tx_hash);
begin
  if v_hash is null or v_hash !~ '^0x[0-9a-f]{1,64}$' then return 'INVALID'; end if;
  select * into v_row from ops.personal_withdrawals where withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null or v_row.route <> 'starknet_direct' then return 'NOT_FOUND'; end if;
  if v_row.state = 'SUBMITTED' and v_row.tx_hash = v_hash then return 'OK'; end if;
  if v_row.state not in ('QUEUED', 'SIGNED') then return 'CONFLICT'; end if;
  if exists (select 1 from ops.withdrawal_consolidations c where c.withdrawal_id = p_withdrawal_id and c.state <> 'SETTLED') then return 'CONFLICT'; end if;
  update ops.personal_withdrawals
     set state = 'SUBMITTED', tx_hash = v_hash, submitted_at = now(), updated_at = now()
   where withdrawal_id = p_withdrawal_id;
  return 'OK';
end $$;

cREATE OR REPLACE FUNCTION ops.stellar_withdrawals_due(p_limit integer)
 RETURNS SETOF ops.personal_withdrawals
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
as $$
  select * from ops.personal_withdrawals w
   where route in ('direct', 'intents') and quote_pending = false and state in ('QUEUED', 'SIGNED', 'SUBMITTED')
     and not exists (select 1 from ops.withdrawal_consolidations c where c.withdrawal_id = w.withdrawal_id and c.state <> 'SETTLED')
   order by created_at asc
   limit greatest(1, least(coalesce(p_limit, 20), 100));
$$;

cREATE OR REPLACE FUNCTION ops.sign_stellar_withdrawal(p_withdrawal_id uuid, p_tx_hash text, p_envelope text, p_valid_until timestamp with time zone)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
as $$
declare
  v_row ops.personal_withdrawals;
begin
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state <> 'QUEUED' then return v_row.state; end if;
  if exists (select 1 from ops.withdrawal_consolidations c where c.withdrawal_id = p_withdrawal_id and c.state <> 'SETTLED') then return 'CONFLICT'; end if;
  update ops.personal_withdrawals
     set state = 'SIGNED', tx_hash = p_tx_hash, envelope = p_envelope, valid_until = p_valid_until, updated_at = now()
   where withdrawal_id = p_withdrawal_id;
  return 'OK';
end $$;

create function ops.forwarded_payouts_due(p_limit integer)
returns setof ops.personal_withdrawals
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from ops.personal_withdrawals where route = 'starknet_forward' and state in ('QUEUED', 'SIGNED', 'SUBMITTED')
   order by created_at, withdrawal_id limit greatest(1, least(coalesce(p_limit, 20), 100));
$$;

create function ops.advance_forwarded_payout(p_id uuid, p_from text, p_to text, p_tx_hash text default null)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not ((p_from = 'QUEUED' and p_to = 'SIGNED' and p_tx_hash is null) or (p_from = 'SIGNED' and p_to = 'QUEUED' and p_tx_hash is null)
          or (p_from = 'SUBMITTED' and p_to = 'QUEUED' and p_tx_hash is not null) or (p_from = 'SIGNED' and p_to = 'SUBMITTED' and p_tx_hash ~ '^0x[0-9a-f]{1,64}$')) then
    raise exception 'invalid step' using errcode = 'check_violation';
  end if;
  update ops.personal_withdrawals
     set state = p_to, tx_hash = case when p_to = 'SUBMITTED' then p_tx_hash end, submitted_at = case when p_to = 'SUBMITTED' then now() end, updated_at = now()
   where withdrawal_id = p_id and route = 'starknet_forward' and state = p_from and tx_hash is not distinct from case when p_from = 'SUBMITTED' then p_tx_hash end;
  return found;
end $$;

create function ops.complete_forwarded_payout(p_id uuid, p_burn_tx text, p_delivery_tx text, p_received numeric)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_units numeric;
  v_journal bigint;
begin
  if p_delivery_tx is null or p_delivery_tx !~ '^0x[0-9a-f]{64}$' then return 'INVALID'; end if;
  select * into v_row from ops.personal_withdrawals where withdrawal_id = p_id for update;
  if v_row.withdrawal_id is null or v_row.route <> 'starknet_forward' then return 'NOT_FOUND'; end if;
  if v_row.tx_hash is distinct from p_burn_tx then return 'MISMATCH'; end if;
  if v_row.state = 'COMPLETED' then return case when v_row.destination_tx = p_delivery_tx then 'OK' else 'MISMATCH' end; end if;
  if v_row.state not in ('SUBMITTED', 'REVIEW') then return 'CONFLICT'; end if;
  v_units := v_row.amount - v_row.max_fee_units;
  if p_received is null or p_received < v_units then return 'SHORT'; end if;
  v_journal := ledger.post_journal_internal('REAL', 'starknet_wd:' || p_id, 'STARKNET_WITHDRAWAL',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')),
    jsonb_strip_nulls(jsonb_build_object('transfer_id', p_id::text, 'payout_id', v_row.payroll_payout_id::text, 'treasury_transfer_id', v_row.treasury_transfer_id::text,
      'burn_tx', p_burn_tx, 'tx_hash', p_delivery_tx, 'network', v_row.network, 'fee_units', v_row.max_fee_units::text)));
  update ops.personal_withdrawals
     set state = 'COMPLETED', journal_id = v_journal, destination_tx = p_delivery_tx, received = trim_scale(p_received / 1000000)::text, completed_at = now(), updated_at = now(), failure = null
   where withdrawal_id = p_id;
  update ops.payroll_payouts set status = 'COMPLETED', settle_journal_id = v_journal, tx_hash = p_delivery_tx, actual_fee_units = v_row.max_fee_units, completed_at = now(), updated_at = now()
   where payout_id = v_row.payroll_payout_id and status = 'SENDING';
  update ops.treasury_external_payouts set status = 'COMPLETED', settle_journal_id = v_journal, tx_hash = p_delivery_tx, actual_fee_units = v_row.max_fee_units, completed_at = now(), updated_at = now()
   where transfer_id = v_row.treasury_transfer_id and status = 'SENDING';
  return 'OK';
end $$;

create or replace function ops.consolidations_due(p_limit integer)
returns setof ops.withdrawal_consolidations
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from ops.withdrawal_consolidations where state = 'MOVING' and source_network like 'stellar%'
   order by created_at, id limit least(greatest(p_limit, 1), 50);
$$;

create function ops.return_moves_due(p_limit integer)
returns table(id uuid, withdrawal_id uuid, units text, fee_units text, step text, pending jsonb, evidence jsonb, stepped_at timestamptz,
  destination text, delivered_by_move boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.id, c.withdrawal_id, c.units::text, c.fee_units::text, c.step, c.pending, c.evidence, c.stepped_at, w.destination, w.delivered_by_move
    from ops.withdrawal_consolidations c join ops.personal_withdrawals w on w.withdrawal_id = c.withdrawal_id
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
  if v_row.withdrawal_id is not null then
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
    if v_w.payroll_payout_id is not null then
      select p.business_id into v_business from ops.payroll_payouts p where p.payout_id = v_w.payroll_payout_id for update;
    else
      select t.business_id into v_business from ops.treasury_external_payouts t where t.transfer_id = v_w.treasury_transfer_id for update;
    end if;
    if v_rest > 0 then
      v_refund := ledger.post_journal_internal('REAL', 'move_fee_refund:' || p_id,
        case when v_w.payroll_payout_id is not null then 'PAYROLL_FEE_REFUND' else 'TREASURY_EXTERNAL_FEE_REFUND' end,
        jsonb_build_array(
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_rest)::text, 'currency', 'USDC'),
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || v_business, 'USDC'), 'amount', v_rest::text, 'currency', 'USDC')),
        jsonb_build_object('business_id', v_business, 'transfer_id', v_row.withdrawal_id::text, 'unused_fee_units', v_rest::text));
    end if;
    update ops.payroll_payouts set max_fee_units = 0, actual_fee_units = v_fee, fee_refund_journal_id = v_refund, updated_at = now() where payout_id = v_w.payroll_payout_id;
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

revoke all on function ops.payout_move_units(numeric, text), ops.payout_return_move(numeric, text), ops.return_move_room(), ops.record_return_move_status(text, text, text, integer, boolean), ops.return_moves_due(integer),
  ops.record_forward_status(text, integer, numeric), ops.payout_forward_fee(numeric, text), ops.forwarded_payouts_due(integer), ops.advance_forwarded_payout(uuid, text, text, text),
  ops.complete_forwarded_payout(uuid, text, text, numeric), bridge.payout_fee_needed(text, numeric) from public;
grant execute on function ops.payout_move_units(numeric, text), ops.payout_return_move(numeric, text), ops.return_move_room(), ops.payout_forward_fee(numeric, text) to obiba_app, obiba_worker;
grant execute on function bridge.payout_fee_needed(text, numeric) to obiba_confidential_bridge;
grant execute on function ops.record_return_move_status(text, text, text, integer, boolean), ops.return_moves_due(integer),
  ops.record_forward_status(text, integer, numeric), ops.forwarded_payouts_due(integer), ops.advance_forwarded_payout(uuid, text, text, text),
  ops.complete_forwarded_payout(uuid, text, text, numeric) to obiba_worker;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'obiba_migrator') then
    grant select, insert, update on ops.withdrawal_consolidations to obiba_migrator;
    grant select on ops.consolidation_policy, ops.consolidation_status to obiba_migrator;
    grant execute on function ops.payout_move_units(numeric, text), ops.payout_return_move(numeric, text), ops.return_move_room(), ops.consolidation_room(), ops.payout_forward_fee(numeric, text) to obiba_migrator;
    alter table ops.forward_status owner to obiba_migrator;
    drop policy if exists definer_all on ops.withdrawal_consolidations;
    create policy definer_all on ops.withdrawal_consolidations for all to obiba_migrator using (true) with check (true);
  end if;
end $$;
