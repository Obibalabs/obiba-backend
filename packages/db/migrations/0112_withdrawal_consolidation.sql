create table ops.consolidation_policy (
  id integer primary key default 1 check (id = 1),
  enabled boolean not null default true,
  min_units numeric(39, 0) not null default 100000 check (min_units > 0),
  max_units numeric(39, 0) not null default 10000000,
  daily_units numeric(39, 0) not null default 50000000,
  status_max_age_seconds integer not null default 120 check (status_max_age_seconds between 10 and 3600),
  updated_at timestamptz not null default now(),
  check (max_units >= min_units and daily_units >= max_units)
);
insert into ops.consolidation_policy(id) values (1);

create table ops.consolidation_status (
  id integer primary key default 1 check (id = 1),
  source_network text not null check (ops.is_valid_payout_network(source_network)),
  destination_network text not null check (ops.is_valid_payout_network(destination_network)),
  account text not null,
  checked_at timestamptz not null
);

create table ops.withdrawal_consolidations (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references ops.withdrawal_orders(order_id),
  units numeric(39, 0) not null check (units > 0),
  source_network text not null,
  destination_network text not null,
  state text not null default 'MOVING' check (state in ('MOVING', 'SETTLED', 'FAILED', 'REVIEW')),
  step text not null default 'START' check (step in ('START', 'SWAP', 'SWAP_WAIT', 'EXCHANGE', 'APPROVE', 'BURN', 'ATTEST', 'MINT', 'DONE')),
  pending jsonb,
  evidence jsonb not null default '{}'::jsonb,
  failure text check (failure ~ '^[a-z_]{2,48}$'),
  journal_id bigint references ledger.journals(id),
  created_at timestamptz not null default now(),
  stepped_at timestamptz not null default now(),
  settled_at timestamptz,
  constraint withdrawal_consolidations_settled check ((state = 'SETTLED') = (step = 'DONE' and journal_id is not null and settled_at is not null))
);
create index withdrawal_consolidations_open on ops.withdrawal_consolidations(created_at) where state in ('MOVING', 'REVIEW');
create unique index withdrawal_consolidations_burn on ops.withdrawal_consolidations((evidence->>'burnTx')) where evidence ? 'burnTx';
alter table ops.consolidation_policy enable row level security;
alter table ops.consolidation_status enable row level security;
alter table ops.withdrawal_consolidations enable row level security;
create policy ops_read on ops.consolidation_policy for select to obiba_ops using (true);
create policy ops_read on ops.consolidation_status for select to obiba_ops using (true);
create policy ops_read on ops.withdrawal_consolidations for select to obiba_ops using (true);
grant select on ops.consolidation_policy, ops.consolidation_status, ops.withdrawal_consolidations to obiba_ops;

create function ops.record_consolidation_status(p_source_network text, p_destination_network text, p_account text)
returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  insert into ops.consolidation_status(id, source_network, destination_network, account, checked_at)
  values (1, p_source_network, p_destination_network, p_account, now())
  on conflict (id) do update set source_network = excluded.source_network, destination_network = excluded.destination_network,
    account = excluded.account, checked_at = now();
$$;

create function ops.consolidation_room()
returns table(enabled boolean, source_network text, destination_network text, min_units text, max_units text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.enabled and s.id is not null and s.checked_at > now() - make_interval(secs => p.status_max_age_seconds),
         s.source_network, s.destination_network, p.min_units::text,
         greatest(least(p.max_units, p.daily_units - coalesce((select sum(c.units) from ops.withdrawal_consolidations c
           where c.state <> 'FAILED' and c.created_at > now() - interval '24 hours'), 0)), 0)::text
    from ops.consolidation_policy p left join ops.consolidation_status s on s.id = 1
   where p.id = 1;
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
  v_liquid numeric;
begin
  select * into v_pol from ops.starknet_withdrawal_policy where id = 1;
  select * into v_fund from ops.starknet_funder_status where id = 1;
  select coalesce(sum(w.amount), 0) into v_day
    from ops.personal_withdrawals w
   where w.route = 'starknet_direct' and w.state <> 'FAILED' and w.created_at > now() - interval '24 hours';
  select coalesce(sum(w.amount), 0) into v_open
    from ops.personal_withdrawals w
   where w.route = 'starknet_direct' and w.state in ('QUEUED', 'SIGNED', 'SUBMITTED', 'REVIEW');
  select coalesce(sum(o.amount), 0), coalesce(sum(case when c.step = 'MINT' and c.pending is not null then o.amount else o.amount - c.units end), 0)
    into v_waiting, v_reserved
    from ops.withdrawal_consolidations c join ops.withdrawal_orders o on o.order_id = c.order_id
   where c.state in ('MOVING', 'REVIEW');
  v_liquid := case
    when v_fund.id is null or v_fund.checked_at < now() - make_interval(secs => v_pol.status_max_age_seconds) then 0
    else greatest(v_fund.usdc_units - v_pol.funder_reserve_units - v_open - v_reserved, 0)
  end;
  return query select coalesce(v_pol.enabled, false), v_pol.min_units::text, v_pol.max_units::text,
                      greatest(v_pol.daily_units - v_day - v_waiting, 0)::text, v_liquid::text;
end $$;

create or replace function ops.stellar_withdrawal_room(p_route text default 'direct')
returns table(enabled boolean, min_units text, max_units text, daily_left text, liquidity_left text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_pol ops.stellar_withdrawal_policy;
  v_fund ops.stellar_funder_status;
  v_day numeric;
  v_open numeric;
  v_leaving numeric;
  v_liquid numeric;
begin
  select * into v_pol from ops.stellar_withdrawal_policy where id = 1;
  select * into v_fund from ops.stellar_funder_status where id = 1;
  select coalesce(sum(w.amount), 0) into v_day from ops.personal_withdrawals w where w.state <> 'FAILED' and w.created_at > now() - interval '24 hours';
  select coalesce(sum(w.amount), 0) into v_open from ops.personal_withdrawals w
   where w.route = coalesce(p_route, 'direct') and w.state in ('QUEUED', 'SIGNED', 'SUBMITTED', 'REVIEW');
  select coalesce(sum(c.units), 0) into v_leaving from ops.withdrawal_consolidations c
   where c.state in ('MOVING', 'REVIEW') and not (c.evidence ? 'swapTx' or c.evidence ? 'burnTx');
  v_liquid := case when v_fund.id is null or v_fund.checked_at < now() - make_interval(secs => v_pol.status_max_age_seconds) then 0
                   when coalesce(p_route, 'direct') = 'intents' then greatest(v_fund.route_usdc_units - v_pol.funder_reserve_units - v_open - v_leaving, 0)
                   else greatest(v_fund.usdc_units - v_pol.funder_reserve_units - v_open - v_leaving, 0) end;
  return query select coalesce(v_pol.enabled, false), v_pol.min_units::text, v_pol.max_units::text,
                      greatest(v_pol.daily_units - v_day, 0)::text, v_liquid::text;
end $$;

create function ops.consolidation_units(p_order ops.withdrawal_orders, p_from_source numeric)
returns numeric
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_room record;
  v_move record;
  v_short numeric;
  v_share numeric;
  v_units numeric;
begin
  if p_order.payout_rail is distinct from 'starknet_direct' then return null; end if;
  select * into v_room from ops.starknet_withdrawal_room();
  v_short := p_order.amount - v_room.liquidity_left::numeric;
  if v_short <= 0 then return 0; end if;
  select * into v_move from ops.consolidation_room();
  if not coalesce(v_move.enabled, false) or v_move.destination_network is distinct from p_order.network then return null; end if;
  if p_order.source_kind = 'PUBLIC' then
    select least(p_order.amount, r.liquidity_left::numeric) into v_share from ops.stellar_withdrawal_room('direct') r;
    if v_share < v_short then return null; end if;
  else
    v_share := coalesce(p_from_source, 0);
  end if;
  v_units := least(greatest(v_short, v_move.min_units::numeric), v_share);
  if v_units < v_move.min_units::numeric or v_units > v_move.max_units::numeric then return null; end if;
  return v_units;
end $$;

create function ops.queue_order_payout(p_order ops.withdrawal_orders)
returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id uuid := gen_random_uuid();
begin
  insert into ops.personal_withdrawals(withdrawal_id, client_ref, uid, source_account_id, destination, memo, route, target, amount, network, state,
    hold_ref, quote_pending, order_id)
  values (v_id, 'order-' || replace(p_order.order_id::text, '-', ''), p_order.uid, p_order.source_account_id, p_order.recipient,
    case when p_order.payout_rail = 'direct' then p_order.memo end, p_order.payout_rail,
    case when p_order.payout_rail = 'intents' then p_order.target || jsonb_build_object('recipient', p_order.recipient, 'network', p_order.network) end,
    p_order.amount, p_order.network, 'QUEUED', 'withdrawal_order:' || p_order.order_id, p_order.payout_rail = 'intents', p_order.order_id);
  update ops.withdrawal_orders set withdrawal_id = v_id, state = 'PAYING_OUT', updated_at = now() where order_id = p_order.order_id;
  return v_id;
end $$;

create or replace function ops.withdrawal_order_payout(p_order ops.withdrawal_orders)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_room record;
  v_src identity.personal_accounts;
  v_ledger bigint;
  v_avail numeric;
  v_share numeric;
  v_move numeric := 0;
  v_outcome text;
begin
  perform pg_advisory_xact_lock(hashtextextended(case when p_order.payout_rail = 'starknet_direct' then 'starknet_withdrawals' else 'stellar_withdrawals' end, 0));
  if p_order.payout_rail = 'starknet_direct' then
    select * into v_room from ops.starknet_withdrawal_room();
    select sum(s.amount) into v_share from ops.withdrawal_orders s
     where (s.parent_id = p_order.order_id or (s.order_id = p_order.order_id and s.execution = 'SAVINGS_ROUTED')) and s.source_network like 'stellar%';
    v_move := ops.consolidation_units(p_order, v_share);
  else
    select * into v_room from ops.stellar_withdrawal_room(p_order.payout_rail);
  end if;
  v_outcome := case
    when not v_room.enabled then 'UNAVAILABLE'
    when p_order.amount < v_room.min_units::numeric then 'BELOW_MINIMUM'
    when p_order.amount > v_room.max_units::numeric then 'ABOVE_MAXIMUM'
    when p_order.amount > v_room.daily_left::numeric or v_move is null then 'UNAVAILABLE'
    when v_move = 0 and p_order.amount > v_room.liquidity_left::numeric then 'UNAVAILABLE'
  end;
  if v_outcome is not null then return v_outcome; end if;
  select * into v_src from identity.personal_accounts pa
   where pa.id = p_order.source_account_id and pa.uid = p_order.uid and pa.status = 'ACTIVE' for update;
  if v_src.id is null or v_src.account_type <> 'PUBLIC' or v_src.ledger_ref is null or left(v_src.ledger_ref, 7) = 'wallet:'
     or v_src.asset <> 'USDC' or v_src.asset_decimals <> 6 then
    return 'SOURCE_UNSUPPORTED';
  end if;
  v_ledger := ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC');
  select b.posted - b.held into v_avail from ledger.balances b where b.account_id = v_ledger for update;
  if coalesce(v_avail, 0) < p_order.amount then return 'INSUFFICIENT_FUNDS'; end if;
  perform ledger.place_hold('withdrawal_order:' || p_order.order_id, v_ledger, p_order.amount, 'infinity'::timestamptz);
  if v_move > 0 then
    insert into ops.withdrawal_consolidations(order_id, units, source_network, destination_network)
    select p_order.order_id, v_move, r.source_network, r.destination_network from ops.consolidation_room() r;
    update ops.withdrawal_orders set state = 'PAYING_OUT', updated_at = now() where order_id = p_order.order_id;
    return 'OK';
  end if;
  perform ops.queue_order_payout(p_order);
  return 'OK';
end $$;

create function ops.consolidations_due(p_limit integer)
returns setof ops.withdrawal_consolidations
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from ops.withdrawal_consolidations where state = 'MOVING' order by created_at, id limit least(greatest(p_limit, 1), 50);
$$;

create function ops.consolidation_owner(p_id uuid)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.uid from ops.withdrawal_consolidations c join ops.withdrawal_orders o on o.order_id = c.order_id where c.id = p_id;
$$;

create function ops.advance_consolidation(p_id uuid, p_step text, p_hash text, p_next text, p_pending jsonb, p_evidence jsonb)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update ops.withdrawal_consolidations
     set step = p_next, pending = p_pending, evidence = evidence || coalesce(p_evidence, '{}'::jsonb),
         stepped_at = case when step = p_next then stepped_at else now() end
   where id = p_id and state = 'MOVING' and step = p_step and pending->>'hash' is not distinct from p_hash
     and p_next <> 'DONE' and (not evidence ? 'burnTx' or p_next in ('ATTEST', 'MINT'));
  return found;
end $$;

create function ops.settle_consolidation(p_id uuid, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.withdrawal_consolidations;
  v_order ops.withdrawal_orders;
  v_journal bigint;
begin
  if p_tx_hash is not null and p_tx_hash !~ '^0x[0-9a-f]{1,64}$' then return 'INVALID'; end if;
  perform 1 from ops.withdrawal_orders o join ops.withdrawal_consolidations c on c.order_id = o.order_id where c.id = p_id for update of o;
  select * into v_row from ops.withdrawal_consolidations where id = p_id for update;
  if v_row.id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'SETTLED' then return 'OK'; end if;
  if v_row.state <> 'MOVING' or v_row.step <> 'MINT' or not v_row.evidence ? 'burnTx' then return 'CONFLICT'; end if;
  select * into v_order from ops.withdrawal_orders where order_id = v_row.order_id;
  if v_order.state <> 'PAYING_OUT' or v_order.withdrawal_id is not null then return 'CONFLICT'; end if;
  v_journal := ledger.post_journal_internal('REAL', 'withdrawal_consolidation:' || p_id, 'NETWORK_CONSOLIDATION',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', v_row.units::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_settlement', 'USDC'), 'amount', (-v_row.units)::text, 'currency', 'USDC')),
    jsonb_build_object('transfer_id', p_id::text, 'burn_tx', v_row.evidence->>'burnTx', 'tx_hash', p_tx_hash, 'network', v_row.destination_network));
  update ops.withdrawal_consolidations set state = 'SETTLED', step = 'DONE', pending = null, journal_id = v_journal, settled_at = now(), stepped_at = now(),
         evidence = evidence || jsonb_strip_nulls(jsonb_build_object('mintTx', p_tx_hash))
   where id = p_id;
  perform ops.queue_order_payout(v_order);
  return 'OK';
end $$;

create function ops.stop_consolidation(p_id uuid, p_reason text, p_review boolean)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.withdrawal_consolidations;
  v_order ops.withdrawal_orders;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then raise exception 'invalid reason' using errcode = 'check_violation'; end if;
  perform 1 from ops.withdrawal_orders o join ops.withdrawal_consolidations c on c.order_id = o.order_id where c.id = p_id for update of o;
  select * into v_row from ops.withdrawal_consolidations where id = p_id for update;
  if v_row.id is null then return 'NOT_FOUND'; end if;
  if v_row.state <> 'MOVING' then return v_row.state; end if;
  if not p_review and (v_row.evidence ? 'burnTx' or v_row.pending is not null) then return 'CONFLICT'; end if;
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

create or replace function ops.withdrawal_order_json(o ops.withdrawal_orders)
returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('orderId', o.order_id, 'sourceKind', o.source_kind, 'sourceAccountId', o.source_account_id, 'providerId', o.provider_id,
    'execution', o.execution, 'sourceNetwork', o.source_network, 'amount', o.amount::text, 'network', o.network,
    'networkName', o.target->>'networkName', 'assetKey', o.target->>'key', 'symbol', o.target->>'symbol', 'decimals', (o.target->>'decimals')::int,
    'recipient', o.recipient, 'memo', o.memo, 'expectedOut', o.expected_out::text, 'minOut', o.min_out::text, 'custodyAddress', o.custody_address,
    'state', o.state, 'savingsOperationId', o.savings_operation_id, 'sourceTx', o.source_tx, 'destinationTx', o.destination_tx, 'received', o.received,
    'failure', o.failure, 'createdAt', o.created_at, 'sourceConfirmedAt', o.source_confirmed_at, 'completedAt', o.completed_at, 'updatedAt', o.updated_at,
    'move', (select jsonb_build_object('units', c.units::text, 'fromNetwork', c.source_network, 'toNetwork', c.destination_network, 'state', c.state,
        'sentTx', c.evidence->>'burnTx', 'arrivedTx', c.evidence->>'mintTx') from ops.withdrawal_consolidations c where c.order_id = o.order_id),
    'sources', case when o.execution = 'COMBINED' then
      (select jsonb_agg(ops.withdrawal_order_json(s) order by s.client_ref) from ops.withdrawal_orders s where s.parent_id = o.order_id) else '[]'::jsonb end);
$$;

create or replace function ops.open_withdrawal_order(p_order jsonb)
returns table(status text, withdrawal jsonb)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_new ops.withdrawal_orders;
  v_prior ops.withdrawal_orders;
  v_src identity.personal_accounts;
  v_room record;
  v_free numeric;
  v_op starknet.operations;
  v_outcome text;
begin
  if v_me is null then raise exception 'WITHDRAWAL_UNAUTHENTICATED'; end if;
  v_new := jsonb_populate_record(null::ops.withdrawal_orders, p_order);
  v_new.uid := v_me;
  perform pg_advisory_xact_lock(hashtextextended('withdrawal_order:' || v_me, 0));
  select * into v_prior from ops.withdrawal_orders w where w.uid = v_me and w.client_ref = v_new.client_ref;
  if v_prior.order_id is not null then
    return query select case when v_prior.source_kind = v_new.source_kind and v_prior.source_account_id = v_new.source_account_id
        and v_prior.provider_id is not distinct from v_new.provider_id and v_prior.execution = v_new.execution
        and v_prior.amount = v_new.amount and v_prior.network = v_new.network and v_prior.recipient = v_new.recipient
        and v_prior.memo is not distinct from v_new.memo and v_prior.target->>'key' = v_new.target->>'key'
      then 'OK' else 'CONFLICT' end, ops.withdrawal_order_json(v_prior);
    return;
  end if;
  select * into v_src from identity.personal_accounts pa
   where pa.id = v_new.source_account_id and pa.uid = v_me and pa.status <> 'ARCHIVED';
  v_outcome := case
    when v_src.id is null then 'SOURCE_NOT_FOUND'
    when v_src.account_type <> 'PUBLIC' or v_src.ledger_ref is null or left(v_src.ledger_ref, 7) = 'wallet:' then 'SOURCE_UNSUPPORTED'
    when v_src.status <> 'ACTIVE' then 'SOURCE_INACTIVE'
  end;
  if v_outcome is not null then return query select v_outcome, null::jsonb; return; end if;

  if v_new.execution = 'ACCOUNT_TRANSFER' then
    perform 1 from starknet.accounts a where a.id = v_new.starknet_account_id and a.owner_uid = v_me for update;
    select x.free_units into v_free from ops.drawable_starknet_accounts(v_me) x where x.account_id = v_new.starknet_account_id;
    if coalesce(v_free, 0) < v_new.amount then return query select 'INSUFFICIENT_FUNDS'::text, null::jsonb; return; end if;
    select * into v_op from starknet.operations o where o.id = v_new.starknet_operation_id and o.account_id = v_new.starknet_account_id;
    if v_op.id is null or v_op.operation_type <> 'PUBLIC_TRANSFER' or v_op.public_amount_units is distinct from v_new.amount
       or starknet.short_address(v_op.destination_address) is distinct from starknet.short_address(v_new.recipient) then return query select 'INVALID'::text, null::jsonb; return; end if;
    v_new.state := 'SOURCE_PENDING';
  else
    v_new.starknet_account_id := null;
    v_new.starknet_operation_id := null;
    v_new.state := 'AWAITING_AUTHORIZATION';
    if v_new.payout_rail is not null and v_new.execution = 'SAVINGS_ROUTED' then
      if v_new.payout_rail = 'starknet_direct' then select * into v_room from ops.starknet_withdrawal_room();
      else select * into v_room from ops.stellar_withdrawal_room(v_new.payout_rail); end if;
      v_outcome := case
        when not v_room.enabled then 'UNAVAILABLE'
        when v_new.amount < v_room.min_units::numeric then 'BELOW_MINIMUM'
        when v_new.amount > v_room.max_units::numeric then 'ABOVE_MAXIMUM'
        when v_new.amount > v_room.daily_left::numeric or (v_new.amount > v_room.liquidity_left::numeric
        and ops.consolidation_units(v_new, case when v_new.source_network like 'stellar%' then v_new.amount end) is null) then 'UNAVAILABLE'
      end;
      if v_outcome is not null then return query select v_outcome, null::jsonb; return; end if;
    end if;
  end if;

  insert into ops.withdrawal_orders(order_id, uid, client_ref, source_kind, source_account_id, provider_id, execution, payout_rail, source_network, amount,
    network, recipient, memo, target, custody_address, expected_out, min_out, quote_expires_at, state, starknet_account_id, starknet_operation_id)
  values (v_new.order_id, v_me, v_new.client_ref, v_new.source_kind, v_new.source_account_id, v_new.provider_id, v_new.execution, v_new.payout_rail,
    v_new.source_network, v_new.amount, v_new.network, v_new.recipient, v_new.memo, v_new.target, v_new.custody_address, v_new.expected_out,
    v_new.min_out, v_new.quote_expires_at, v_new.state, v_new.starknet_account_id, v_new.starknet_operation_id)
  returning * into v_new;

  if v_new.execution = 'LEDGER_PAYOUT' then
    v_outcome := ops.withdrawal_order_payout(v_new);
    if v_outcome <> 'OK' then
      delete from ops.withdrawal_orders where order_id = v_new.order_id;
      return query select v_outcome, null::jsonb; return;
    end if;
    select * into v_new from ops.withdrawal_orders where order_id = v_new.order_id;
  end if;
  return query select 'OK'::text, ops.withdrawal_order_json(v_new);
end $$;

create or replace function ops.open_combined_withdrawal(p_order jsonb, p_parts jsonb)
returns table(status text, withdrawal jsonb)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_new ops.withdrawal_orders;
  v_prior ops.withdrawal_orders;
  v_src identity.personal_accounts;
  v_room record;
  v_outcome text;
begin
  if v_me is null then raise exception 'WITHDRAWAL_UNAUTHENTICATED'; end if;
  v_new := jsonb_populate_record(null::ops.withdrawal_orders, p_order);
  perform pg_advisory_xact_lock(hashtextextended('withdrawal_order:' || v_me, 0));
  select * into v_prior from ops.withdrawal_orders w where w.uid = v_me and w.client_ref = v_new.client_ref;
  if v_prior.order_id is not null then
    return query select case when v_prior.execution = 'COMBINED' and v_prior.amount = v_new.amount and v_prior.network = v_new.network
        and v_prior.recipient = v_new.recipient and v_prior.memo is not distinct from v_new.memo and v_prior.target->>'key' = v_new.target->>'key'
      then 'OK' else 'CONFLICT' end, ops.withdrawal_order_json(v_prior);
    return;
  end if;
  if v_new.execution is distinct from 'COMBINED' or jsonb_typeof(p_parts) is distinct from 'array' or jsonb_array_length(p_parts) not between 2 and 6
     or exists (select 1 from jsonb_to_recordset(p_parts) as x(provider_id text, source_network text, amount numeric, custody_address text)
                 where x.provider_id is null or x.source_network is null or x.amount is null or x.amount <= 0 or x.amount <> trunc(x.amount) or x.custody_address is null)
     or (select sum(x.amount) from jsonb_to_recordset(p_parts) as x(amount numeric)) is distinct from v_new.amount
     or (select count(distinct x.provider_id) from jsonb_to_recordset(p_parts) as x(provider_id text)) <> jsonb_array_length(p_parts) then
    return query select 'INVALID'::text, null::jsonb; return;
  end if;
  select * into v_src from identity.personal_accounts pa
   where pa.id = v_new.source_account_id and pa.uid = v_me and pa.status <> 'ARCHIVED';
  if v_new.payout_rail = 'starknet_direct' then select * into v_room from ops.starknet_withdrawal_room();
  else select * into v_room from ops.stellar_withdrawal_room(v_new.payout_rail); end if;
  v_outcome := case
    when v_src.id is null then 'SOURCE_NOT_FOUND'
    when v_src.account_type <> 'PUBLIC' or v_src.ledger_ref is null or left(v_src.ledger_ref, 7) = 'wallet:' then 'SOURCE_UNSUPPORTED'
    when v_src.status <> 'ACTIVE' then 'SOURCE_INACTIVE'
    when not v_room.enabled then 'UNAVAILABLE'
    when v_new.amount < v_room.min_units::numeric then 'BELOW_MINIMUM'
    when v_new.amount > v_room.max_units::numeric then 'ABOVE_MAXIMUM'
    when v_new.amount > v_room.daily_left::numeric or (v_new.amount > v_room.liquidity_left::numeric
        and ops.consolidation_units(v_new, (select sum((x.part->>'amount')::numeric) from jsonb_array_elements(p_parts) as x(part) where x.part->>'source_network' like 'stellar%')) is null) then 'UNAVAILABLE'
  end;
  if v_outcome is not null then return query select v_outcome, null::jsonb; return; end if;
  insert into ops.withdrawal_orders(order_id, uid, client_ref, source_kind, source_account_id, execution, payout_rail, source_network, amount,
    network, recipient, memo, target, expected_out, min_out, quote_expires_at, state)
  values (v_new.order_id, v_me, v_new.client_ref, 'SAVINGS', v_new.source_account_id, 'COMBINED', v_new.payout_rail, v_new.source_network, v_new.amount,
    v_new.network, v_new.recipient, v_new.memo, v_new.target, v_new.expected_out, v_new.min_out, v_new.quote_expires_at, 'AWAITING_AUTHORIZATION')
  returning * into v_new;
  insert into ops.withdrawal_orders(order_id, parent_id, uid, client_ref, source_kind, source_account_id, provider_id, execution, payout_rail, source_network,
    amount, network, recipient, target, custody_address, expected_out, min_out, quote_expires_at, state)
  select gen_random_uuid(), v_new.order_id, v_me, v_new.client_ref || '-' || x.n, 'SAVINGS', v_new.source_account_id, x.part->>'provider_id', 'SAVINGS_ROUTED',
         v_new.payout_rail, x.part->>'source_network', (x.part->>'amount')::numeric, v_new.network, v_new.recipient, v_new.target, x.part->>'custody_address',
         (x.part->>'amount')::numeric, (x.part->>'amount')::numeric, v_new.quote_expires_at, 'AWAITING_AUTHORIZATION'
    from jsonb_array_elements(p_parts) with ordinality as x(part, n);
  return query select 'OK'::text, ops.withdrawal_order_json(v_new);
end $$;

revoke all on function ops.record_consolidation_status(text, text, text), ops.consolidation_room(), ops.consolidation_units(ops.withdrawal_orders, numeric),
  ops.queue_order_payout(ops.withdrawal_orders), ops.consolidations_due(integer), ops.consolidation_owner(uuid), ops.advance_consolidation(uuid, text, text, text, jsonb, jsonb),
  ops.settle_consolidation(uuid, text), ops.stop_consolidation(uuid, text, boolean) from public;
grant execute on function ops.consolidation_room() to obiba_app, obiba_worker;
grant execute on function ops.record_consolidation_status(text, text, text), ops.consolidations_due(integer), ops.consolidation_owner(uuid),
  ops.advance_consolidation(uuid, text, text, text, jsonb, jsonb), ops.settle_consolidation(uuid, text), ops.stop_consolidation(uuid, text, boolean) to obiba_worker;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'obiba_migrator') then
    alter table ops.consolidation_policy owner to obiba_migrator;
    alter table ops.consolidation_status owner to obiba_migrator;
    alter table ops.withdrawal_consolidations owner to obiba_migrator;
    grant execute on function ops.consolidation_room(), ops.consolidation_units(ops.withdrawal_orders, numeric),
      ops.queue_order_payout(ops.withdrawal_orders) to obiba_migrator;
  end if;
end $$;
