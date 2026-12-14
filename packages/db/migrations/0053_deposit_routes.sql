create table ops.deposit_routes (
  route_id uuid primary key default gen_random_uuid(),
  uid text not null references identity.users(uid),
  account_kind text not null check (account_kind in ('PERSONAL', 'BUSINESS')),
  personal_account_id uuid references identity.personal_accounts(id),
  business_id text references ops.businesses(business_id),
  adapter text not null check (adapter ~ '^[a-z0-9_-]{2,64}$'),
  chain text not null check (chain ~ '^[a-z0-9-]{2,32}$'),
  network text not null check (network ~ '^[a-z0-9-]{2,32}$'),
  chain_id text check (chain_id is null or length(chain_id) between 1 and 64),
  asset_id text not null check (length(asset_id) between 2 and 256),
  asset_symbol text not null check (asset_symbol ~ '^[A-Z0-9]{2,16}$'),
  asset_issuer text check (asset_issuer is null or length(asset_issuer) between 2 and 128),
  asset_decimals smallint not null check (asset_decimals between 0 and 24),
  destination text not null check (length(destination) between 2 and 128),
  attribution text not null check (attribution in ('MEMO', 'DEDICATED_ADDRESS', 'MUXED_ADDRESS', 'CONTRACT_REFERENCE')),
  reference text check (reference is null or length(reference) between 1 and 64),
  reference_type text check (reference_type is null or reference_type in ('id', 'text', 'hash')),
  status text not null default 'ACTIVE' check (status in ('ACTIVE', 'DISABLED')),
  min_units numeric(78, 0) not null default 0 check (min_units >= 0),
  confirmations integer not null default 1 check (confirmations >= 0),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((account_kind = 'PERSONAL' and personal_account_id is not null and business_id is null)
      or (account_kind = 'BUSINESS' and business_id is not null and personal_account_id is null)),
  check ((attribution in ('MEMO', 'CONTRACT_REFERENCE')) = (reference is not null))
);

create unique index deposit_routes_reference on ops.deposit_routes(network, destination, reference) where reference is not null;
create unique index deposit_routes_dedicated on ops.deposit_routes(network, destination) where attribution in ('DEDICATED_ADDRESS', 'MUXED_ADDRESS');
create unique index deposit_routes_one_active on ops.deposit_routes(account_kind, coalesce(personal_account_id::text, business_id), adapter, network, asset_id)
  where status = 'ACTIVE';
alter table ops.deposit_routes enable row level security;
create policy ops_read on ops.deposit_routes for select to obiba_ops using (true);
grant select on ops.deposit_routes to obiba_ops;

create table ops.chain_inbound_transfers (
  id bigserial primary key,
  adapter text not null check (adapter ~ '^[a-z0-9_-]{2,64}$'),
  chain text not null check (chain ~ '^[a-z0-9-]{2,32}$'),
  network text not null check (network ~ '^[a-z0-9-]{2,32}$'),
  tx_hash text not null check (length(tx_hash) between 16 and 128),
  log_index integer not null default 0 check (log_index >= 0),
  destination text not null check (length(destination) between 2 and 128),
  source_address text check (source_address is null or length(source_address) between 2 and 128),
  asset_id text check (asset_id is null or length(asset_id) between 2 and 256),
  amount numeric(78, 0) check (amount is null or amount >= 0),
  reference text check (reference is null or length(reference) <= 64),
  reference_type text check (reference_type is null or length(reference_type) <= 16),
  ledger bigint check (ledger is null or ledger >= 0),
  state text not null default 'DETECTED'
    check (state in ('DETECTED', 'CREDITED', 'UNATTRIBUTED', 'REJECTED', 'SETTLEMENT_OF_DEPOSIT', 'CREDIT_FAILED')),
  reason text check (reason is null or length(reason) <= 120),
  route_id uuid references ops.deposit_routes(route_id),
  deposit_id uuid references ops.deposits(id),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  detected_at timestamptz not null default now(),
  verified_at timestamptz,
  attributed_at timestamptz,
  credited_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (chain, network, tx_hash, log_index),
  check ((state = 'CREDITED') = (deposit_id is not null))
);
create index chain_inbound_due on ops.chain_inbound_transfers(next_attempt_at) where state in ('DETECTED', 'CREDIT_FAILED', 'UNATTRIBUTED');
create index chain_inbound_by_route on ops.chain_inbound_transfers(route_id, detected_at desc) where route_id is not null;
alter table ops.chain_inbound_transfers enable row level security;
create policy ops_read on ops.chain_inbound_transfers for select to obiba_ops using (true);
grant select on ops.chain_inbound_transfers to obiba_ops;

create table ops.chain_scan_cursors (
  scanner text primary key check (length(scanner) between 2 and 200),
  cursor text check (cursor is null or length(cursor) <= 128),
  heartbeat_at timestamptz not null default now(),
  last_error text check (last_error is null or length(last_error) <= 200)
);
alter table ops.chain_scan_cursors enable row level security;
create policy ops_read on ops.chain_scan_cursors for select to obiba_ops using (true);
grant select on ops.chain_scan_cursors to obiba_ops;

alter table ops.deposits
  add column personal_account_id uuid references identity.personal_accounts(id),
  add column deposit_route_id uuid references ops.deposit_routes(route_id),
  add constraint deposits_single_owner check (personal_account_id is null or business_id is null);

alter table ops.deposits drop constraint deposits_deposit_address_deposit_memo_key;
drop index ops.deposits_address_no_memo;
create unique index deposits_address_memo on ops.deposits(deposit_address, deposit_memo) where deposit_route_id is null;
create unique index deposits_address_no_memo on ops.deposits(deposit_address) where deposit_memo is null and deposit_route_id is null;
create unique index deposits_route_tx on ops.deposits(deposit_route_id, destination_tx_hash) where deposit_route_id is not null;
create index deposits_by_personal_account on ops.deposits(personal_account_id, created_at desc) where personal_account_id is not null;

create function ops.guard_personal_deposit()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if new.personal_account_id is distinct from old.personal_account_id then
      raise exception 'personal_deposit_binding_immutable' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if new.personal_account_id is not null and not exists (
    select 1 from identity.personal_accounts pa
     where pa.id = new.personal_account_id and pa.uid = new.uid and pa.account_type = 'PUBLIC' and pa.status <> 'ARCHIVED'
  ) then
    raise exception 'personal_deposit_forbidden' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

create trigger deposits_personal_guard before insert or update of personal_account_id on ops.deposits
  for each row execute function ops.guard_personal_deposit();

create function ops.credit_verified_stellar_account_deposit(
  p_deposit_id uuid, p_tx_hash text, p_settled_amount numeric, p_ledger bigint, p_recipient text, p_token text
)
returns table (credited boolean, duplicate boolean, credited_amount numeric, journal_op_ref text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_dep ops.deposits;
  v_ref text;
  v_units numeric;
  v_op_ref text;
  v_net text;
begin
  if p_tx_hash is null or length(p_tx_hash) < 32 or length(p_tx_hash) > 90 then
    raise exception 'invalid_tx_hash' using errcode = 'check_violation';
  end if;
  if p_settled_amount is null or p_settled_amount <= 0 or p_settled_amount <> trunc(p_settled_amount) then
    raise exception 'invalid_settled_amount' using errcode = 'check_violation';
  end if;
  select * into v_dep from ops.deposits d where d.id = p_deposit_id for update;
  if v_dep.id is null or v_dep.personal_account_id is null then
    raise exception 'deposit_not_found' using errcode = 'no_data_found';
  end if;
  if v_dep.status = 'CREDITED' then
    return query select false, true, coalesce(v_dep.actual_credited_amount, 0::numeric),
      (select s.journal_op_ref from ops.deposit_settlements s where s.deposit_id = p_deposit_id);
    return;
  end if;
  if v_dep.status not in ('AWAITING_DEPOSIT', 'DETECTED', 'CONVERTING', 'VERIFYING_SETTLEMENT', 'DESTINATION_SETTLEMENT_CONFIRMED') then
    raise exception 'deposit_not_creditable' using errcode = 'check_violation';
  end if;
  if v_dep.destination_chain <> 'stellar' or p_recipient is distinct from v_dep.destination_address then
    raise exception 'destination_mismatch' using errcode = 'check_violation';
  end if;
  if coalesce(v_dep.privacy_mode, 'public') <> 'public' or v_dep.requires_shielding then
    raise exception 'privacy_mode_mismatch' using errcode = 'check_violation';
  end if;
  if p_settled_amount < v_dep.min_amount_out then
    raise exception 'settled_below_minimum' using errcode = 'check_violation';
  end if;
  select pa.ledger_ref into v_ref from identity.personal_accounts pa
   where pa.id = v_dep.personal_account_id and pa.uid = v_dep.uid and pa.account_type = 'PUBLIC' and pa.status <> 'ARCHIVED'
     and pa.ledger_ref is not null and left(pa.ledger_ref, 7) <> 'wallet:';
  if v_ref is null then
    raise exception 'personal_account_not_creditable' using errcode = 'check_violation';
  end if;
  v_net := coalesce(v_dep.destination_network, 'stellar-testnet');
  if exists (select 1 from ops.deposit_settlements s where s.destination_network = v_net and s.receipt_id = p_tx_hash and s.log_index = 0) then
    raise exception 'settlement_evidence_already_used' using errcode = 'unique_violation';
  end if;
  v_units := trunc(p_settled_amount / 10);
  if v_units <= 0 then
    raise exception 'credited_amount_zero' using errcode = 'check_violation';
  end if;

  v_op_ref := 'stellar_dep:' || p_tx_hash || ':0';
  perform ledger.post_journal_internal(
    'REAL',
    v_op_ref,
    'DEPOSIT',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', (-v_units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_ref, 'USDC'), 'amount', v_units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('deposit_id', p_deposit_id::text, 'personal_account_id', v_dep.personal_account_id::text, 'tx_hash', p_tx_hash,
                       'destination_chain', 'stellar', 'destination_network', v_net, 'recipient', p_recipient, 'settled_stroops', p_settled_amount::text)
  );
  insert into ops.deposit_settlements(deposit_id, uid, provider_ref, destination_network, destination_asset, destination_token,
    recipient, amount, tx_hash, receipt_id, log_index, block_height, journal_op_ref)
  values (p_deposit_id, v_dep.uid, v_dep.correlation_id, v_net, coalesce(v_dep.destination_asset, 'USDC:' || p_token), p_token,
    p_recipient, p_settled_amount, p_tx_hash, p_tx_hash, 0, coalesce(p_ledger, 0), v_op_ref);
  update ops.deposits
     set status = 'CREDITED', orchestration_state = 'LEDGER_CREDITED', destination_tx_hash = p_tx_hash,
         actual_settled_amount = p_settled_amount, actual_credited_amount = v_units,
         credited_event = jsonb_build_object('receipt_id', p_tx_hash, 'log_index', 0, 'token', p_token, 'amount', p_settled_amount::text,
                                             'ledger_amount', v_units::text, 'network', v_net, 'personal_account_id', v_dep.personal_account_id::text),
         updated_at = now()
   where id = p_deposit_id;
  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
  values (p_deposit_id, v_dep.uid, v_dep.status, 'CREDITED', 'destination_adapter', p_tx_hash,
          jsonb_build_object('destination_network', v_net, 'personal_account_id', v_dep.personal_account_id::text, 'credited_units', v_units::text));
  return query select true, false, v_units, v_op_ref;
end $$;

create or replace function ops.credit_verified_stellar_public_deposit(
  p_deposit_id uuid, p_tx_hash text, p_settled_amount numeric, p_ledger bigint, p_recipient text, p_token text
)
returns table (credited boolean, duplicate boolean, credited_amount numeric, journal_op_ref text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_business text;
  v_checkout text;
  v_personal uuid;
  v_outcome text;
begin
  select d.business_id, d.checkout_id, d.personal_account_id into v_business, v_checkout, v_personal from ops.deposits d where d.id = p_deposit_id;
  if v_business is not null then
    return query select * from ops.credit_verified_stellar_business_deposit(p_deposit_id, p_tx_hash, p_settled_amount, p_ledger, p_recipient, p_token);
    return;
  end if;
  if v_checkout is not null then
    v_outcome := ops.credit_verified_stellar_checkout_deposit(p_deposit_id, p_tx_hash, p_settled_amount, p_ledger, p_recipient, p_token);
    return query select v_outcome = 'CREDITED', v_outcome = 'DUPLICATE',
      coalesce((select d.actual_credited_amount from ops.deposits d where d.id = p_deposit_id), 0::numeric),
      (select s.journal_op_ref from ops.deposit_settlements s where s.deposit_id = p_deposit_id);
    return;
  end if;
  if v_personal is not null then
    return query select * from ops.credit_verified_stellar_account_deposit(p_deposit_id, p_tx_hash, p_settled_amount, p_ledger, p_recipient, p_token);
    return;
  end if;
  return query select * from ops.credit_verified_stellar_personal_deposit(p_deposit_id, p_tx_hash, p_settled_amount, p_ledger, p_recipient, p_token);
end $$;

create function ops.ensure_deposit_route(
  p_kind text, p_account text, p_adapter text, p_chain text, p_network text, p_chain_id text,
  p_asset_id text, p_symbol text, p_issuer text, p_decimals integer, p_destination text,
  p_attribution text, p_reference_type text, p_min_units numeric, p_confirmations integer
)
returns ops.deposit_routes
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
  v_pa uuid;
  v_biz text;
  v_row ops.deposit_routes;
  v_ref text;
  v_try integer := 0;
begin
  if v_uid is null then
    raise exception 'unauthenticated' using errcode = 'insufficient_privilege';
  end if;
  if p_kind = 'PERSONAL' then
    select pa.id into v_pa from identity.personal_accounts pa
     where pa.id::text = p_account and pa.uid = v_uid and pa.account_type = 'PUBLIC' and pa.status = 'ACTIVE';
    if v_pa is null then
      raise exception 'account_not_eligible' using errcode = 'insufficient_privilege';
    end if;
  elsif p_kind = 'BUSINESS' then
    if not ops.business_can(p_account, v_uid, 'treasury.manage') then
      raise exception 'account_not_eligible' using errcode = 'insufficient_privilege';
    end if;
    v_biz := p_account;
  else
    raise exception 'invalid_account_kind' using errcode = 'check_violation';
  end if;
  if p_attribution <> 'MEMO' then
    raise exception 'attribution_not_supported' using errcode = 'check_violation';
  end if;

  select * into v_row from ops.deposit_routes r
   where r.status = 'ACTIVE' and r.account_kind = p_kind
     and coalesce(r.personal_account_id::text, r.business_id) = coalesce(v_pa::text, v_biz)
     and r.adapter = p_adapter and r.network = p_network and r.asset_id = p_asset_id
   for update;
  if v_row.route_id is not null then
    if v_row.destination = p_destination and v_row.asset_issuer is not distinct from p_issuer then
      return v_row;
    end if;
    update ops.deposit_routes set status = 'DISABLED', updated_at = now() where route_id = v_row.route_id;
  end if;

  loop
    v_try := v_try + 1;
    v_ref := (1000000000000000 + floor(random() * 8999999999999999))::bigint::text;
    begin
      insert into ops.deposit_routes(uid, account_kind, personal_account_id, business_id, adapter, chain, network, chain_id, asset_id,
        asset_symbol, asset_issuer, asset_decimals, destination, attribution, reference, reference_type, min_units, confirmations)
      values (v_uid, p_kind, v_pa, v_biz, p_adapter, p_chain, p_network, p_chain_id, p_asset_id, p_symbol, p_issuer, p_decimals,
        p_destination, p_attribution, v_ref, coalesce(p_reference_type, 'id'), coalesce(p_min_units, 0), coalesce(p_confirmations, 1))
      returning * into v_row;
      return v_row;
    exception when unique_violation then
      if v_try >= 5 then raise; end if;
    end;
  end loop;
end $$;

create function ops.receive_context(p_kind text, p_account text)
returns table (account_label text, privacy text, handle text, credits_account_id uuid, credits_account_label text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
  v_pa identity.personal_accounts;
  v_ref text;
begin
  if v_uid is null then return; end if;
  if p_kind = 'PERSONAL' then
    select * into v_pa from identity.personal_accounts pa where pa.id::text = p_account and pa.uid = v_uid and pa.status = 'ACTIVE';
    if v_pa.id is null then return; end if;
    if v_pa.account_type = 'CONFIDENTIAL' then
      return query select v_pa.label, 'confidential'::text, u.handle, v_pa.id, v_pa.label from identity.users u where u.uid = v_uid;
      return;
    end if;
    v_ref := ops.personal_public_credit_ref(v_uid);
    return query
      select v_pa.label, 'public'::text, u.handle, c.id, c.label
        from identity.users u
        left join identity.personal_accounts c on c.uid = v_uid and c.ledger_ref = v_ref
       where u.uid = v_uid;
    return;
  end if;
  if p_kind = 'BUSINESS' and ops.business_can(p_account, v_uid, 'treasury.manage') then
    return query select b.name, 'public'::text, null::text, null::uuid, null::text from ops.businesses b where b.business_id = p_account;
  end if;
end $$;

create function ops.deposit_route_activity(p_route_id uuid, p_limit integer)
returns table (inbound_id bigint, state text, amount text, asset_id text, tx_hash text, deposit_id uuid, detected_at timestamptz, credited_at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
  v_route ops.deposit_routes;
begin
  select * into v_route from ops.deposit_routes r where r.route_id = p_route_id;
  if v_route.route_id is null or v_uid is null then return; end if;
  if v_route.account_kind = 'PERSONAL' and not exists (select 1 from identity.personal_accounts pa where pa.id = v_route.personal_account_id and pa.uid = v_uid) then
    return;
  end if;
  if v_route.account_kind = 'BUSINESS' and not ops.business_can(v_route.business_id, v_uid, 'treasury.manage') then
    return;
  end if;
  return query
    select i.id, case when i.state in ('CREDITED', 'CREDIT_FAILED') then i.state else 'VERIFYING' end, i.amount::text, i.asset_id, i.tx_hash, i.deposit_id, i.detected_at, i.credited_at
      from ops.chain_inbound_transfers i
     where i.route_id = p_route_id
     order by i.detected_at desc
     limit least(greatest(coalesce(p_limit, 10), 1), 50);
end $$;

create function ops.deposit_route_live(p_scanner text, p_max_age_seconds integer)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from ops.chain_scan_cursors c
     where c.scanner = p_scanner and c.last_error is null
       and c.heartbeat_at > now() - make_interval(secs => greatest(p_max_age_seconds, 30))
  );
$$;

create function ops.scan_cursor(p_scanner text)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.cursor from ops.chain_scan_cursors c where c.scanner = p_scanner;
$$;

create function ops.touch_scan_cursor(p_scanner text, p_cursor text, p_error text)
returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  insert into ops.chain_scan_cursors(scanner, cursor, heartbeat_at, last_error)
  values (p_scanner, p_cursor, now(), left(p_error, 200))
  on conflict (scanner) do update
    set cursor = coalesce(excluded.cursor, ops.chain_scan_cursors.cursor),
        heartbeat_at = now(),
        last_error = excluded.last_error;
$$;

create function ops.record_route_inbound(
  p_adapter text, p_chain text, p_network text, p_tx_hash text, p_log_index integer, p_destination text
)
returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id bigint;
begin
  insert into ops.chain_inbound_transfers(adapter, chain, network, tx_hash, log_index, destination)
  values (p_adapter, p_chain, p_network, p_tx_hash, coalesce(p_log_index, 0), p_destination)
  on conflict (chain, network, tx_hash, log_index) do nothing
  returning id into v_id;
  return v_id;
end $$;

create function ops.route_inbound_due(p_adapter text, p_limit integer)
returns table (id bigint, tx_hash text, destination text, state text, attempts integer)
language sql security definer set search_path = pg_catalog, pg_temp as $$
  select i.id, i.tx_hash, i.destination, i.state, i.attempts
    from ops.chain_inbound_transfers i
   where i.adapter = p_adapter and i.state in ('DETECTED', 'CREDIT_FAILED', 'UNATTRIBUTED')
     and i.next_attempt_at <= now()
     and (i.state <> 'UNATTRIBUTED' or i.attempts < 12)
   order by i.next_attempt_at
   limit least(greatest(p_limit, 1), 100);
$$;

create function ops.reject_route_inbound(p_id bigint, p_state text, p_reason text, p_retry boolean)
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
         next_attempt_at = case when p_retry then now() + make_interval(secs => least(60 * power(2, least(i.attempts, 10)), 3600)::int) else 'infinity'::timestamptz end,
         updated_at = now()
   where i.id = p_id and i.state not in ('CREDITED', 'REJECTED', 'SETTLEMENT_OF_DEPOSIT')
  returning i.state into v_state;
  return coalesce(v_state, (select i.state from ops.chain_inbound_transfers i where i.id = p_id));
end $$;

create function ops.settle_route_inbound(
  p_id bigint, p_amount numeric, p_asset_id text, p_issuer text, p_reference text, p_reference_type text, p_ledger bigint, p_source text
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_in ops.chain_inbound_transfers;
  v_route ops.deposit_routes;
  v_dep uuid;
  v_credit record;
begin
  select * into v_in from ops.chain_inbound_transfers i where i.id = p_id for update;
  if v_in.id is null then
    raise exception 'inbound_not_found' using errcode = 'no_data_found';
  end if;
  if v_in.state in ('CREDITED', 'REJECTED', 'SETTLEMENT_OF_DEPOSIT') then
    return v_in.state;
  end if;
  if p_amount is null or p_amount <= 0 or p_amount <> trunc(p_amount) then
    raise exception 'invalid_amount' using errcode = 'check_violation';
  end if;

  update ops.chain_inbound_transfers i
     set amount = p_amount, asset_id = p_asset_id, reference = p_reference, reference_type = p_reference_type,
         ledger = p_ledger, source_address = p_source, verified_at = coalesce(i.verified_at, now()), updated_at = now()
   where i.id = p_id;

  if exists (select 1 from ops.deposit_settlements s where s.receipt_id = v_in.tx_hash and s.destination_network = v_in.network)
     or exists (select 1 from ops.deposits d where d.destination_tx_hash = v_in.tx_hash and d.deposit_route_id is null) then
    update ops.chain_inbound_transfers i
       set state = 'SETTLEMENT_OF_DEPOSIT', reason = 'routed_deposit_settlement', next_attempt_at = 'infinity', updated_at = now()
     where i.id = p_id;
    return 'SETTLEMENT_OF_DEPOSIT';
  end if;

  if p_reference is null then
    perform ops.reject_route_inbound(p_id, 'UNATTRIBUTED', 'missing_reference', true);
    return 'UNATTRIBUTED';
  end if;
  select * into v_route from ops.deposit_routes r
   where r.network = v_in.network and r.destination = v_in.destination and r.reference = p_reference and r.adapter = v_in.adapter;
  if v_route.route_id is null then
    perform ops.reject_route_inbound(p_id, 'UNATTRIBUTED', 'unknown_reference', true);
    return 'UNATTRIBUTED';
  end if;
  if v_route.asset_id <> p_asset_id or v_route.asset_issuer is distinct from p_issuer then
    perform ops.reject_route_inbound(p_id, 'REJECTED', 'wrong_asset', false);
    return 'REJECTED';
  end if;
  if p_amount < v_route.min_units then
    update ops.chain_inbound_transfers i
       set route_id = v_route.route_id, attributed_at = coalesce(i.attributed_at, now())
     where i.id = p_id;
    perform ops.reject_route_inbound(p_id, 'UNATTRIBUTED', 'below_minimum', false);
    return 'UNATTRIBUTED';
  end if;

  update ops.chain_inbound_transfers i
     set route_id = v_route.route_id, attributed_at = coalesce(i.attributed_at, now())
   where i.id = p_id;

  insert into ops.deposits(uid, account_id, origin_asset, deposit_address, deposit_memo, amount_in, min_amount_out, quote, status,
    provider, privacy_mode, source_address, destination_network, destination_asset, destination_address, destination_chain,
    destination_adapter, business_id, personal_account_id, deposit_route_id)
  values (v_route.uid, null, v_route.asset_id, v_route.destination, v_route.reference, p_amount::text, p_amount,
    jsonb_build_object('route_id', v_route.route_id::text, 'adapter', v_route.adapter, 'inbound_id', p_id),
    'VERIFYING_SETTLEMENT', v_route.adapter, 'public', p_source, v_route.network, v_route.asset_id, v_route.destination, v_route.chain,
    v_route.adapter, v_route.business_id, v_route.personal_account_id, v_route.route_id)
  returning id into v_dep;
  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
  values (v_dep, v_route.uid, null, 'VERIFYING_SETTLEMENT', 'indexer', v_in.tx_hash,
          jsonb_build_object('route_id', v_route.route_id::text, 'inbound_id', p_id, 'ledger', p_ledger));

  select * into v_credit from ops.credit_verified_stellar_public_deposit(v_dep, v_in.tx_hash, p_amount, p_ledger, v_route.destination, p_issuer);

  update ops.chain_inbound_transfers i
     set state = 'CREDITED', reason = null, deposit_id = v_dep, credited_at = now(), next_attempt_at = 'infinity', updated_at = now()
   where i.id = p_id;
  return 'CREDITED';
end $$;

create function ops.route_inbound_owner(p_id bigint)
returns table (uid text, deposit_id uuid, business_id text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.uid, i.deposit_id, r.business_id
    from ops.chain_inbound_transfers i join ops.deposit_routes r on r.route_id = i.route_id
   where i.id = p_id and i.state = 'CREDITED';
$$;

create function ops.deposit_route_reconciliation()
returns table (state text, reason text, count bigint, amount text, oldest timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select i.state, coalesce(i.reason, ''), count(*), coalesce(sum(i.amount), 0)::text, min(i.detected_at)
    from ops.chain_inbound_transfers i
   where i.state <> 'CREDITED'
   group by i.state, i.reason
   order by 1, 2;
$$;

revoke all on function ops.guard_personal_deposit(),
  ops.credit_verified_stellar_account_deposit(uuid, text, numeric, bigint, text, text),
  ops.ensure_deposit_route(text, text, text, text, text, text, text, text, text, integer, text, text, text, numeric, integer),
  ops.receive_context(text, text), ops.deposit_route_activity(uuid, integer), ops.deposit_route_live(text, integer), ops.scan_cursor(text),
  ops.touch_scan_cursor(text, text, text), ops.record_route_inbound(text, text, text, text, integer, text),
  ops.route_inbound_due(text, integer), ops.reject_route_inbound(bigint, text, text, boolean),
  ops.settle_route_inbound(bigint, numeric, text, text, text, text, bigint, text), ops.route_inbound_owner(bigint), ops.deposit_route_reconciliation() from public;
grant execute on function ops.ensure_deposit_route(text, text, text, text, text, text, text, text, text, integer, text, text, text, numeric, integer),
  ops.receive_context(text, text), ops.deposit_route_activity(uuid, integer), ops.deposit_route_live(text, integer) to obiba_app;
grant execute on function ops.scan_cursor(text), ops.touch_scan_cursor(text, text, text), ops.record_route_inbound(text, text, text, text, integer, text),
  ops.route_inbound_due(text, integer), ops.reject_route_inbound(bigint, text, text, boolean),
  ops.settle_route_inbound(bigint, numeric, text, text, text, text, bigint, text), ops.route_inbound_owner(bigint) to obiba_worker;
grant execute on function ops.deposit_route_reconciliation(), ops.deposit_route_live(text, integer) to obiba_ops;
