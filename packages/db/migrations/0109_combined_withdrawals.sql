alter table ops.withdrawal_orders
  add column parent_id uuid references ops.withdrawal_orders(order_id),
  drop constraint withdrawal_orders_execution_check,
  drop constraint withdrawal_orders_state_check,
  drop constraint withdrawal_orders_rail,
  drop constraint withdrawal_orders_provider;
alter table ops.withdrawal_orders
  add constraint withdrawal_orders_execution_check check (execution in ('ACCOUNT_TRANSFER', 'LEDGER_PAYOUT', 'SAVINGS_DIRECT', 'SAVINGS_ROUTED', 'COMBINED')),
  add constraint withdrawal_orders_state_check check (state in ('AWAITING_AUTHORIZATION', 'SOURCE_PENDING', 'COLLECTED', 'PAYING_OUT', 'COMPLETED', 'RETURNED', 'FAILED', 'EXPIRED', 'REVIEW')),
  add constraint withdrawal_orders_rail check ((execution in ('LEDGER_PAYOUT', 'SAVINGS_ROUTED', 'COMBINED')) = (payout_rail is not null)),
  add constraint withdrawal_orders_provider check ((source_kind = 'SAVINGS' and execution <> 'COMBINED') = (provider_id is not null)
    and (source_kind = 'SAVINGS') = (execution in ('SAVINGS_DIRECT', 'SAVINGS_ROUTED', 'COMBINED'))),
  add constraint withdrawal_orders_part check (parent_id is null or (execution = 'SAVINGS_ROUTED' and withdrawal_id is null and state not in ('PAYING_OUT', 'COMPLETED', 'RETURNED'))),
  add constraint withdrawal_orders_collected check (state <> 'COLLECTED' or (parent_id is not null and source_confirmed_at is not null and credit_journal_id is not null));
create unique index withdrawal_orders_parts on ops.withdrawal_orders(parent_id, provider_id) where parent_id is not null;

create or replace function ops.withdrawal_order_json(o ops.withdrawal_orders)
returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('orderId', o.order_id, 'sourceKind', o.source_kind, 'sourceAccountId', o.source_account_id, 'providerId', o.provider_id,
    'execution', o.execution, 'sourceNetwork', o.source_network, 'amount', o.amount::text, 'network', o.network,
    'networkName', o.target->>'networkName', 'assetKey', o.target->>'key', 'symbol', o.target->>'symbol', 'decimals', (o.target->>'decimals')::int,
    'recipient', o.recipient, 'memo', o.memo, 'expectedOut', o.expected_out::text, 'minOut', o.min_out::text, 'custodyAddress', o.custody_address,
    'state', o.state, 'savingsOperationId', o.savings_operation_id, 'sourceTx', o.source_tx, 'destinationTx', o.destination_tx, 'received', o.received,
    'failure', o.failure, 'createdAt', o.created_at, 'sourceConfirmedAt', o.source_confirmed_at, 'completedAt', o.completed_at, 'updatedAt', o.updated_at,
    'sources', case when o.execution = 'COMBINED' then
      (select jsonb_agg(ops.withdrawal_order_json(s) order by s.client_ref) from ops.withdrawal_orders s where s.parent_id = o.order_id) else '[]'::jsonb end);
$$;

create or replace function ops.my_withdrawal_orders(p_limit integer, p_order_id uuid default null)
returns setof jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select ops.withdrawal_order_json(o) from ops.withdrawal_orders o
   where o.uid = ops.current_uid() and case when p_order_id is null then o.parent_id is null else o.order_id = p_order_id end
   order by o.created_at desc limit least(greatest(p_limit, 1), 50);
$$;

create function ops.settle_combined_withdrawal(p_parent_id uuid)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_parent ops.withdrawal_orders;
  v_awaiting integer;
  v_moving integer;
  v_collected integer;
  v_expired integer;
  v_review integer;
  v_total integer;
  v_part uuid;
begin
  select * into v_parent from ops.withdrawal_orders where order_id = p_parent_id for update;
  if v_parent.execution is distinct from 'COMBINED' or v_parent.state not in ('AWAITING_AUTHORIZATION', 'SOURCE_PENDING') then return; end if;
  if exists (select 1 from ops.withdrawal_orders where parent_id = p_parent_id and state in ('FAILED', 'EXPIRED', 'REVIEW')) then
    update ops.withdrawal_orders set state = 'EXPIRED', failure = 'cancelled', updated_at = now()
     where order_id in (select order_id from ops.withdrawal_orders where parent_id = p_parent_id and state = 'AWAITING_AUTHORIZATION' for update skip locked);
    if found then return; end if;
  end if;
  select count(*) filter (where state = 'AWAITING_AUTHORIZATION'), count(*) filter (where state = 'SOURCE_PENDING'),
         count(*) filter (where state = 'COLLECTED'), count(*) filter (where state = 'EXPIRED'), count(*) filter (where state = 'REVIEW'), count(*)
    into v_awaiting, v_moving, v_collected, v_expired, v_review, v_total
    from ops.withdrawal_orders where parent_id = p_parent_id;
  if v_awaiting + v_moving > 0 then
    update ops.withdrawal_orders set state = case when v_awaiting > 0 then 'AWAITING_AUTHORIZATION' else 'SOURCE_PENDING' end, updated_at = now()
     where order_id = p_parent_id;
    return;
  end if;
  for v_part in select order_id from ops.withdrawal_orders where parent_id = p_parent_id and state = 'COLLECTED' loop
    perform ledger.close_hold('withdrawal_part:' || v_part, 'RELEASED');
  end loop;
  if v_collected = v_total then
    update ops.withdrawal_orders set state = 'SOURCE_PENDING', source_confirmed_at = now(), updated_at = now() where order_id = p_parent_id returning * into v_parent;
    if ops.withdrawal_order_payout(v_parent) <> 'OK' then
      update ops.withdrawal_orders set state = 'RETURNED', failure = 'route_unavailable', updated_at = now() where order_id = p_parent_id;
    end if;
    return;
  end if;
  update ops.withdrawal_orders set updated_at = now(),
    state = case when v_review > 0 then 'REVIEW' when v_collected > 0 then 'RETURNED' when v_expired = v_total then 'EXPIRED' else 'FAILED' end,
    failure = case when v_review > 0 then 'outcome_unknown' when v_expired = v_total then 'cancelled' else 'source_failed' end
   where order_id = p_parent_id;
end $$;

create function ops.settle_withdrawal_part()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform ops.settle_combined_withdrawal(new.parent_id);
  return null;
end $$;
create trigger settle_withdrawal_part after update of state on ops.withdrawal_orders
  for each row when (new.parent_id is not null and new.state is distinct from old.state) execute function ops.settle_withdrawal_part();

create function ops.open_combined_withdrawal(p_order jsonb, p_parts jsonb)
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
    when v_new.amount > v_room.daily_left::numeric or v_new.amount > v_room.liquidity_left::numeric then 'UNAVAILABLE'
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

create or replace function ops.confirm_withdrawal_source(p_order_id uuid, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_order ops.withdrawal_orders;
  v_src identity.personal_accounts;
  v_journal bigint;
  v_outcome text;
  v_block bigint;
  v_parent uuid;
begin
  if p_tx_hash is null or p_tx_hash !~ '^(0x[0-9a-f]{1,64}|[0-9a-f]{64})$' then return 'INVALID'; end if;
  select parent_id into v_parent from ops.withdrawal_orders where order_id = p_order_id;
  if v_parent is not null then perform 1 from ops.withdrawal_orders where order_id = v_parent for update; end if;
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
  if v_parent is not null then
    perform ledger.place_hold('withdrawal_part:' || p_order_id, ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC'), v_order.amount, 'infinity'::timestamptz);
    update ops.withdrawal_orders set state = 'COLLECTED', source_tx = p_tx_hash, source_confirmed_at = now(), credit_journal_id = v_journal, updated_at = now()
     where order_id = p_order_id;
    return 'COLLECTED';
  end if;
  update ops.withdrawal_orders set source_tx = p_tx_hash, source_confirmed_at = now(), credit_journal_id = v_journal, updated_at = now()
   where order_id = p_order_id returning * into v_order;
  v_outcome := ops.withdrawal_order_payout(v_order);
  if v_outcome <> 'OK' then
    update ops.withdrawal_orders set state = 'RETURNED', failure = 'route_unavailable', updated_at = now() where order_id = p_order_id;
    return 'RETURNED';
  end if;
  return 'PAYING_OUT';
end $$;

create or replace function ops.expire_withdrawal_orders()
returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_count integer;
begin
  update ops.withdrawal_orders set state = 'EXPIRED', failure = 'not_authorized', updated_at = now()
   where state = 'AWAITING_AUTHORIZATION' and execution <> 'COMBINED' and created_at < now() - interval '15 minutes';
  get diagnostics v_count = row_count;
  return v_count;
end $$;

create or replace function ops.cancel_withdrawal_order(p_order_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update ops.withdrawal_orders o set state = 'EXPIRED', failure = 'cancelled', updated_at = now()
   where (o.order_id = p_order_id or o.parent_id = p_order_id) and o.execution <> 'COMBINED' and o.uid = ops.current_uid() and (o.state = 'AWAITING_AUTHORIZATION'
     or (o.state = 'SOURCE_PENDING' and exists (select 1 from starknet.strk20_operations s
       where s.id = o.savings_operation_id and s.state = 'EXPIRED' and s.transaction_hash is null)));
  return case when found then 'OK' else 'CONFLICT' end;
end $$;

create or replace function bridge.complete_confidential_withdrawal(p_transfer_id uuid, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_state text;
begin
  if not exists (select 1 from ops.withdrawal_orders where order_id = p_transfer_id and relay_operation_id is not null) then
    return bridge.complete_account_withdrawal(p_transfer_id, p_tx_hash);
  end if;
  v_state := ops.confirm_withdrawal_source(p_transfer_id, p_tx_hash);
  return case when v_state in ('COMPLETED', 'COLLECTED', 'PAYING_OUT', 'RETURNED', 'FAILED', 'REVIEW') then 'OK' else v_state end;
end $$;

revoke all on function ops.settle_combined_withdrawal(uuid), ops.settle_withdrawal_part(), ops.open_combined_withdrawal(jsonb, jsonb) from public;
grant execute on function ops.open_combined_withdrawal(jsonb, jsonb) to obiba_app;
