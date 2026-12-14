create table ops.stellar_withdrawal_policy (
  id smallint primary key default 1 check (id = 1),
  enabled boolean not null default false,
  min_units numeric(39, 0) not null default 1000000 check (min_units > 0),
  max_units numeric(39, 0) not null default 500000000 check (max_units >= min_units),
  daily_units numeric(39, 0) not null default 2000000000 check (daily_units >= max_units),
  funder_reserve_units numeric(39, 0) not null default 50000000 check (funder_reserve_units >= 0),
  status_max_age_seconds integer not null default 600 check (status_max_age_seconds between 30 and 86400),
  updated_at timestamptz not null default now()
);
insert into ops.stellar_withdrawal_policy(id) values (1);
alter table ops.stellar_withdrawal_policy enable row level security;
create policy ops_all on ops.stellar_withdrawal_policy for all to obiba_ops using (true) with check (true);
create policy app_read on ops.stellar_withdrawal_policy for select to obiba_app, obiba_worker using (true);
grant select on ops.stellar_withdrawal_policy to obiba_app, obiba_worker;
grant select, update on ops.stellar_withdrawal_policy to obiba_ops;

create table ops.stellar_funder_status (
  id smallint primary key default 1 check (id = 1),
  account text not null check (account ~ '^G[A-Z2-7]{55}$'),
  asset text not null,
  usdc_units numeric(39, 0) not null check (usdc_units >= 0),
  route_asset text,
  route_usdc_units numeric(39, 0) not null default 0 check (route_usdc_units >= 0),
  native_stroops numeric(39, 0) not null check (native_stroops >= 0),
  checked_at timestamptz not null
);
alter table ops.stellar_funder_status enable row level security;
create policy read_all on ops.stellar_funder_status for select to obiba_app, obiba_worker, obiba_ops using (true);
grant select on ops.stellar_funder_status to obiba_app, obiba_worker, obiba_ops;

create table ops.personal_withdrawals (
  withdrawal_id uuid primary key,
  client_ref text not null check (client_ref ~ '^[A-Za-z0-9_-]{16,64}$'),
  uid text not null references identity.users(uid),
  source_account_id uuid not null references identity.personal_accounts(id),
  destination text not null check (destination ~ '^G[A-Z2-7]{55}$'),
  memo text check (memo is null or (octet_length(memo) between 1 and 28 and memo !~ '[\r\n]')),
  route text not null default 'direct' check (route in ('direct', 'intents')),
  memo_id text check (memo_id is null or memo_id ~ '^[0-9]{1,20}$'),
  target jsonb,
  refund_journal_id bigint references ledger.journals(id),
  received text,
  destination_tx text,
  amount numeric(39, 0) not null check (amount > 0),
  network text not null check (network in ('stellar-testnet', 'stellar-mainnet')),
  state text not null check (state in ('QUEUED', 'SIGNED', 'SUBMITTED', 'ROUTING', 'COMPLETED', 'FAILED', 'REVIEW')),
  hold_ref text not null unique,
  tx_hash text check (tx_hash is null or tx_hash ~ '^[0-9a-f]{64}$'),
  envelope text,
  valid_until timestamptz,
  ledger_seq bigint,
  fee_stroops numeric(39, 0),
  journal_id bigint references ledger.journals(id),
  failure text check (failure is null or failure ~ '^[a-z_]{2,48}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  submitted_at timestamptz,
  completed_at timestamptz,
  unique (uid, client_ref),
  check ((route = 'intents') = (target is not null and memo_id is not null and memo is null)),
  check (state not in ('SIGNED', 'SUBMITTED', 'ROUTING', 'COMPLETED') or (tx_hash is not null and valid_until is not null)),
  check (state not in ('ROUTING', 'COMPLETED') or journal_id is not null),
  check (state not in ('QUEUED', 'SIGNED', 'SUBMITTED') or journal_id is null),
  check (state <> 'FAILED' or failure is not null),
  check (failure is distinct from 'refunded' or refund_journal_id is not null)
);
create unique index personal_withdrawals_tx on ops.personal_withdrawals(tx_hash) where tx_hash is not null;
create index personal_withdrawals_by_uid on ops.personal_withdrawals(uid, created_at desc);
create index personal_withdrawals_open on ops.personal_withdrawals(created_at) where state in ('QUEUED', 'SIGNED', 'SUBMITTED', 'ROUTING');
alter table ops.personal_withdrawals enable row level security;
create policy app_own on ops.personal_withdrawals for select to obiba_app using (uid = ops.current_uid());
create policy ops_read on ops.personal_withdrawals for select to obiba_ops using (true);
grant select on ops.personal_withdrawals to obiba_app, obiba_ops;

create function ops.stellar_withdrawal_room(p_route text default 'direct')
returns table(enabled boolean, min_units text, max_units text, daily_left text, liquidity_left text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_pol ops.stellar_withdrawal_policy;
  v_fund ops.stellar_funder_status;
  v_day numeric;
  v_open numeric;
  v_liquid numeric;
begin
  select * into v_pol from ops.stellar_withdrawal_policy where id = 1;
  select * into v_fund from ops.stellar_funder_status where id = 1;
  select coalesce(sum(w.amount), 0) into v_day from ops.personal_withdrawals w where w.state <> 'FAILED' and w.created_at > now() - interval '24 hours';
  select coalesce(sum(w.amount), 0) into v_open from ops.personal_withdrawals w
   where w.route = coalesce(p_route, 'direct') and w.state in ('QUEUED', 'SIGNED', 'SUBMITTED', 'REVIEW');
  v_liquid := case when v_fund.id is null or v_fund.checked_at < now() - make_interval(secs => v_pol.status_max_age_seconds) then 0
                   when coalesce(p_route, 'direct') = 'intents' then greatest(v_fund.route_usdc_units - v_pol.funder_reserve_units - v_open, 0)
                   else greatest(v_fund.usdc_units - v_pol.funder_reserve_units - v_open, 0) end;
  return query select coalesce(v_pol.enabled, false), v_pol.min_units::text, v_pol.max_units::text,
                      greatest(v_pol.daily_units - v_day, 0)::text, v_liquid::text;
end $$;

create function ops.withdrawal_json(w ops.personal_withdrawals)
returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('withdrawalId', w.withdrawal_id, 'sourceAccountId', w.source_account_id, 'destination', w.destination, 'memo', w.memo,
    'amount', w.amount::text, 'network', w.network, 'route', w.route,
    'target', case when w.route = 'intents' then jsonb_build_object('key', w.target->>'key', 'symbol', w.target->>'symbol', 'networkName', w.target->>'networkName',
      'recipient', w.target->>'recipient', 'amountOut', w.target->>'amountOut', 'minAmountOut', w.target->>'minAmountOut', 'decimals', (w.target->>'decimals')::int) end,
    'state', case when w.state in ('QUEUED', 'SIGNED', 'SUBMITTED', 'ROUTING', 'REVIEW') then 'PROCESSING' else w.state end,
    'txHash', case when w.state in ('ROUTING', 'COMPLETED') then w.tx_hash end, 'destinationTx', w.destination_tx, 'received', w.received, 'failure', w.failure,
    'createdAt', w.created_at, 'completedAt', w.completed_at);
$$;

create function ops.request_personal_withdrawal(
  p_withdrawal_id uuid,
  p_client_ref text,
  p_source_account_id uuid,
  p_destination text,
  p_memo text,
  p_amount numeric,
  p_network text,
  p_memo_id text default null,
  p_target jsonb default null
)
returns table(status text, withdrawal jsonb)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_prior ops.personal_withdrawals;
  v_room record;
  v_src identity.personal_accounts;
  v_src_ledger bigint;
  v_avail numeric;
  v_row ops.personal_withdrawals;
  v_outcome text;
begin
  if v_me is null then raise exception 'WITHDRAWAL_UNAUTHENTICATED'; end if;
  if p_client_ref is null or p_client_ref !~ '^[A-Za-z0-9_-]{16,64}$' or p_amount is null or p_amount <= 0 or p_amount <> trunc(p_amount)
     or p_destination is null or p_destination !~ '^G[A-Z2-7]{55}$' or p_network not in ('stellar-testnet', 'stellar-mainnet')
     or (p_memo is not null and (octet_length(p_memo) not between 1 and 28 or p_memo ~ '[\r\n]'))
     or ((p_target is null) <> (p_memo_id is null)) or (p_memo_id is not null and (p_memo_id !~ '^[0-9]{1,20}$' or p_memo is not null)) then
    return query select 'INVALID'::text, null::jsonb; return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('stellar_withdrawals', 0));
  select * into v_prior from ops.personal_withdrawals w where w.uid = v_me and w.client_ref = p_client_ref;
  if v_prior.withdrawal_id is not null then
    return query select case when v_prior.source_account_id = p_source_account_id and v_prior.amount = p_amount
                                  and ((v_prior.route = 'direct' and p_target is null and v_prior.destination = p_destination and v_prior.memo is not distinct from p_memo)
                                    or (v_prior.route = 'intents' and p_target is not null and v_prior.target->>'key' = p_target->>'key'
                                        and v_prior.target->>'recipient' = p_target->>'recipient'))
                             then 'OK' else 'CONFLICT' end,
                        ops.withdrawal_json(v_prior);
    return;
  end if;

  select * into v_room from ops.stellar_withdrawal_room(case when p_target is null then 'direct' else 'intents' end);
  v_outcome := case
    when not v_room.enabled then 'UNAVAILABLE'
    when p_amount < v_room.min_units::numeric then 'BELOW_MINIMUM'
    when p_amount > v_room.max_units::numeric then 'ABOVE_MAXIMUM'
    when p_amount > v_room.daily_left::numeric or p_amount > v_room.liquidity_left::numeric then 'UNAVAILABLE'
  end;
  if v_outcome is not null then
    return query select v_outcome, null::jsonb; return;
  end if;

  select * into v_src from identity.personal_accounts pa
   where pa.id = p_source_account_id and pa.uid = v_me and pa.status <> 'ARCHIVED'
   for update;
  v_outcome := case
    when v_src.id is null then 'SOURCE_NOT_FOUND'
    when v_src.account_type <> 'PUBLIC' or v_src.ledger_ref is null or left(v_src.ledger_ref, 7) = 'wallet:' then 'SOURCE_UNSUPPORTED'
    when v_src.status <> 'ACTIVE' then 'SOURCE_INACTIVE'
    when v_src.asset <> 'USDC' or v_src.asset_decimals <> 6 then 'ASSET_UNSUPPORTED'
  end;
  if v_outcome is not null then
    return query select v_outcome, null::jsonb; return;
  end if;
  v_src_ledger := ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC');
  select b.posted - b.held into v_avail from ledger.balances b where b.account_id = v_src_ledger for update;
  if coalesce(v_avail, 0) < p_amount then
    return query select 'INSUFFICIENT_FUNDS'::text, null::jsonb; return;
  end if;

  perform ledger.place_hold('stellar_wd:' || p_withdrawal_id, v_src_ledger, p_amount, 'infinity'::timestamptz);
  insert into ops.personal_withdrawals(withdrawal_id, client_ref, uid, source_account_id, destination, memo, route, memo_id, target, amount, network, state, hold_ref)
  values (p_withdrawal_id, p_client_ref, v_me, v_src.id, p_destination, p_memo, case when p_target is null then 'direct' else 'intents' end, p_memo_id, p_target,
          p_amount, p_network, 'QUEUED', 'stellar_wd:' || p_withdrawal_id)
  returning * into v_row;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_me, 'kind', 'WITHDRAWAL_REQUESTED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':REQUESTED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', p_amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', coalesce(left(p_target->>'symbol' || ' on ' || (p_target->>'networkName'), 60), 'Stellar'),
      'recipient', coalesce(p_target->>'recipient', p_destination), 'received', null,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return query select 'OK'::text, ops.withdrawal_json(v_row);
end $$;

create function ops.my_personal_withdrawals(p_limit integer)
returns setof jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select ops.withdrawal_json(w) from ops.personal_withdrawals w
   where w.uid = ops.current_uid() order by w.created_at desc limit least(greatest(p_limit, 1), 50);
$$;

create function ops.stellar_withdrawals_due(p_limit integer)
returns setof ops.personal_withdrawals
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from ops.personal_withdrawals w where w.state in ('QUEUED', 'SIGNED', 'SUBMITTED')
   order by w.created_at limit least(greatest(p_limit, 1), 50);
$$;

create function ops.record_stellar_funder_status(p_account text, p_asset text, p_usdc_units numeric, p_native_stroops numeric,
  p_route_asset text default null, p_route_usdc_units numeric default 0)
returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  insert into ops.stellar_funder_status(id, account, asset, usdc_units, route_asset, route_usdc_units, native_stroops, checked_at)
  values (1, p_account, p_asset, p_usdc_units, p_route_asset, coalesce(p_route_usdc_units, 0), p_native_stroops, now())
  on conflict (id) do update set account = excluded.account, asset = excluded.asset, usdc_units = excluded.usdc_units,
    route_asset = excluded.route_asset, route_usdc_units = excluded.route_usdc_units,
    native_stroops = excluded.native_stroops, checked_at = excluded.checked_at;
$$;

create function ops.sign_stellar_withdrawal(p_withdrawal_id uuid, p_tx_hash text, p_envelope text, p_valid_until timestamptz)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
begin
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state <> 'QUEUED' then return v_row.state; end if;
  update ops.personal_withdrawals
     set state = 'SIGNED', tx_hash = p_tx_hash, envelope = p_envelope, valid_until = p_valid_until, updated_at = now()
   where withdrawal_id = p_withdrawal_id;
  return 'OK';
end $$;

create function ops.mark_stellar_withdrawal_submitted(p_withdrawal_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
begin
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'SUBMITTED' then return 'OK'; end if;
  if v_row.state <> 'SIGNED' then return v_row.state; end if;
  update ops.personal_withdrawals set state = 'SUBMITTED', submitted_at = coalesce(submitted_at, now()), updated_at = now() where withdrawal_id = p_withdrawal_id;
  return 'OK';
end $$;

create function ops.complete_stellar_withdrawal(p_withdrawal_id uuid, p_tx_hash text, p_ledger bigint, p_fee_stroops numeric)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_src identity.personal_accounts;
  v_journal bigint;
begin
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state in ('COMPLETED', 'ROUTING') or (v_row.state = 'REVIEW' and v_row.journal_id is not null) then
    return case when v_row.tx_hash = p_tx_hash then 'OK' else 'MISMATCH' end;
  end if;
  if v_row.state not in ('SIGNED', 'SUBMITTED', 'REVIEW') or v_row.tx_hash is distinct from p_tx_hash then return 'MISMATCH'; end if;
  select * into v_src from identity.personal_accounts pa where pa.id = v_row.source_account_id;
  perform ledger.close_hold(v_row.hold_ref, 'CAPTURED');
  v_journal := ledger.post_journal_internal(
    'REAL', 'stellar_wd:' || p_withdrawal_id, 'STELLAR_WITHDRAWAL',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
    ),
    jsonb_build_object('transfer_id', p_withdrawal_id::text, 'tx_hash', p_tx_hash,
      'counterparty_label', 'Stellar ' || left(v_row.destination, 4) || '…' || right(v_row.destination, 4),
      'network', v_row.network, 'fee_stroops', coalesce(p_fee_stroops, 0)::text)
  );
  if v_row.route = 'intents' then
    update ops.personal_withdrawals
       set state = 'ROUTING', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    return 'OK';
  end if;
  update ops.personal_withdrawals
     set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, completed_at = now(), updated_at = now(), failure = null
   where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_COMPLETED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':COMPLETED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', 'Stellar', 'recipient', v_row.destination, 'received', trim_scale(v_row.amount / 1000000)::text,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

create function ops.fail_stellar_withdrawal(p_withdrawal_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then raise exception 'invalid reason' using errcode = 'check_violation'; end if;
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'FAILED' then return 'OK'; end if;
  if v_row.state not in ('QUEUED', 'SIGNED', 'SUBMITTED', 'REVIEW') or v_row.journal_id is not null then return v_row.state; end if;
  perform ledger.close_hold(v_row.hold_ref, 'RELEASED');
  update ops.personal_withdrawals set state = 'FAILED', failure = p_reason, envelope = null, updated_at = now() where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_FAILED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':FAILED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', 'Stellar', 'recipient', v_row.destination, 'received', null, 'refunded', true,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

create function ops.review_stellar_withdrawal(p_withdrawal_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then raise exception 'invalid reason' using errcode = 'check_violation'; end if;
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'REVIEW' then return 'OK'; end if;
  if v_row.state not in ('SIGNED', 'SUBMITTED', 'ROUTING') then return v_row.state; end if;
  update ops.personal_withdrawals set state = 'REVIEW', failure = p_reason, updated_at = now() where withdrawal_id = p_withdrawal_id;
  insert into audit.log(actor, action, target, outcome, details)
  values ('worker', 'withdrawal.review', p_withdrawal_id::text, 'ALLOWED', jsonb_build_object('reason', p_reason, 'tx_hash', v_row.tx_hash));
  return 'OK';
end $$;

create function ops.route_withdrawals_due(p_limit integer)
returns setof ops.personal_withdrawals
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from ops.personal_withdrawals w where w.state = 'ROUTING'
   order by w.updated_at limit least(greatest(p_limit, 1), 50);
$$;

create function ops.settle_route_withdrawal(p_withdrawal_id uuid, p_outcome text, p_destination_tx text, p_received text, p_refunded_units numeric)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_src identity.personal_accounts;
  v_back numeric;
  v_journal bigint;
begin
  if p_outcome not in ('SUCCESS', 'REFUNDED') then raise exception 'invalid outcome' using errcode = 'check_violation'; end if;
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state in ('COMPLETED', 'FAILED') then return 'OK'; end if;
  if v_row.route <> 'intents' or v_row.state not in ('ROUTING', 'REVIEW') or v_row.journal_id is null then return v_row.state; end if;
  if p_outcome = 'SUCCESS' then
    update ops.personal_withdrawals
       set state = 'COMPLETED', destination_tx = left(p_destination_tx, 200), received = left(p_received, 40), failure = null, completed_at = now(), updated_at = now()
     where withdrawal_id = p_withdrawal_id;
    insert into infra.outbox(topic, payload)
    values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_COMPLETED', 'ref', null,
      'dedupe', 'withdrawal:' || p_withdrawal_id || ':COMPLETED',
      'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
        'destination', left((v_row.target->>'symbol') || ' on ' || (v_row.target->>'networkName'), 60), 'recipient', v_row.target->>'recipient',
        'received', case when p_received ~ '^[0-9]{1,30}(\.[0-9]{1,24})?$' then p_received end,
        'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
    return 'OK';
  end if;
  v_back := least(coalesce(p_refunded_units, 0), v_row.amount);
  if v_back <= 0 then return 'NO_REFUND'; end if;
  select * into v_src from identity.personal_accounts pa where pa.id = v_row.source_account_id;
  v_journal := ledger.post_journal_internal(
    'REAL', 'stellar_wd_refund:' || p_withdrawal_id, 'STELLAR_WITHDRAWAL_REFUND',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', (-v_back)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC'), 'amount', v_back::text, 'currency', 'USDC')
    ),
    jsonb_build_object('transfer_id', p_withdrawal_id::text, 'counterparty_label', 'Withdrawal returned')
  );
  update ops.personal_withdrawals set state = 'FAILED', failure = 'refunded', refund_journal_id = v_journal, updated_at = now() where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_FAILED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':FAILED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', left((v_row.target->>'symbol') || ' on ' || (v_row.target->>'networkName'), 60), 'recipient', v_row.target->>'recipient',
      'received', null, 'refunded', true, 'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

create function ops.stellar_withdrawal_reconciliation()
returns table(completed_units text, completed_count bigint, fee_stroops text, open_units text, review_count bigint, clearing_units text, funder_usdc_units text, funder_checked_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(sum(w.amount) filter (where w.state = 'COMPLETED'), 0)::text,
         count(*) filter (where w.state = 'COMPLETED'),
         coalesce(sum(w.fee_stroops) filter (where w.state = 'COMPLETED'), 0)::text,
         coalesce(sum(w.amount) filter (where w.state in ('QUEUED', 'SIGNED', 'SUBMITTED', 'ROUTING', 'REVIEW')), 0)::text,
         count(*) filter (where w.state = 'REVIEW'),
         (select coalesce(max(b.posted), 0)::text from ledger.accounts a join ledger.balances b on b.account_id = a.id
           where a.domain = 'REAL' and a.kind = 'CLEARING' and a.ref = 'stellar_withdrawals' and a.currency = 'USDC'),
         (select f.usdc_units::text from ops.stellar_funder_status f where f.id = 1),
         (select f.checked_at from ops.stellar_funder_status f where f.id = 1)
    from ops.personal_withdrawals w;
$$;

revoke all on function ops.stellar_withdrawal_room(text), ops.withdrawal_json(ops.personal_withdrawals),
  ops.request_personal_withdrawal(uuid, text, uuid, text, text, numeric, text, text, jsonb), ops.my_personal_withdrawals(integer),
  ops.stellar_withdrawals_due(integer), ops.record_stellar_funder_status(text, text, numeric, numeric, text, numeric),
  ops.sign_stellar_withdrawal(uuid, text, text, timestamptz), ops.mark_stellar_withdrawal_submitted(uuid),
  ops.complete_stellar_withdrawal(uuid, text, bigint, numeric), ops.fail_stellar_withdrawal(uuid, text),
  ops.review_stellar_withdrawal(uuid, text), ops.route_withdrawals_due(integer), ops.settle_route_withdrawal(uuid, text, text, text, numeric),
  ops.stellar_withdrawal_reconciliation() from public;
grant execute on function ops.stellar_withdrawal_room(text), ops.request_personal_withdrawal(uuid, text, uuid, text, text, numeric, text, text, jsonb),
  ops.my_personal_withdrawals(integer) to obiba_app;
grant execute on function ops.stellar_withdrawal_room(text), ops.stellar_withdrawals_due(integer), ops.record_stellar_funder_status(text, text, numeric, numeric, text, numeric),
  ops.sign_stellar_withdrawal(uuid, text, text, timestamptz), ops.mark_stellar_withdrawal_submitted(uuid),
  ops.complete_stellar_withdrawal(uuid, text, bigint, numeric), ops.fail_stellar_withdrawal(uuid, text),
  ops.review_stellar_withdrawal(uuid, text), ops.route_withdrawals_due(integer), ops.settle_route_withdrawal(uuid, text, text, text, numeric) to obiba_worker;
grant execute on function ops.stellar_withdrawal_reconciliation(), ops.fail_stellar_withdrawal(uuid, text), ops.complete_stellar_withdrawal(uuid, text, bigint, numeric),
  ops.settle_route_withdrawal(uuid, text, text, text, numeric) to obiba_ops;
