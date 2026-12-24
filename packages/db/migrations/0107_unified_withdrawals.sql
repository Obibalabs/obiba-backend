alter table starknet.strk20_operations
  add column destination_address text check (destination_address ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  add constraint strk20_operations_destination check (destination_address is null or direction = 'WITHDRAW');

do $$
declare
  c record;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'starknet.strk20_authorizations'::regclass and contype = 'c'
       and pg_get_constraintdef(oid) like '%TRANSFER%' and pg_get_constraintdef(oid) like '%recipient_address IS NOT NULL%'
  loop
    execute format('alter table starknet.strk20_authorizations drop constraint %I', c.conname);
  end loop;
end $$;

alter table starknet.strk20_authorizations
  add constraint strk20_authorizations_recipient check (
    (direction = 'TRANSFER' and recipient_address is not null)
    or direction = 'WITHDRAW'
    or (direction = 'SHIELD' and recipient_address is null)
  );

create or replace function starknet.public_position(p_account uuid)
returns table(chain_units numeric, waiting_units numeric, public_units numeric)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with acct as (
    select a.id, a.public_balance_units, a.last_synced_block from starknet.accounts a where a.id = p_account
  ),
  unsynced as (
    select coalesce(sum(e.units), 0) as units
      from starknet.strk20_ledger_entries e join acct on acct.id = e.account_id
      join starknet.strk20_operations o on o.id = e.operation_id
     where e.entry_kind = 'PUBLIC_USDC' and e.settled_block > acct.last_synced_block
       and (o.direction <> 'SHIELD' or o.l2_confirmed_block is null)
  ),
  confirmed as (
    select coalesce(sum(case when o.direction = 'SHIELD' then o.amount_units else -o.amount_units end), 0) as units
      from starknet.strk20_operations o join acct on acct.id = o.account_id
     where o.l2_confirmed_block > acct.last_synced_block and o.destination_address is null
       and (o.direction = 'SHIELD' and o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED', 'RECONCILED')
         or o.direction = 'WITHDRAW' and o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED'))
  ),
  held as (
    select greatest(acct.public_balance_units + u.units - c.units, 0) as chain
      from acct cross join unsynced u cross join confirmed c
  ),
  waiting as (
    select coalesce(sum(b.posted), 0) as units
      from ledger.accounts la join ledger.balances b on b.account_id = la.id
     where la.domain = 'REAL' and la.currency = 'USDC' and la.ref = 'starknet-savings:' || p_account::text
  ),
  outgoing as (
    select coalesce(sum(s.units), 0) as units from starknet.savings_returns s
     where s.account_id = p_account and s.state = 'QUEUED'
  )
  select h.chain, greatest(least(h.chain, w.units) - r.units, 0), h.chain - least(h.chain, w.units)
    from held h cross join waiting w cross join outgoing r
$$;

create or replace function starknet.deposit_is_own_savings(p_account uuid, p_tx_hash text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from starknet.strk20_operations o
    where o.account_id = p_account and o.direction = 'WITHDRAW' and o.destination_address is null and o.transaction_hash = p_tx_hash);
$$;

create table ops.withdrawal_orders (
  order_id uuid primary key,
  uid text not null,
  client_ref text not null check (client_ref ~ '^[A-Za-z0-9_-]{16,64}$'),
  source_kind text not null check (source_kind in ('PUBLIC', 'SAVINGS')),
  source_account_id uuid not null references identity.personal_accounts(id),
  provider_id text check (provider_id ~ '^[a-z0-9-]{2,40}$'),
  execution text not null check (execution in ('ACCOUNT_TRANSFER', 'LEDGER_PAYOUT', 'SAVINGS_DIRECT', 'SAVINGS_ROUTED')),
  payout_rail text check (payout_rail in ('starknet_direct', 'direct', 'intents')),
  source_network text not null check (ops.is_valid_payout_network(source_network)),
  amount numeric(39, 0) not null check (amount > 0),
  network text not null check (ops.is_valid_payout_network(network)),
  recipient text not null,
  memo text check (octet_length(memo) between 1 and 28 and memo !~ '[\r\n]'),
  target jsonb not null,
  custody_address text,
  expected_out numeric(60, 0) not null check (expected_out > 0),
  min_out numeric(60, 0) not null check (min_out > 0 and min_out <= expected_out),
  quote_expires_at timestamptz,
  state text not null check (state in ('AWAITING_AUTHORIZATION', 'SOURCE_PENDING', 'PAYING_OUT', 'COMPLETED', 'RETURNED', 'FAILED', 'EXPIRED', 'REVIEW')),
  starknet_account_id uuid references starknet.accounts(id),
  starknet_operation_id uuid unique references starknet.operations(id),
  savings_operation_id uuid unique references starknet.strk20_operations(id),
  relay_operation_id text unique,
  withdrawal_id uuid unique references ops.personal_withdrawals(withdrawal_id),
  credit_journal_id bigint references ledger.journals(id),
  source_tx text,
  destination_tx text,
  received text,
  failure text check (failure ~ '^[a-z_]{2,48}$'),
  created_at timestamptz not null default now(),
  source_confirmed_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (uid, client_ref),
  constraint withdrawal_orders_recipient check (ops.is_valid_payout_destination(network, recipient)),
  constraint withdrawal_orders_rail check ((execution in ('LEDGER_PAYOUT', 'SAVINGS_ROUTED')) = (payout_rail is not null)),
  constraint withdrawal_orders_provider check ((source_kind = 'SAVINGS') = (provider_id is not null)
    and (source_kind = 'SAVINGS') = (execution in ('SAVINGS_DIRECT', 'SAVINGS_ROUTED'))),
  constraint withdrawal_orders_custody check ((execution = 'SAVINGS_ROUTED') = (custody_address is not null)),
  constraint withdrawal_orders_done check (state <> 'COMPLETED' or (completed_at is not null and destination_tx is not null))
);
create index withdrawal_orders_mine on ops.withdrawal_orders(uid, created_at desc);
create index withdrawal_orders_open on ops.withdrawal_orders(updated_at) where state in ('AWAITING_AUTHORIZATION', 'SOURCE_PENDING');
create index withdrawal_orders_account_open on ops.withdrawal_orders(starknet_account_id)
  where execution = 'ACCOUNT_TRANSFER' and state in ('SOURCE_PENDING', 'REVIEW');
alter table ops.withdrawal_orders enable row level security;
create policy app_own on ops.withdrawal_orders for select to obiba_app using (uid = ops.current_uid());
create policy ops_read on ops.withdrawal_orders for select to obiba_ops using (true);
grant select on ops.withdrawal_orders to obiba_app, obiba_ops;

alter table ops.personal_withdrawals add column order_id uuid unique references ops.withdrawal_orders(order_id);
alter table ops.personal_withdrawals drop constraint personal_withdrawals_dest_valid;
alter table ops.personal_withdrawals add constraint personal_withdrawals_dest_valid check (
  (route = 'direct' and destination ~ '^G[A-Z2-7]{55}$')
  or (route = 'starknet_direct' and destination ~ '^0x[0-9a-f]{64}$' and destination <> '0x0000000000000000000000000000000000000000000000000000000000000000')
  or (route = 'intents' and (
    (quote_pending = false and destination ~ '^G[A-Z2-7]{55}$' and target is not null and memo_id is not null and memo is null)
    or (quote_pending = true and (payroll_payout_id is not null or order_id is not null) and target is not null and memo is null
        and ops.is_valid_payout_destination(network, destination))
  ))
);

create or replace function ops.drawable_starknet_accounts(p_uid text)
returns table(account_id uuid, balance_units numeric, open_units numeric, free_units numeric)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.id,
         p.public_units,
         coalesce(o.open_units, 0) + coalesce(w.open_units, 0),
         greatest(p.public_units - coalesce(o.open_units, 0) - coalesce(w.open_units, 0), 0)
    from starknet.accounts a
    cross join lateral starknet.public_position(a.id) p
    left join lateral (
      select sum(d.units) as open_units from ops.network_draws d
       where d.starknet_account_id = a.id and d.state in ('AUTHORIZED', 'SUBMITTED', 'REVIEW')
    ) o on true
    left join lateral (
      select sum(x.amount) as open_units from ops.withdrawal_orders x
       where x.starknet_account_id = a.id and x.execution = 'ACCOUNT_TRANSFER' and x.state in ('SOURCE_PENDING', 'REVIEW')
    ) w on true
   where a.owner_uid = p_uid
     and a.account_class = 'PERSONAL'
     and a.business_id is null
     and a.status = 'ACTIVE'
     and a.gateway_admitted
     and not a.frozen
     and a.passkey_enabled
     and a.passkey_x is not null
     and a.passkey_y is not null;
$$;

create or replace function ops.starknet_withdrawal_room()
returns table(enabled boolean, min_units text, max_units text, daily_left text, liquidity_left text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_pol ops.starknet_withdrawal_policy;
  v_fund ops.starknet_funder_status;
  v_day numeric;
  v_open numeric;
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
  v_liquid := case
    when v_fund.id is null or v_fund.checked_at < now() - make_interval(secs => v_pol.status_max_age_seconds) then 0
    else greatest(v_fund.usdc_units - v_pol.funder_reserve_units - v_open, 0)
  end;
  return query select coalesce(v_pol.enabled, false), v_pol.min_units::text, v_pol.max_units::text,
                      greatest(v_pol.daily_units - v_day, 0)::text, v_liquid::text;
end $$;

create function ops.claim_starknet_withdrawal(p_withdrawal_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update ops.personal_withdrawals set state = 'SIGNED', updated_at = now()
   where withdrawal_id = p_withdrawal_id and route = 'starknet_direct' and state = 'QUEUED' and tx_hash is null;
  return case when found then 'OK' else 'CONFLICT' end;
end $$;

create function ops.release_starknet_withdrawal_claim(p_withdrawal_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update ops.personal_withdrawals set state = 'QUEUED', updated_at = now()
   where withdrawal_id = p_withdrawal_id and route = 'starknet_direct' and state = 'SIGNED' and tx_hash is null;
  return case when found then 'OK' else 'CONFLICT' end;
end $$;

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
  update ops.personal_withdrawals
     set state = 'SUBMITTED', tx_hash = v_hash, submitted_at = now(), updated_at = now()
   where withdrawal_id = p_withdrawal_id;
  return 'OK';
end $$;

create function ops.stale_starknet_claims()
returns setof uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select withdrawal_id from ops.personal_withdrawals
   where route = 'starknet_direct' and state = 'SIGNED' and tx_hash is null and updated_at < now() - interval '3 minutes';
$$;

create function ops.withdrawal_order_json(o ops.withdrawal_orders)
returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('orderId', o.order_id, 'sourceKind', o.source_kind, 'sourceAccountId', o.source_account_id, 'providerId', o.provider_id,
    'execution', o.execution, 'sourceNetwork', o.source_network, 'amount', o.amount::text, 'network', o.network,
    'networkName', o.target->>'networkName', 'assetKey', o.target->>'key', 'symbol', o.target->>'symbol', 'decimals', (o.target->>'decimals')::int,
    'recipient', o.recipient, 'memo', o.memo, 'expectedOut', o.expected_out::text, 'minOut', o.min_out::text, 'custodyAddress', o.custody_address,
    'state', o.state, 'savingsOperationId', o.savings_operation_id, 'sourceTx', o.source_tx, 'destinationTx', o.destination_tx, 'received', o.received,
    'failure', o.failure, 'createdAt', o.created_at, 'sourceConfirmedAt', o.source_confirmed_at, 'completedAt', o.completed_at, 'updatedAt', o.updated_at);
$$;

create function ops.withdrawal_order_payout(p_order ops.withdrawal_orders)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_room record;
  v_src identity.personal_accounts;
  v_ledger bigint;
  v_avail numeric;
  v_id uuid := gen_random_uuid();
  v_outcome text;
begin
  perform pg_advisory_xact_lock(hashtextextended(case when p_order.payout_rail = 'starknet_direct' then 'starknet_withdrawals' else 'stellar_withdrawals' end, 0));
  if p_order.payout_rail = 'starknet_direct' then
    select * into v_room from ops.starknet_withdrawal_room();
  else
    select * into v_room from ops.stellar_withdrawal_room(p_order.payout_rail);
  end if;
  v_outcome := case
    when not v_room.enabled then 'UNAVAILABLE'
    when p_order.amount < v_room.min_units::numeric then 'BELOW_MINIMUM'
    when p_order.amount > v_room.max_units::numeric then 'ABOVE_MAXIMUM'
    when p_order.amount > v_room.daily_left::numeric or p_order.amount > v_room.liquidity_left::numeric then 'UNAVAILABLE'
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
  insert into ops.personal_withdrawals(withdrawal_id, client_ref, uid, source_account_id, destination, memo, route, target, amount, network, state,
    hold_ref, quote_pending, order_id)
  values (v_id, 'order-' || replace(p_order.order_id::text, '-', ''), p_order.uid, v_src.id, p_order.recipient,
    case when p_order.payout_rail = 'direct' then p_order.memo end, p_order.payout_rail,
    case when p_order.payout_rail = 'intents' then p_order.target || jsonb_build_object('recipient', p_order.recipient, 'network', p_order.network) end,
    p_order.amount, p_order.network, 'QUEUED', 'withdrawal_order:' || p_order.order_id, p_order.payout_rail = 'intents', p_order.order_id);
  update ops.withdrawal_orders set withdrawal_id = v_id, state = 'PAYING_OUT', updated_at = now() where order_id = p_order.order_id;
  return 'OK';
end $$;

create function ops.open_withdrawal_order(p_order jsonb)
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
        when v_new.amount > v_room.daily_left::numeric or v_new.amount > v_room.liquidity_left::numeric then 'UNAVAILABLE'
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

create function ops.my_withdrawal_orders(p_limit integer, p_order_id uuid default null)
returns setof jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select ops.withdrawal_order_json(o) from ops.withdrawal_orders o
   where o.uid = ops.current_uid() and (p_order_id is null or o.order_id = p_order_id)
   order by o.created_at desc limit least(greatest(p_limit, 1), 50);
$$;

create function ops.bind_withdrawal_savings_operation(p_order_id uuid, p_operation_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_order ops.withdrawal_orders;
  v_op starknet.strk20_operations;
  v_owner starknet.accounts;
  v_target text;
begin
  select * into v_order from ops.withdrawal_orders where order_id = p_order_id and uid = ops.current_uid() for update;
  if v_order.order_id is null then return 'NOT_FOUND'; end if;
  if v_order.savings_operation_id = p_operation_id then return 'OK'; end if;
  if v_order.state <> 'AWAITING_AUTHORIZATION' or v_order.savings_operation_id is not null or v_order.relay_operation_id is not null then return 'CONFLICT'; end if;
  select * into v_op from starknet.strk20_operations where id = p_operation_id;
  select * into v_owner from starknet.accounts where id = v_op.account_id and owner_uid = v_order.uid;
  v_target := starknet.short_address(case when v_order.execution = 'SAVINGS_ROUTED' then v_order.custody_address else v_order.recipient end);
  if v_op.id is null or v_owner.id is null or v_op.direction <> 'WITHDRAW' or v_op.amount_units <> v_order.amount
     or coalesce(v_op.destination_address, starknet.short_address(v_owner.smart_account_address)) <> v_target then
    return 'MISMATCH';
  end if;
  update ops.withdrawal_orders set savings_operation_id = p_operation_id, state = 'SOURCE_PENDING', updated_at = now() where order_id = p_order_id;
  return 'OK';
end $$;

create function starknet.short_address(p_address text)
returns text
language sql immutable as $$
  select '0x' || coalesce(nullif(ltrim(substr(lower(p_address), 3), '0'), ''), '0');
$$;

create function ops.bind_withdrawal_relay(p_order_id uuid, p_relay_operation_id text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_order ops.withdrawal_orders;
begin
  if p_relay_operation_id is null or p_relay_operation_id !~ '^[A-Za-z0-9:_-]{8,128}$' then return 'INVALID'; end if;
  select * into v_order from ops.withdrawal_orders where order_id = p_order_id and uid = ops.current_uid() for update;
  if v_order.order_id is null then return 'NOT_FOUND'; end if;
  if v_order.relay_operation_id = p_relay_operation_id then return 'OK'; end if;
  if v_order.state <> 'AWAITING_AUTHORIZATION' or v_order.savings_operation_id is not null or v_order.relay_operation_id is not null
     or v_order.source_kind <> 'SAVINGS' then return 'CONFLICT'; end if;
  update ops.withdrawal_orders set relay_operation_id = p_relay_operation_id, state = 'SOURCE_PENDING', updated_at = now() where order_id = p_order_id;
  return 'OK';
end $$;

create function ops.cancel_withdrawal_order(p_order_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update ops.withdrawal_orders o set state = 'EXPIRED', failure = 'cancelled', updated_at = now()
   where o.order_id = p_order_id and o.uid = ops.current_uid() and (o.state = 'AWAITING_AUTHORIZATION'
     or (o.state = 'SOURCE_PENDING' and exists (select 1 from starknet.strk20_operations s
       where s.id = o.savings_operation_id and s.state = 'EXPIRED' and s.transaction_hash is null)));
  return case when found then 'OK' else 'CONFLICT' end;
end $$;

create function ops.withdrawal_sources_due(p_limit integer)
returns table(order_id uuid, uid text, execution text, source_network text, amount text, payer text, recipient text, status text, tx_hash text, error_code text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.order_id, o.uid, o.execution, o.source_network, o.amount::text,
         case when o.execution = 'ACCOUNT_TRANSFER' then a.smart_account_address end,
         case when o.execution = 'SAVINGS_ROUTED' then o.custody_address else o.recipient end,
         case when o.execution = 'ACCOUNT_TRANSFER' then
                case p.status when 'CONFIRMED' then 'CONFIRMED' when 'REVERTED' then 'FAILED' when 'RECOVERY_REQUIRED' then 'REVIEW' else 'PENDING' end
              else case when s.state in ('REVERTED', 'EXPIRED', 'SUPERSEDED') then 'FAILED'
                        when s.state = 'RECONCILED' or s.l2_confirmed_at is not null then 'CONFIRMED' else 'PENDING' end end,
         coalesce(p.tx_hash, s.transaction_hash), p.error_code
    from ops.withdrawal_orders o
    left join starknet.operations p on p.id = o.starknet_operation_id
    left join starknet.accounts a on a.id = o.starknet_account_id
    left join starknet.strk20_operations s on s.id = o.savings_operation_id
   where o.state = 'SOURCE_PENDING' and (o.starknet_operation_id is not null or o.savings_operation_id is not null)
   order by o.updated_at limit least(greatest(p_limit, 1), 50);
$$;

create function ops.touch_withdrawal_order(p_order_id uuid, p_source_tx text)
returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  update ops.withdrawal_orders set source_tx = coalesce(p_source_tx, source_tx), updated_at = now()
   where order_id = p_order_id and state = 'SOURCE_PENDING';
$$;

create function ops.withdrawal_order_email(p_order ops.withdrawal_orders, p_kind text)
returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', p_order.uid, 'kind', p_kind, 'ref', null,
    'dedupe', 'withdrawal:' || p_order.order_id || ':' || split_part(p_kind, '_', 2),
    'data', jsonb_build_object('withdrawalId', p_order.order_id, 'units', p_order.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', left((p_order.target->>'symbol') || ' on ' || (p_order.target->>'networkName'), 60),
      'recipient', p_order.recipient, 'received', p_order.received,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
$$;

create function ops.confirm_withdrawal_source(p_order_id uuid, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_order ops.withdrawal_orders;
  v_src identity.personal_accounts;
  v_journal bigint;
  v_outcome text;
  v_block bigint;
begin
  if p_tx_hash is null or p_tx_hash !~ '^(0x[0-9a-f]{1,64}|[0-9a-f]{64})$' then return 'INVALID'; end if;
  select * into v_order from ops.withdrawal_orders where order_id = p_order_id for update;
  if v_order.order_id is null then return 'NOT_FOUND'; end if;
  if v_order.state <> 'SOURCE_PENDING' then
    return case when v_order.source_tx = p_tx_hash and v_order.source_confirmed_at is not null then v_order.state else 'CONFLICT' end;
  end if;
  if exists (select 1 from ops.withdrawal_orders o where o.source_tx = p_tx_hash and o.order_id <> p_order_id and o.source_confirmed_at is not null) then
    return 'CONFLICT';
  end if;

  if v_order.execution = 'ACCOUNT_TRANSFER' then
    perform ledger.move_starknet_funds(v_order.starknet_account_id, 'withdrawal_order_source:' || p_order_id, 'STARKNET_WITHDRAWAL',
      array['starknet:' || v_order.starknet_account_id], 'external:starknet', v_order.amount,
      jsonb_build_object('transfer_id', p_order_id::text, 'tx_hash', p_tx_hash, 'network', v_order.source_network,
        'counterparty_label', 'Starknet ' || left(v_order.recipient, 6) || '…' || right(v_order.recipient, 4)));
    select block_number into v_block from starknet.operations where id = v_order.starknet_operation_id;
    update starknet.accounts set public_balance_units = greatest(public_balance_units - v_order.amount, 0), updated_at = now()
     where id = v_order.starknet_account_id and last_synced_block < coalesce(v_block, last_synced_block + 1);
  end if;

  if v_order.execution in ('ACCOUNT_TRANSFER', 'SAVINGS_DIRECT') then
    update ops.withdrawal_orders set state = 'COMPLETED', source_tx = p_tx_hash, destination_tx = p_tx_hash, failure = null,
      received = trim_scale(amount / 1000000)::text, source_confirmed_at = now(), completed_at = now(), updated_at = now()
     where order_id = p_order_id returning * into v_order;
    perform ops.withdrawal_order_email(v_order, 'WITHDRAWAL_COMPLETED');
    return 'COMPLETED';
  end if;

  select * into v_src from identity.personal_accounts where id = v_order.source_account_id;
  v_journal := ledger.post_journal_internal('REAL', 'withdrawal_order_source:' || p_order_id, 'PERSONAL_MOVE_FROM_PRIVATE',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING',
        case when v_order.source_network like 'starknet%' then 'starknet_settlement' else 'stellar_settlement' end, 'USDC'),
        'amount', (-v_order.amount)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC'), 'amount', v_order.amount::text, 'currency', 'USDC')),
    jsonb_build_object('transfer_id', p_order_id::text, 'tx_hash', p_tx_hash, 'network', v_order.source_network, 'to_account', v_src.label));
  update ops.withdrawal_orders set source_tx = p_tx_hash, source_confirmed_at = now(), credit_journal_id = v_journal, updated_at = now()
   where order_id = p_order_id returning * into v_order;
  v_outcome := ops.withdrawal_order_payout(v_order);
  if v_outcome <> 'OK' then
    update ops.withdrawal_orders set state = 'RETURNED', failure = 'route_unavailable', updated_at = now() where order_id = p_order_id;
    return 'RETURNED';
  end if;
  return 'PAYING_OUT';
end $$;

create function ops.fail_withdrawal_source(p_order_id uuid, p_reason text, p_review boolean default false)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then raise exception 'invalid reason' using errcode = 'check_violation'; end if;
  update ops.withdrawal_orders set state = case when p_review then 'REVIEW' else 'FAILED' end, failure = p_reason, updated_at = now()
   where order_id = p_order_id and state = 'SOURCE_PENDING' and source_confirmed_at is null;
  return case when found then 'OK' else 'CONFLICT' end;
end $$;

create function ops.expire_withdrawal_orders()
returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_count integer;
begin
  update ops.withdrawal_orders set state = 'EXPIRED', failure = 'not_authorized', updated_at = now()
   where state = 'AWAITING_AUTHORIZATION' and created_at < now() - interval '15 minutes';
  get diagnostics v_count = row_count;
  return v_count;
end $$;

create function ops.sync_withdrawal_order()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.order_id is null then return null; end if;
  update ops.withdrawal_orders o set
    state = case
      when new.state = 'COMPLETED' and coalesce(new.destination_tx, new.tx_hash) is not null then 'COMPLETED'
      when new.state in ('COMPLETED', 'REVIEW') then 'REVIEW'
      when new.state = 'FAILED' then case when o.source_kind = 'SAVINGS' or new.failure = 'refunded' then 'RETURNED' else 'FAILED' end
      else 'PAYING_OUT' end,
    source_tx = case when o.source_kind = 'PUBLIC' then coalesce(new.tx_hash, o.source_tx) else o.source_tx end,
    source_confirmed_at = case when o.source_kind = 'PUBLIC' and new.state in ('ROUTING', 'COMPLETED') then coalesce(o.source_confirmed_at, now()) else o.source_confirmed_at end,
    destination_tx = case when new.state = 'COMPLETED' then coalesce(new.destination_tx, new.tx_hash) else o.destination_tx end,
    received = case when new.state = 'COMPLETED' then coalesce(new.received, trim_scale(new.amount / 1000000)::text) else o.received end,
    failure = case when new.state in ('FAILED', 'REVIEW') then coalesce(new.failure, 'unknown') end,
    completed_at = case when new.state = 'COMPLETED' then coalesce(o.completed_at, now()) else o.completed_at end,
    updated_at = now()
   where o.order_id = new.order_id;
  return null;
end $$;
create trigger sync_withdrawal_order after update of state, tx_hash, destination_tx, received, failure on ops.personal_withdrawals
  for each row when (new.order_id is not null) execute function ops.sync_withdrawal_order();

create function ops.withdrawal_order_quotes_due(p_limit integer)
returns table(withdrawal_id uuid, order_id uuid, uid text, amount text, network text, recipient text, target jsonb, min_out text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select w.withdrawal_id, o.order_id, o.uid, o.amount::text, o.network, o.recipient, o.target, o.min_out::text
    from ops.personal_withdrawals w join ops.withdrawal_orders o on o.order_id = w.order_id
   where w.route = 'intents' and w.quote_pending and w.state = 'QUEUED'
   order by w.created_at limit least(greatest(p_limit, 1), 50);
$$;

create function ops.attach_withdrawal_order_quote(p_withdrawal_id uuid, p_deposit_address text, p_memo_id text, p_target jsonb)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_order ops.withdrawal_orders;
begin
  if p_deposit_address is null or p_deposit_address !~ '^G[A-Z2-7]{55}$' or p_memo_id is null or p_memo_id !~ '^[0-9]{1,20}$'
     or p_target is null or coalesce(p_target->>'minAmountOut', '') !~ '^[1-9][0-9]{0,59}$' then return 'INVALID'; end if;
  select * into v_row from ops.personal_withdrawals where withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null or v_row.order_id is null then return 'NOT_FOUND'; end if;
  if not v_row.quote_pending or v_row.state <> 'QUEUED' or v_row.route <> 'intents' then return 'CONFLICT'; end if;
  select * into v_order from ops.withdrawal_orders where order_id = v_row.order_id;
  if p_target->>'recipient' is distinct from v_order.recipient or p_target->>'assetId' is distinct from v_order.target->>'assetId' then return 'MISMATCH'; end if;
  if (p_target->>'minAmountOut')::numeric < v_order.min_out then return 'PRICE_MOVED'; end if;
  update ops.personal_withdrawals set destination = p_deposit_address, memo_id = p_memo_id, target = p_target, quote_pending = false, updated_at = now()
   where withdrawal_id = p_withdrawal_id;
  return 'OK';
end $$;

create or replace function ops.fail_stellar_withdrawal(p_withdrawal_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_p ops.payroll_payouts;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then raise exception 'invalid reason' using errcode = 'check_violation'; end if;
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'FAILED' then return 'OK'; end if;
  if v_row.state not in ('QUEUED', 'SIGNED', 'SUBMITTED', 'REVIEW') or v_row.journal_id is not null then return v_row.state; end if;
  if v_row.payroll_payout_id is not null then
    update ops.personal_withdrawals set state = 'FAILED', failure = p_reason, envelope = null, updated_at = now() where withdrawal_id = p_withdrawal_id;
    select * into v_p from ops.payroll_payouts where payout_id = v_row.payroll_payout_id for update;
    if v_p.status = 'SENDING' then perform ops.payroll_refund(v_p, 'FAILED', p_reason); end if;
    return 'OK';
  end if;
  perform ledger.close_hold(v_row.hold_ref, 'RELEASED');
  update ops.personal_withdrawals set state = 'FAILED', failure = p_reason, envelope = null, updated_at = now() where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_FAILED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':FAILED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', coalesce(left((v_row.target->>'symbol') || ' on ' || (v_row.target->>'networkName'), 60), case when v_row.route = 'starknet_direct' then 'Starknet' else 'Stellar' end), 'recipient', coalesce(v_row.target->>'recipient', v_row.destination), 'received', null, 'refunded', true,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

create or replace function ops.my_personal_withdrawals(p_limit integer)
returns setof jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select ops.withdrawal_json(w) from ops.personal_withdrawals w
   where w.uid = ops.current_uid() and w.order_id is null order by w.created_at desc limit least(greatest(p_limit, 1), 50);
$$;

create or replace function bridge.open_confidential_withdrawals(p_limit integer)
returns table(transfer_id uuid, uid text, relay_operation_id text, status text, updated_at bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from (
    select t.id, t.uid, t.relay_operation_id, t.status, extract(epoch from t.updated_at)::bigint as at
      from ops.personal_account_transfers t
     where t.execution_method = 'CONFIDENTIAL_WITHDRAWAL' and t.direction = 'CONFIDENTIAL_TO_PUBLIC'
       and t.status in ('PENDING', 'PROCESSING') and t.relay_operation_id is not null
    union all
    select o.order_id, o.uid, o.relay_operation_id, 'PROCESSING', extract(epoch from o.updated_at)::bigint
      from ops.withdrawal_orders o where o.state = 'SOURCE_PENDING' and o.relay_operation_id is not null
  ) x order by x.at limit greatest(least(coalesce(p_limit, 20), 100), 1);
$$;

alter function bridge.complete_confidential_withdrawal(uuid, text) rename to complete_account_withdrawal;
alter function bridge.fail_confidential_withdrawal(uuid, text, text) rename to fail_account_withdrawal;
revoke all on function bridge.complete_account_withdrawal(uuid, text), bridge.fail_account_withdrawal(uuid, text, text) from public, obiba_confidential_bridge;

create function bridge.complete_confidential_withdrawal(p_transfer_id uuid, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_state text;
begin
  if not exists (select 1 from ops.withdrawal_orders where order_id = p_transfer_id and relay_operation_id is not null) then
    return bridge.complete_account_withdrawal(p_transfer_id, p_tx_hash);
  end if;
  v_state := ops.confirm_withdrawal_source(p_transfer_id, p_tx_hash);
  return case when v_state in ('COMPLETED', 'PAYING_OUT', 'RETURNED', 'FAILED', 'REVIEW') then 'OK' else v_state end;
end $$;

create function bridge.fail_confidential_withdrawal(p_transfer_id uuid, p_reason text, p_message text default null)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not exists (select 1 from ops.withdrawal_orders where order_id = p_transfer_id and relay_operation_id is not null) then
    return bridge.fail_account_withdrawal(p_transfer_id, p_reason, p_message);
  end if;
  return ops.fail_withdrawal_source(p_transfer_id, p_reason);
end $$;

revoke all on function
  ops.claim_starknet_withdrawal(uuid), ops.release_starknet_withdrawal_claim(uuid), ops.stale_starknet_claims(),
  ops.withdrawal_order_json(ops.withdrawal_orders), ops.withdrawal_order_payout(ops.withdrawal_orders), ops.open_withdrawal_order(jsonb),
  ops.my_withdrawal_orders(integer, uuid), ops.bind_withdrawal_savings_operation(uuid, uuid), ops.bind_withdrawal_relay(uuid, text),
  ops.cancel_withdrawal_order(uuid), ops.withdrawal_sources_due(integer), ops.touch_withdrawal_order(uuid, text),
  ops.withdrawal_order_email(ops.withdrawal_orders, text), ops.confirm_withdrawal_source(uuid, text),
  ops.fail_withdrawal_source(uuid, text, boolean), ops.expire_withdrawal_orders(), ops.sync_withdrawal_order(),
  ops.withdrawal_order_quotes_due(integer), ops.attach_withdrawal_order_quote(uuid, text, text, jsonb),
  bridge.complete_confidential_withdrawal(uuid, text), bridge.fail_confidential_withdrawal(uuid, text, text)
  from public;
grant execute on function ops.open_withdrawal_order(jsonb), ops.my_withdrawal_orders(integer, uuid),
  ops.bind_withdrawal_savings_operation(uuid, uuid), ops.bind_withdrawal_relay(uuid, text), ops.cancel_withdrawal_order(uuid) to obiba_app;
grant execute on function ops.claim_starknet_withdrawal(uuid), ops.release_starknet_withdrawal_claim(uuid), ops.stale_starknet_claims(),
  ops.withdrawal_sources_due(integer), ops.touch_withdrawal_order(uuid, text), ops.confirm_withdrawal_source(uuid, text),
  ops.fail_withdrawal_source(uuid, text, boolean), ops.expire_withdrawal_orders(), ops.withdrawal_order_quotes_due(integer),
  ops.attach_withdrawal_order_quote(uuid, text, text, jsonb) to obiba_worker;
grant execute on function bridge.complete_confidential_withdrawal(uuid, text), bridge.fail_confidential_withdrawal(uuid, text, text) to obiba_confidential_bridge;
