alter table starknet.deposit_tracking
  add column business_id text references ops.businesses(business_id);

create index starknet_deposit_tracking_business
  on starknet.deposit_tracking (business_id, detected_at desc) where business_id is not null;

create function starknet.guard_deposit_business()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_owner text;
begin
  if tg_op = 'UPDATE' then
    if new.business_id is distinct from old.business_id then
      raise exception 'deposit_business_binding_immutable' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if new.business_id is not null then
    select a.owner_uid into v_owner from starknet.accounts a where a.id = new.account_id;
    if v_owner is null or not ops.business_can(new.business_id, v_owner, 'treasury.manage') then
      raise exception 'deposit_business_forbidden' using errcode = 'insufficient_privilege';
    end if;
  end if;
  return new;
end $$;

create trigger starknet_deposit_business_guard before insert or update of business_id on starknet.deposit_tracking
  for each row execute function starknet.guard_deposit_business();

create table ops.network_draw_policy (
  id integer primary key check (id = 1),
  enabled boolean not null default false,
  min_units numeric(39, 0) not null default 10000 check (min_units > 0),
  max_units numeric(39, 0) not null default 5000000000 check (max_units >= min_units),
  daily_units numeric(39, 0) not null default 25000000000 check (daily_units >= max_units),
  relayer_gas_reserve_units numeric(39, 0) not null default 0 check (relayer_gas_reserve_units >= 0),
  status_max_age_seconds integer not null default 900 check (status_max_age_seconds between 30 and 86400),
  updated_at timestamptz not null default now()
);
insert into ops.network_draw_policy(id) values (1) on conflict do nothing;
alter table ops.network_draw_policy enable row level security;
create policy ops_read on ops.network_draw_policy for select to obiba_ops using (true);
grant select on ops.network_draw_policy to obiba_ops;

create table ops.network_draws (
  draw_id uuid primary key,
  uid text not null references identity.users(uid),
  network text not null check (ops.is_valid_payout_network(network)),
  starknet_account_id uuid not null references starknet.accounts(id),
  starknet_deposit_id uuid references starknet.deposit_tracking(id),
  operation_id uuid not null references starknet.operations(id),
  personal_account_id uuid references identity.personal_accounts(id),
  business_id text references ops.businesses(business_id),
  units numeric(39, 0) not null check (units > 0),
  credit_units numeric(39, 0) not null check (credit_units > 0),
  custody_address text not null check (custody_address ~ '^0x[0-9a-f]{1,64}$'),
  state text not null check (state in ('AUTHORIZED', 'SUBMITTED', 'CONFIRMED', 'FAILED', 'REVIEW')),
  tx_hash text check (tx_hash is null or tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  credit_journal_id bigint references ledger.journals(id),
  failure_code text,
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  constraint network_draw_target check ((personal_account_id is null) <> (business_id is null)),
  constraint network_draw_settled check ((state = 'CONFIRMED') = (credit_journal_id is not null))
);
create unique index network_draws_operation on ops.network_draws(operation_id);
create unique index network_draws_deposit on ops.network_draws(starknet_deposit_id) where starknet_deposit_id is not null;
create index network_draws_open on ops.network_draws(created_at) where state in ('AUTHORIZED', 'SUBMITTED');
create index network_draws_by_uid on ops.network_draws(uid, created_at desc);
create index network_draws_by_account on ops.network_draws(starknet_account_id) where state in ('AUTHORIZED', 'SUBMITTED', 'REVIEW');
alter table ops.network_draws enable row level security;
create policy app_own on ops.network_draws for select to obiba_app using (uid = ops.current_uid());
create policy ops_read on ops.network_draws for select to obiba_ops using (true);
grant select on ops.network_draws to obiba_app, obiba_ops;

create table ops.network_treasury_deposits (
  draw_id uuid primary key references ops.network_draws(draw_id),
  business_id text not null references ops.businesses(business_id),
  uid text not null references identity.users(uid),
  units numeric(39, 0) not null check (units > 0),
  tx_hash text not null,
  state text not null check (state in ('PENDING', 'COMPLETED')),
  credit_journal_id bigint not null references ledger.journals(id),
  settle_journal_id bigint references ledger.journals(id),
  treasury_transfer_id uuid,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  check ((state = 'COMPLETED') = (settle_journal_id is not null and treasury_transfer_id is not null))
);
create index network_treasury_deposits_pending on ops.network_treasury_deposits(created_at) where state = 'PENDING';
create index network_treasury_deposits_by_business on ops.network_treasury_deposits(business_id, created_at desc);
alter table ops.network_treasury_deposits enable row level security;
create policy app_own on ops.network_treasury_deposits for select to obiba_app using (uid = ops.current_uid());
create policy ops_read on ops.network_treasury_deposits for select to obiba_ops using (true);
grant select on ops.network_treasury_deposits to obiba_app, obiba_ops;

create function ops.network_draw_room()
returns table(enabled boolean, min_units text, max_units text, daily_left text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_pol ops.network_draw_policy;
  v_fund ops.starknet_funder_status;
  v_day numeric;
  v_live boolean;
begin
  select * into v_pol from ops.network_draw_policy where id = 1;
  select * into v_fund from ops.starknet_funder_status where id = 1;
  select coalesce(sum(d.units), 0) into v_day
    from ops.network_draws d
   where d.state <> 'FAILED' and d.created_at > now() - interval '24 hours';
  v_live := v_fund.id is not null
    and v_fund.checked_at >= now() - make_interval(secs => v_pol.status_max_age_seconds)
    and v_fund.strk_units > v_pol.relayer_gas_reserve_units;
  return query select coalesce(v_pol.enabled, false) and coalesce(v_live, false),
                      v_pol.min_units::text, v_pol.max_units::text,
                      greatest(v_pol.daily_units - v_day, 0)::text;
end $$;

create function ops.drawable_starknet_accounts(p_uid text)
returns table(account_id uuid, balance_units numeric, open_units numeric, free_units numeric)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.id,
         a.public_balance_units,
         coalesce(o.open_units, 0),
         greatest(a.public_balance_units - coalesce(o.open_units, 0), 0)
    from starknet.accounts a
    left join lateral (
      select sum(d.units) as open_units from ops.network_draws d
       where d.starknet_account_id = a.id and d.state in ('AUTHORIZED', 'SUBMITTED', 'REVIEW')
    ) o on true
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

create function ops.network_funds()
returns table(drawable_units text, pending_units text, blocked_units text, network text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_room record;
  v_free numeric := 0;
  v_best numeric := 0;
  v_open numeric := 0;
  v_drawable numeric := 0;
begin
  if v_me is null then
    return query select '0'::text, '0'::text, '0'::text, null::text; return;
  end if;
  select coalesce(sum(x.free_units), 0), coalesce(max(x.free_units), 0), coalesce(sum(x.open_units), 0)
    into v_free, v_best, v_open
    from ops.drawable_starknet_accounts(v_me) x;
  select * into v_room from ops.network_draw_room();
  if v_room.enabled then
    v_drawable := least(v_best, v_room.daily_left::numeric, v_room.max_units::numeric);
    if v_drawable < v_room.min_units::numeric then v_drawable := 0; end if;
  end if;
  return query select v_drawable::text, v_open::text, greatest(v_free - v_drawable, 0)::text,
                      (select f.network from ops.starknet_funder_status f where f.id = 1);
end $$;

create function ops.my_network_accounts()
returns table(account_id uuid, smart_account_address text, balance_units text, open_units text, free_units text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.account_id, a.smart_account_address, x.balance_units::text, x.open_units::text, x.free_units::text
    from ops.drawable_starknet_accounts(ops.current_uid()) x
    join starknet.accounts a on a.id = x.account_id
   order by x.free_units desc, a.smart_account_address;
$$;

create function ops.spend_funding_plan(p_source_account_id uuid, p_units numeric)
returns table(status text, ledger_units text, draw_units text, drawable_units text, pending_units text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_src identity.personal_accounts;
  v_ledger bigint;
  v_avail numeric := 0;
  v_funds record;
  v_short numeric;
begin
  if v_me is null then raise exception 'FUNDING_UNAUTHENTICATED'; end if;
  if p_units is null or p_units <= 0 or p_units <> trunc(p_units) then
    return query select 'INVALID'::text, '0'::text, '0'::text, '0'::text, '0'::text; return;
  end if;
  select * into v_src from identity.personal_accounts pa
   where pa.id = p_source_account_id and pa.uid = v_me and pa.status <> 'ARCHIVED';
  if v_src.id is null or v_src.account_type <> 'PUBLIC' or v_src.ledger_ref is null or left(v_src.ledger_ref, 7) = 'wallet:' then
    return query select 'SOURCE_UNSUPPORTED'::text, '0'::text, '0'::text, '0'::text, '0'::text; return;
  end if;
  select a.id into v_ledger from ledger.accounts a
   where a.domain = 'REAL' and a.ref = v_src.ledger_ref and a.currency = 'USDC';
  select b.posted - b.held into v_avail from ledger.balances b where b.account_id = v_ledger;
  v_avail := coalesce(v_avail, 0);
  select * into v_funds from ops.network_funds();
  if v_avail >= p_units then
    return query select 'READY'::text, p_units::text, '0'::text, v_funds.drawable_units, v_funds.pending_units; return;
  end if;
  v_short := p_units - v_avail;
  if v_short <= v_funds.drawable_units::numeric then
    return query select 'DRAW_REQUIRED'::text, v_avail::text, v_short::text, v_funds.drawable_units, v_funds.pending_units; return;
  end if;
  return query select 'INSUFFICIENT_FUNDS'::text, v_avail::text, v_short::text, v_funds.drawable_units, v_funds.pending_units;
end $$;

create function ops.open_network_draw(
  p_draw_id uuid,
  p_starknet_account_id uuid,
  p_operation_id uuid,
  p_units numeric,
  p_credit_units numeric,
  p_custody_address text,
  p_network text,
  p_personal_account_id uuid default null,
  p_business_id text default null,
  p_deposit_id uuid default null
)
returns table(status text, draw_id uuid)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_prior ops.network_draws;
  v_room record;
  v_free numeric;
  v_account starknet.accounts;
  v_target identity.personal_accounts;
begin
  if v_me is null then raise exception 'DRAW_UNAUTHENTICATED'; end if;
  if p_units is null or p_units <= 0 or p_units <> trunc(p_units)
     or p_credit_units is null or p_credit_units <= 0 or p_credit_units <> trunc(p_credit_units)
     or p_custody_address is null or p_custody_address !~ '^0x[0-9a-f]{1,64}$'
     or not ops.is_valid_payout_network(p_network)
     or ((p_personal_account_id is null) = (p_business_id is null)) then
    return query select 'INVALID'::text, null::uuid; return;
  end if;

  select * into v_prior from ops.network_draws d where d.operation_id = p_operation_id;
  if v_prior.draw_id is not null then
    return query select case when v_prior.uid = v_me and v_prior.units = p_units then 'OK' else 'CONFLICT' end, v_prior.draw_id;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('network_draw:' || p_starknet_account_id::text, 0));
  select * into v_account from starknet.accounts a where a.id = p_starknet_account_id and a.owner_uid = v_me for update;
  if v_account.id is null then
    return query select 'ACCOUNT_NOT_FOUND'::text, null::uuid; return;
  end if;

  if p_business_id is not null then
    if not ops.business_can(p_business_id, v_me, 'treasury.manage') then
      return query select 'FORBIDDEN'::text, null::uuid; return;
    end if;
  else
    select * into v_target from identity.personal_accounts pa
     where pa.id = p_personal_account_id and pa.uid = v_me and pa.status = 'ACTIVE';
    if v_target.id is null or v_target.account_type <> 'PUBLIC' or v_target.ledger_ref is null
       or left(v_target.ledger_ref, 7) = 'wallet:' or v_target.asset <> 'USDC' then
      return query select 'TARGET_UNSUPPORTED'::text, null::uuid; return;
    end if;
  end if;

  select * into v_room from ops.network_draw_room();
  if not v_room.enabled then
    return query select 'UNAVAILABLE'::text, null::uuid; return;
  end if;
  if p_units < v_room.min_units::numeric then
    return query select 'BELOW_MINIMUM'::text, null::uuid; return;
  end if;
  if p_units > v_room.max_units::numeric then
    return query select 'ABOVE_MAXIMUM'::text, null::uuid; return;
  end if;
  if p_units > v_room.daily_left::numeric then
    return query select 'UNAVAILABLE'::text, null::uuid; return;
  end if;

  select x.free_units into v_free from ops.drawable_starknet_accounts(v_me) x where x.account_id = p_starknet_account_id;
  if v_free is null then
    return query select 'ACCOUNT_UNSUPPORTED'::text, null::uuid; return;
  end if;
  if v_free < p_units then
    return query select 'INSUFFICIENT_NETWORK_FUNDS'::text, null::uuid; return;
  end if;

  insert into ops.network_draws(draw_id, uid, network, starknet_account_id, starknet_deposit_id, operation_id,
    personal_account_id, business_id, units, credit_units, custody_address, state)
  values (p_draw_id, v_me, p_network, p_starknet_account_id, p_deposit_id, p_operation_id,
    p_personal_account_id, p_business_id, p_units, p_credit_units, lower(p_custody_address), 'AUTHORIZED');
  return query select 'OK'::text, p_draw_id;
end $$;

create function ops.credit_network_draw(p_draw ops.network_draws, p_tx_hash text)
returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_journal bigint;
  v_target identity.personal_accounts;
begin
  if p_draw.business_id is not null then
    v_journal := ledger.post_journal_internal(
      'REAL',
      'network_draw:' || p_draw.draw_id,
      'TREASURY_DEPOSIT',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_settlement', 'USDC'), 'amount', (-p_draw.credit_units)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'treasury_deposit:' || p_draw.business_id, 'USDC'), 'amount', p_draw.credit_units::text, 'currency', 'USDC')
      ),
      jsonb_build_object('draw_id', p_draw.draw_id::text, 'business_id', p_draw.business_id,
                         'network', p_draw.network, 'tx_hash', p_tx_hash)
    );
    insert into ops.network_treasury_deposits(draw_id, business_id, uid, units, tx_hash, state, credit_journal_id)
    values (p_draw.draw_id, p_draw.business_id, p_draw.uid, p_draw.credit_units, p_tx_hash, 'PENDING', v_journal);
    return v_journal;
  end if;
  select * into v_target from identity.personal_accounts pa where pa.id = p_draw.personal_account_id;
  if v_target.ledger_ref is null then
    raise exception 'draw_target_missing' using errcode = 'no_data_found';
  end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'network_draw:' || p_draw.draw_id,
    'NETWORK_FUNDING',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_settlement', 'USDC'), 'amount', (-p_draw.credit_units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_target.ledger_ref, 'USDC'), 'amount', p_draw.credit_units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('draw_id', p_draw.draw_id::text, 'personal_account_id', p_draw.personal_account_id::text,
                       'network', p_draw.network, 'draw_tx', p_tx_hash)
  );
  return v_journal;
end $$;

create function ops.settle_network_draws(p_limit integer)
returns table(draw_id uuid, uid text, state text, credit_units text, business_id text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_draw ops.network_draws;
  v_op starknet.operations;
  v_journal bigint;
  v_state text;
  v_failure text;
begin
  for v_draw in
    select * from ops.network_draws d
     where d.state in ('AUTHORIZED', 'SUBMITTED')
     order by d.created_at
     limit least(greatest(p_limit, 1), 100)
     for update skip locked
  loop
    select * into v_op from starknet.operations o where o.id = v_draw.operation_id;
    if v_op.id is null then
      continue;
    end if;
    v_state := null;
    v_failure := null;
    if v_op.status = 'CONFIRMED' then
      if v_op.tx_hash is null then
        continue;
      end if;
      v_journal := ops.credit_network_draw(v_draw, v_op.tx_hash);
      update ops.network_draws
         set state = 'CONFIRMED', tx_hash = v_op.tx_hash, credit_journal_id = v_journal, settled_at = now()
       where network_draws.draw_id = v_draw.draw_id;
      update starknet.accounts
         set public_balance_units = greatest(public_balance_units - v_draw.units, 0), updated_at = now()
       where id = v_draw.starknet_account_id;
      v_state := 'CONFIRMED';
    elsif v_op.status = 'REVERTED' then
      v_failure := coalesce(v_op.error_code, 'REVERTED');
      update ops.network_draws set state = 'FAILED', failure_code = v_failure, tx_hash = v_op.tx_hash, settled_at = now()
       where network_draws.draw_id = v_draw.draw_id;
      v_state := 'FAILED';
    elsif v_op.status = 'RECOVERY_REQUIRED' then
      update ops.network_draws set state = 'REVIEW', failure_code = coalesce(v_op.error_code, 'RECOVERY_REQUIRED'), tx_hash = v_op.tx_hash
       where network_draws.draw_id = v_draw.draw_id;
      v_state := 'REVIEW';
    elsif v_op.status = 'SUBMITTED' and v_draw.state = 'AUTHORIZED' then
      update ops.network_draws set state = 'SUBMITTED', tx_hash = v_op.tx_hash
       where network_draws.draw_id = v_draw.draw_id;
    end if;
    if v_state is not null then
      return query select v_draw.draw_id, v_draw.uid, v_state, v_draw.credit_units::text, v_draw.business_id;
    end if;
  end loop;
end $$;

create function ops.my_network_draws(p_limit integer)
returns table(draw_id uuid, state text, units text, credit_units text, network text, tx_hash text,
              business_id text, failure_code text, created_at timestamptz, settled_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select d.draw_id, d.state, d.units::text, d.credit_units::text, d.network, d.tx_hash,
         d.business_id, d.failure_code, d.created_at, d.settled_at
    from ops.network_draws d
   where d.uid = ops.current_uid()
   order by d.created_at desc
   limit least(greatest(p_limit, 1), 50);
$$;

create or replace function bridge.pending_treasury_deposits(p_limit integer)
returns table(deposit_id uuid, business_id text, business_name text, units text, tx_hash text, created_by text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select rows.deposit_id, rows.business_id, rows.business_name, rows.units, rows.tx_hash, rows.created_by
    from (
      select x.deposit_id, x.business_id, b.name, x.units::text as units, x.tx_hash, x.uid, x.created_at
        from ops.treasury_deposits x join ops.businesses b on b.business_id = x.business_id
       where x.state = 'PENDING'
      union all
      select n.draw_id, n.business_id, b.name, n.units::text, n.tx_hash, n.uid, n.created_at
        from ops.network_treasury_deposits n join ops.businesses b on b.business_id = n.business_id
       where n.state = 'PENDING'
    ) rows (deposit_id, business_id, business_name, units, tx_hash, created_by, created_at)
   order by rows.created_at
   limit least(greatest(p_limit, 1), 100);
$$;

create or replace function bridge.complete_treasury_deposit(p_deposit_id uuid, p_transfer_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.treasury_deposits;
  v_net ops.network_treasury_deposits;
  v_journal bigint;
begin
  select * into v_row from ops.treasury_deposits x where x.deposit_id = p_deposit_id for update;
  if v_row.deposit_id is not null then
    if v_row.state = 'COMPLETED' then return case when v_row.treasury_transfer_id = p_transfer_id then 'OK' else 'CONFLICT' end; end if;
    v_journal := ledger.post_journal_internal(
      'REAL',
      'treasury_deposit_settle:' || p_deposit_id,
      'TREASURY_DEPOSIT_SETTLED',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'treasury_deposit:' || v_row.business_id, 'USDC'), 'amount', (-v_row.units)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury:' || v_row.business_id, 'USDC'), 'amount', v_row.units::text, 'currency', 'USDC')
      ),
      jsonb_build_object('business_id', v_row.business_id, 'deposit_id', p_deposit_id::text, 'treasury_transfer_id', p_transfer_id::text)
    );
    update ops.treasury_deposits
       set state = 'COMPLETED', settle_journal_id = v_journal, treasury_transfer_id = p_transfer_id, completed_at = now()
     where treasury_deposits.deposit_id = p_deposit_id;
    return 'OK';
  end if;
  select * into v_net from ops.network_treasury_deposits n where n.draw_id = p_deposit_id for update;
  if v_net.draw_id is null then return 'NOT_FOUND'; end if;
  if v_net.state = 'COMPLETED' then return case when v_net.treasury_transfer_id = p_transfer_id then 'OK' else 'CONFLICT' end; end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'network_treasury_settle:' || p_deposit_id,
    'TREASURY_DEPOSIT_SETTLED',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'treasury_deposit:' || v_net.business_id, 'USDC'), 'amount', (-v_net.units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury:' || v_net.business_id, 'USDC'), 'amount', v_net.units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', v_net.business_id, 'draw_id', p_deposit_id::text, 'treasury_transfer_id', p_transfer_id::text)
  );
  update ops.network_treasury_deposits
     set state = 'COMPLETED', settle_journal_id = v_journal, treasury_transfer_id = p_transfer_id, completed_at = now()
   where network_treasury_deposits.draw_id = p_deposit_id;
  return 'OK';
end $$;

revoke all on function starknet.guard_deposit_business(), ops.network_draw_room(), ops.drawable_starknet_accounts(text),
  ops.network_funds(), ops.my_network_accounts(), ops.spend_funding_plan(uuid, numeric),
  ops.open_network_draw(uuid, uuid, uuid, numeric, numeric, text, text, uuid, text, uuid),
  ops.credit_network_draw(ops.network_draws, text), ops.settle_network_draws(integer), ops.my_network_draws(integer),
  bridge.pending_treasury_deposits(integer), bridge.complete_treasury_deposit(uuid, uuid) from public;
grant execute on function ops.network_draw_room(), ops.network_funds(), ops.my_network_accounts(), ops.spend_funding_plan(uuid, numeric),
  ops.open_network_draw(uuid, uuid, uuid, numeric, numeric, text, text, uuid, text, uuid),
  ops.my_network_draws(integer) to obiba_app;
grant execute on function ops.network_draw_room(), ops.settle_network_draws(integer) to obiba_worker;
grant execute on function ops.network_draw_room() to obiba_ops;
grant execute on function bridge.pending_treasury_deposits(integer), bridge.complete_treasury_deposit(uuid, uuid) to obiba_confidential_bridge;
