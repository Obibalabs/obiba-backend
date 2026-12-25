create function ops.observe_route_inbound(
  p_adapter text, p_chain text, p_network text, p_tx_hash text, p_log_index integer, p_destination text,
  p_reference text, p_reference_type text, p_amount numeric
)
returns table (inbound_id bigint, uid text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id bigint;
  v_route ops.deposit_routes;
begin
  v_id := ops.record_route_inbound(p_adapter, p_chain, p_network, p_tx_hash, p_log_index, p_destination);
  if v_id is null then return; end if;
  if p_reference is not null then
    select * into v_route from ops.deposit_routes r
     where r.network = p_network and r.destination = p_destination and r.reference = p_reference and r.adapter = p_adapter;
  else
    select * into v_route from ops.deposit_routes r
     where r.network = p_network and r.destination = p_destination and r.adapter = p_adapter
       and r.attribution in ('DEDICATED_ADDRESS', 'MUXED_ADDRESS');
  end if;
  if v_route.route_id is not null then
    update ops.chain_inbound_transfers i
       set route_id = v_route.route_id, attributed_at = now(), reference = p_reference, reference_type = p_reference_type,
           amount = case when p_amount > 0 then p_amount end, updated_at = now()
     where i.id = v_id;
  end if;
  return query select v_id, v_route.uid;
end $$;

create function ops.route_inbound_status(p_id bigint)
returns table (uid text, state text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.uid, i.state
    from ops.chain_inbound_transfers i join ops.deposit_routes r on r.route_id = i.route_id
   where i.id = p_id;
$$;

create function ops.incoming_route_deposits(p_kind text, p_account text, p_limit integer)
returns table (inbound_id bigint, adapter text, chain text, network text, state text, reason text, amount text,
               asset_symbol text, asset_decimals smallint, tx_hash text, detected_at timestamptz, credited_at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
begin
  if v_uid is null then return; end if;
  if p_kind = 'PERSONAL' then
    if not exists (select 1 from identity.personal_accounts pa where pa.id::text = p_account and pa.uid = v_uid) then return; end if;
  elsif p_kind = 'BUSINESS' then
    if not ops.business_can(p_account, v_uid, 'treasury.manage') then return; end if;
  else
    return;
  end if;
  return query
    select i.id, i.adapter, i.chain, i.network, i.state, i.reason, i.amount::text, r.asset_symbol, r.asset_decimals,
           i.tx_hash, i.detected_at, i.credited_at
      from ops.chain_inbound_transfers i join ops.deposit_routes r on r.route_id = i.route_id
     where r.account_kind = p_kind and coalesce(r.personal_account_id::text, r.business_id) = p_account
       and i.state <> 'SETTLEMENT_OF_DEPOSIT'
     order by i.detected_at desc, i.id desc
     limit least(greatest(coalesce(p_limit, 10), 1), 50);
end $$;

create or replace function ops.reject_route_inbound(p_id bigint, p_state text, p_reason text, p_retry boolean)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_state text;
begin
  if p_state not in ('UNATTRIBUTED', 'REJECTED', 'CREDIT_FAILED', 'DETECTED') then
    raise exception 'invalid_state' using errcode = 'check_violation';
  end if;
  update ops.chain_inbound_transfers i
     set state = p_state,
         reason = left(p_reason, 120),
         attempts = i.attempts + 1,
         next_attempt_at = case when p_retry then now() + make_interval(secs =>
           least((case when p_state = 'UNATTRIBUTED' then 60 else 4 end) * power(2, least(i.attempts, 10)), 3600)::int)
           else 'infinity'::timestamptz end,
         updated_at = now()
   where i.id = p_id and i.state not in ('CREDITED', 'REJECTED', 'SETTLEMENT_OF_DEPOSIT')
  returning i.state into v_state;
  return coalesce(v_state, (select i.state from ops.chain_inbound_transfers i where i.id = p_id));
end $$;

create function starknet.incoming_deposits(p_account uuid, p_limit integer)
returns table (id uuid, status text, failure_code text, amount_units text, tx_hash text, destination text,
               savings_state text, detected_at timestamptz, completed_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select d.id, d.status, d.failure_code, d.amount_units::text, d.tx_hash, coalesce(d.destination, 'PUBLIC'),
         case when d.destination = 'SAVINGS' then
           case when exists (select 1 from starknet.savings_returns r where r.deposit_id = d.id and r.state = 'RETURNED') then 'RETURNED'
                when (select p.waiting_units from starknet.public_position(d.account_id) p) = 0
                 and not exists (select 1 from starknet.savings_returns r where r.deposit_id = d.id and r.state = 'QUEUED') then 'ADDED'
                else 'WAITING' end end,
         d.detected_at, d.completed_at
    from starknet.deposit_tracking d join starknet.accounts a on a.id = d.account_id
   where d.account_id = p_account and a.owner_uid = ops.current_uid() and d.mode = 'PUBLIC_ONLY'
     and (d.submitted_at is null or d.finality_status is not null)
     and not starknet.deposit_is_own_savings(d.account_id, d.tx_hash)
   order by d.detected_at desc, d.id desc
   limit least(greatest(coalesce(p_limit, 10), 1), 50);
$$;

revoke all on function ops.observe_route_inbound(text, text, text, text, integer, text, text, text, numeric),
  ops.route_inbound_status(bigint), ops.incoming_route_deposits(text, text, integer),
  starknet.incoming_deposits(uuid, integer) from public;
grant execute on function ops.observe_route_inbound(text, text, text, text, integer, text, text, text, numeric),
  ops.route_inbound_status(bigint) to obiba_worker;
grant execute on function ops.incoming_route_deposits(text, text, integer), starknet.incoming_deposits(uuid, integer) to obiba_app;
