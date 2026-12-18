create table if not exists ops.starknet_withdrawal_policy (
  id integer primary key check (id = 1),
  enabled boolean not null default false,
  min_units numeric(39, 0) not null default 10000 check (min_units > 0),
  max_units numeric(39, 0) not null default 5000000000 check (max_units >= min_units),
  daily_units numeric(39, 0) not null default 25000000000 check (daily_units >= max_units),
  funder_reserve_units numeric(39, 0) not null default 0 check (funder_reserve_units >= 0),
  status_max_age_seconds integer not null default 300 check (status_max_age_seconds between 30 and 3600),
  updated_at timestamptz not null default now()
);
insert into ops.starknet_withdrawal_policy(id) values (1) on conflict do nothing;
alter table ops.starknet_withdrawal_policy enable row level security;
drop policy if exists ops_read on ops.starknet_withdrawal_policy;
create policy ops_read on ops.starknet_withdrawal_policy for select to obiba_ops using (true);
grant select on ops.starknet_withdrawal_policy to obiba_ops;

create table if not exists ops.starknet_funder_status (
  id integer primary key check (id = 1),
  account text not null check (account ~ '^0x[0-9a-f]{1,64}$'),
  usdc_contract text not null check (usdc_contract ~ '^0x[0-9a-f]{1,64}$'),
  network text not null check (network in ('starknet-sepolia', 'starknet')),
  usdc_units numeric(39, 0) not null check (usdc_units >= 0),
  strk_units numeric(39, 0) not null default 0 check (strk_units >= 0),
  checked_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table ops.starknet_funder_status enable row level security;
drop policy if exists ops_read on ops.starknet_funder_status;
create policy ops_read on ops.starknet_funder_status for select to obiba_app, obiba_worker, obiba_ops using (true);
grant select on ops.starknet_funder_status to obiba_app, obiba_worker, obiba_ops;

create or replace function ops.is_valid_payout_network(p_network text)
returns boolean
language sql immutable as $$
  select p_network in (
    'stellar-testnet', 'stellar-mainnet',
    'starknet-sepolia', 'starknet',
    'base-sepolia', 'ethereum-sepolia', 'arbitrum-sepolia', 'bsc-testnet', 'aurora-testnet',
    'solana-devnet', 'near-testnet',
    'base', 'ethereum', 'arbitrum', 'bsc', 'solana', 'near'
  );
$$;

create or replace function ops.is_valid_payout_destination(p_network text, p_destination text)
returns boolean
language sql immutable as $$
  select case
    when p_network in ('stellar-testnet', 'stellar-mainnet') then p_destination ~ '^G[A-Z2-7]{55}$'
    when p_network in ('starknet-sepolia', 'starknet') then p_destination ~ '^0x[0-9a-f]{64}$' and p_destination <> '0x0000000000000000000000000000000000000000000000000000000000000000'
    when p_network in ('base-sepolia', 'ethereum-sepolia', 'arbitrum-sepolia', 'bsc-testnet', 'aurora-testnet', 'base', 'ethereum', 'arbitrum', 'bsc') then p_destination ~ '^0x[0-9a-fA-F]{40}$' and lower(p_destination) <> '0x0000000000000000000000000000000000000000'
    when p_network in ('solana-devnet', 'solana') then p_destination ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    when p_network in ('near-testnet', 'near') then p_destination ~ '^[a-z0-9._-]{2,64}$'
    else false
  end;
$$;

alter table ops.payroll_payouts
  add column if not exists max_fee_units numeric(39, 0) not null default 0 check (max_fee_units >= 0),
  add column if not exists actual_fee_units numeric(39, 0) check (actual_fee_units is null or actual_fee_units >= 0),
  add column if not exists fee_refund_journal_id bigint references ledger.journals(id),
  add column if not exists execution_route text;

do $$
declare
  c record;
begin
  for c in
    select conname
      from pg_constraint
     where conrelid = 'ops.payroll_payouts'::regclass
       and contype = 'c'
       and (
         pg_get_constraintdef(oid) like '%stellar-testnet%'
         or pg_get_constraintdef(oid) like '%G[A-Z2-7]{55}%'
         or pg_get_constraintdef(oid) like '%tx_hash%'
       )
  loop
    execute format('alter table ops.payroll_payouts drop constraint if exists %I', c.conname);
  end loop;
end $$;

alter table ops.payroll_payouts
  add constraint payroll_payouts_network_valid check (network is null or ops.is_valid_payout_network(network)),
  add constraint payroll_payouts_external_dest check (
    (rail = 'EXTERNAL_WALLET') = (destination is not null and network is not null and ops.is_valid_payout_destination(network, destination))
  ),
  add constraint payroll_payouts_tx_hash_valid check (
    tx_hash is null or tx_hash ~ '^(0x[0-9a-fA-F]{1,64}|[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{32,88})$'
  );

alter table ops.personal_withdrawals
  add column if not exists max_fee_units numeric(39, 0) not null default 0 check (max_fee_units >= 0),
  add column if not exists quote_pending boolean not null default false;

do $$
declare
  c record;
begin
  for c in
    select conname
      from pg_constraint
     where conrelid = 'ops.personal_withdrawals'::regclass
       and contype = 'c'
       and (
         pg_get_constraintdef(oid) like '%stellar-testnet%'
         or pg_get_constraintdef(oid) like '%G[A-Z2-7]{55}%'
         or pg_get_constraintdef(oid) like '%direct%'
         or pg_get_constraintdef(oid) like '%tx_hash%'
         or pg_get_constraintdef(oid) like '%memo_id%'
         or pg_get_constraintdef(oid) like '%valid_until%'
         or conname = 'personal_withdrawals_payroll_direct'
       )
  loop
    execute format('alter table ops.personal_withdrawals drop constraint if exists %I', c.conname);
  end loop;
end $$;

alter table ops.personal_withdrawals
  add constraint personal_withdrawals_route_valid check (route in ('direct', 'intents', 'starknet_direct')),
  add constraint personal_withdrawals_network_valid check (ops.is_valid_payout_network(network)),
  add constraint personal_withdrawals_dest_valid check (
    (route = 'direct' and destination ~ '^G[A-Z2-7]{55}$')
    or (route = 'starknet_direct' and destination ~ '^0x[0-9a-f]{64}$' and destination <> '0x0000000000000000000000000000000000000000000000000000000000000000')
    or (route = 'intents' and (
      (quote_pending = false and destination ~ '^G[A-Z2-7]{55}$' and target is not null and memo_id is not null and memo is null)
      or (quote_pending = true and payroll_payout_id is not null and target is not null and memo is null and ops.is_valid_payout_destination(network, destination))
    ))
  ),
  add constraint personal_withdrawals_tx_hash_valid check (
    tx_hash is null or tx_hash ~ '^(0x[0-9a-fA-F]{1,64}|[0-9a-fA-F]{64})$'
  ),
  add constraint personal_withdrawals_state_tx check (
    (route = 'starknet_direct' and (state not in ('SUBMITTED', 'COMPLETED') or tx_hash is not null))
    or (route <> 'starknet_direct' and (state not in ('SIGNED', 'SUBMITTED', 'ROUTING', 'COMPLETED') or (tx_hash is not null and valid_until is not null)))
  );

create index if not exists personal_withdrawals_starknet_open
  on ops.personal_withdrawals(created_at)
  where route = 'starknet_direct' and state in ('QUEUED', 'SUBMITTED');

create index if not exists personal_withdrawals_intents_quote_due
  on ops.personal_withdrawals(created_at)
  where route = 'intents' and quote_pending = true and state = 'QUEUED';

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
   where w.route = 'starknet_direct' and w.state in ('QUEUED', 'SUBMITTED', 'REVIEW');
  v_liquid := case
    when v_fund.id is null or v_fund.checked_at < now() - make_interval(secs => v_pol.status_max_age_seconds) then 0
    else greatest(v_fund.usdc_units - v_pol.funder_reserve_units - v_open, 0)
  end;
  return query select coalesce(v_pol.enabled, false), v_pol.min_units::text, v_pol.max_units::text,
                      greatest(v_pol.daily_units - v_day, 0)::text, v_liquid::text;
end $$;

create or replace function ops.record_starknet_funder_status(
  p_account text,
  p_usdc_contract text,
  p_network text,
  p_usdc_units numeric,
  p_strk_units numeric default 0
)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  insert into ops.starknet_funder_status(id, account, usdc_contract, network, usdc_units, strk_units, checked_at, updated_at)
  values (1, lower(p_account), lower(p_usdc_contract), p_network, p_usdc_units, coalesce(p_strk_units, 0), now(), now())
  on conflict (id) do update
    set account = excluded.account,
        usdc_contract = excluded.usdc_contract,
        network = excluded.network,
        usdc_units = excluded.usdc_units,
        strk_units = excluded.strk_units,
        checked_at = now(),
        updated_at = now();
end $$;

create or replace function ops.network_liquidity_summary()
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_stellar_direct record;
  v_stellar_intents record;
  v_starknet record;
  v_sf ops.stellar_funder_status;
  v_snf ops.starknet_funder_status;
begin
  select * into v_stellar_direct from ops.stellar_withdrawal_room('direct');
  select * into v_stellar_intents from ops.stellar_withdrawal_room('intents');
  select * into v_starknet from ops.starknet_withdrawal_room();
  select * into v_sf from ops.stellar_funder_status where id = 1;
  select * into v_snf from ops.starknet_funder_status where id = 1;
  return jsonb_build_object(
    'stellar', jsonb_build_object(
      'enabled', coalesce(v_stellar_direct.enabled, false),
      'funderAccount', v_sf.account,
      'directLiquidityUnits', coalesce(v_stellar_direct.liquidity_left, '0'),
      'intentsLiquidityUnits', coalesce(v_stellar_intents.liquidity_left, '0'),
      'dailyLeftUnits', coalesce(v_stellar_direct.daily_left, '0'),
      'checkedAt', v_sf.checked_at
    ),
    'starknet', jsonb_build_object(
      'enabled', coalesce(v_starknet.enabled, false),
      'funderAccount', v_snf.account,
      'network', v_snf.network,
      'directLiquidityUnits', coalesce(v_starknet.liquidity_left, '0'),
      'dailyLeftUnits', coalesce(v_starknet.daily_left, '0'),
      'checkedAt', v_snf.checked_at
    )
  );
end $$;

create or replace function ops.request_personal_starknet_withdrawal(
  p_withdrawal_id uuid,
  p_client_ref text,
  p_source_account_id uuid,
  p_destination text,
  p_amount numeric,
  p_network text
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
  v_dest text := lower(p_destination);
begin
  if v_me is null then raise exception 'WITHDRAWAL_UNAUTHENTICATED'; end if;
  if p_client_ref is null or p_client_ref !~ '^[A-Za-z0-9_-]{16,64}$' or p_amount is null or p_amount <= 0 or p_amount <> trunc(p_amount)
     or p_network not in ('starknet-sepolia', 'starknet')
     or not ops.is_valid_payout_destination(p_network, v_dest) then
    return query select 'INVALID'::text, null::jsonb; return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('starknet_withdrawals', 0));
  select * into v_prior from ops.personal_withdrawals w where w.uid = v_me and w.client_ref = p_client_ref;
  if v_prior.withdrawal_id is not null then
    return query select case when v_prior.source_account_id = p_source_account_id and v_prior.amount = p_amount
                                  and v_prior.route = 'starknet_direct' and v_prior.destination = v_dest and v_prior.network = p_network
                             then 'OK' else 'CONFLICT' end,
                        ops.withdrawal_json(v_prior);
    return;
  end if;

  select * into v_room from ops.starknet_withdrawal_room();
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

  perform ledger.place_hold('starknet_wd:' || p_withdrawal_id, v_src_ledger, p_amount, 'infinity'::timestamptz);
  insert into ops.personal_withdrawals(withdrawal_id, client_ref, uid, source_account_id, destination, route, amount, network, state, hold_ref)
  values (p_withdrawal_id, p_client_ref, v_me, v_src.id, v_dest, 'starknet_direct', p_amount, p_network, 'QUEUED', 'starknet_wd:' || p_withdrawal_id)
  returning * into v_row;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_me, 'kind', 'WITHDRAWAL_REQUESTED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':REQUESTED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', p_amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', case when p_network = 'starknet' then 'Starknet' else 'Starknet Sepolia' end,
      'recipient', v_dest, 'received', null,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return query select 'OK'::text, ops.withdrawal_json(v_row);
end $$;

create or replace function ops.starknet_withdrawals_due(p_limit integer)
returns setof ops.personal_withdrawals
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from ops.personal_withdrawals
   where route = 'starknet_direct' and state in ('QUEUED', 'SUBMITTED')
   order by created_at asc
   limit greatest(1, least(coalesce(p_limit, 20), 100));
$$;

create or replace function ops.payroll_intents_quotes_due(p_limit integer)
returns setof ops.personal_withdrawals
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from ops.personal_withdrawals
   where route = 'intents' and quote_pending = true and state = 'QUEUED' and payroll_payout_id is not null
   order by created_at asc
   limit greatest(1, least(coalesce(p_limit, 20), 100));
$$;

create or replace function ops.stellar_withdrawals_due(p_limit integer)
returns setof ops.personal_withdrawals
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from ops.personal_withdrawals
   where route in ('direct', 'intents') and quote_pending = false and state in ('QUEUED', 'SIGNED', 'SUBMITTED')
   order by created_at asc
   limit greatest(1, least(coalesce(p_limit, 20), 100));
$$;

create or replace function ops.attach_payroll_intents_quote(
  p_withdrawal_id uuid,
  p_deposit_address text,
  p_memo_id text,
  p_input_units numeric,
  p_target jsonb
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_p ops.payroll_payouts;
  v_max_total numeric;
  v_fee numeric;
begin
  if p_deposit_address is null or p_deposit_address !~ '^G[A-Z2-7]{55}$'
     or p_memo_id is null or p_memo_id !~ '^[0-9]{1,20}$'
     or p_input_units is null or p_input_units <= 0 or p_input_units <> trunc(p_input_units)
     or p_target is null then
    return 'INVALID';
  end if;
  select * into v_row from ops.personal_withdrawals where withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null or v_row.payroll_payout_id is null then return 'NOT_FOUND'; end if;
  if not v_row.quote_pending or v_row.state <> 'QUEUED' or v_row.route <> 'intents' then return 'CONFLICT'; end if;
  select * into v_p from ops.payroll_payouts where payout_id = v_row.payroll_payout_id for update;
  if v_p.payout_id is null or v_p.status <> 'SENDING' then return 'CONFLICT'; end if;
  v_max_total := v_p.units + coalesce(v_p.max_fee_units, 0);
  if p_input_units > v_max_total then return 'FEE_EXCEEDED'; end if;
  v_fee := greatest(p_input_units - v_p.units, 0);
  update ops.personal_withdrawals
     set destination = p_deposit_address,
         memo_id = p_memo_id,
         amount = p_input_units,
         target = p_target,
         quote_pending = false,
         updated_at = now()
   where withdrawal_id = p_withdrawal_id;
  update ops.payroll_payouts
     set actual_fee_units = v_fee,
         updated_at = now()
   where payout_id = v_p.payout_id;
  return 'OK';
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
  if v_row.state <> 'QUEUED' then return 'CONFLICT'; end if;
  update ops.personal_withdrawals
     set state = 'SUBMITTED', tx_hash = v_hash, submitted_at = now(), updated_at = now()
   where withdrawal_id = p_withdrawal_id;
  return 'OK';
end $$;

create or replace function ops.complete_starknet_withdrawal(p_withdrawal_id uuid, p_tx_hash text, p_block_number bigint)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_src identity.personal_accounts;
  v_journal bigint;
  v_hash text := lower(p_tx_hash);
begin
  select * into v_row from ops.personal_withdrawals where withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null or v_row.route <> 'starknet_direct' then return 'NOT_FOUND'; end if;
  if v_row.state = 'COMPLETED' then
    return case when v_row.tx_hash = v_hash then 'OK' else 'MISMATCH' end;
  end if;
  if v_row.state not in ('SUBMITTED', 'REVIEW') or v_row.tx_hash is distinct from v_hash then return 'MISMATCH'; end if;
  if v_row.payroll_payout_id is not null then
    v_journal := ledger.post_journal_internal(
      'REAL', 'starknet_wd:' || p_withdrawal_id, 'STARKNET_WITHDRAWAL',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
      ),
      jsonb_build_object('transfer_id', p_withdrawal_id::text, 'payout_id', v_row.payroll_payout_id::text, 'tx_hash', v_hash, 'network', v_row.network)
    );
    update ops.personal_withdrawals
       set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_block_number, destination_tx = v_hash, completed_at = now(), updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    update ops.payroll_payouts
       set status = 'COMPLETED', settle_journal_id = v_journal, tx_hash = v_hash, completed_at = now(), updated_at = now()
     where payout_id = v_row.payroll_payout_id and status = 'SENDING';
    return 'OK';
  end if;
  select * into v_src from identity.personal_accounts pa where pa.id = v_row.source_account_id;
  perform ledger.close_hold(v_row.hold_ref, 'CAPTURED');
  v_journal := ledger.post_journal_internal(
    'REAL', 'starknet_wd:' || p_withdrawal_id, 'STARKNET_WITHDRAWAL',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
    ),
    jsonb_build_object('transfer_id', p_withdrawal_id::text, 'tx_hash', v_hash,
      'counterparty_label', 'Starknet ' || left(v_row.destination, 6) || '…' || right(v_row.destination, 4),
      'network', v_row.network)
  );
  update ops.personal_withdrawals
     set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_block_number, destination_tx = v_hash, completed_at = now(), updated_at = now(), failure = null
   where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_COMPLETED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':COMPLETED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', case when v_row.network = 'starknet' then 'Starknet' else 'Starknet Sepolia' end,
      'recipient', v_row.destination, 'received', trim_scale(v_row.amount / 1000000)::text,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

create or replace function ops.payroll_refund(p_payout ops.payroll_payouts, p_status text, p_reason text)
returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_journal bigint;
  v_total numeric := p_payout.units + coalesce(p_payout.max_fee_units, 0);
begin
  v_journal := ledger.post_journal_internal(
    'REAL',
    'payroll_refund:' || p_payout.payout_id,
    'PAYROLL_REFUND',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_total)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || p_payout.business_id, 'USDC'), 'amount', v_total::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', p_payout.business_id, 'payout_id', p_payout.payout_id::text, 'run_id', p_payout.run_id::text, 'reason', p_reason)
  );
  update ops.payroll_payouts
     set status = p_status, failure = p_reason, refund_journal_id = v_journal, shield_next_at = null, updated_at = now()
   where payout_id = p_payout.payout_id;
  return v_journal;
end $$;

create or replace function ops.complete_stellar_withdrawal(p_withdrawal_id uuid, p_tx_hash text, p_ledger bigint, p_fee_stroops numeric)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_src identity.personal_accounts;
  v_p ops.payroll_payouts;
  v_journal bigint;
  v_unused numeric := 0;
  v_fee_refund_journal bigint := null;
begin
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state in ('COMPLETED', 'ROUTING') or (v_row.state = 'REVIEW' and v_row.journal_id is not null) then
    return case when v_row.tx_hash = p_tx_hash then 'OK' else 'MISMATCH' end;
  end if;
  if v_row.state not in ('SIGNED', 'SUBMITTED', 'REVIEW') or v_row.tx_hash is distinct from p_tx_hash then return 'MISMATCH'; end if;
  if v_row.payroll_payout_id is not null then
    select * into v_p from ops.payroll_payouts where payout_id = v_row.payroll_payout_id for update;
    v_journal := ledger.post_journal_internal(
      'REAL', 'stellar_wd:' || p_withdrawal_id, 'STELLAR_WITHDRAWAL',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
      ),
      jsonb_build_object('transfer_id', p_withdrawal_id::text, 'payout_id', v_row.payroll_payout_id::text, 'tx_hash', p_tx_hash,
        'network', v_row.network, 'fee_stroops', coalesce(p_fee_stroops, 0)::text)
    );
    v_unused := greatest((v_p.units + coalesce(v_p.max_fee_units, 0)) - v_row.amount, 0);
    if v_unused > 0 then
      v_fee_refund_journal := ledger.post_journal_internal(
        'REAL', 'payroll_fee_refund:' || v_p.payout_id, 'PAYROLL_FEE_REFUND',
        jsonb_build_array(
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_unused)::text, 'currency', 'USDC'),
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || v_p.business_id, 'USDC'), 'amount', v_unused::text, 'currency', 'USDC')
        ),
        jsonb_build_object('business_id', v_p.business_id, 'payout_id', v_p.payout_id::text, 'run_id', v_p.run_id::text, 'unused_fee_units', v_unused::text)
      );
    end if;
    if v_row.route = 'intents' then
      update ops.personal_withdrawals
         set state = 'ROUTING', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, updated_at = now(), failure = null
       where withdrawal_id = p_withdrawal_id;
      update ops.payroll_payouts
         set settle_journal_id = v_journal, fee_refund_journal_id = coalesce(v_fee_refund_journal, fee_refund_journal_id), tx_hash = p_tx_hash, updated_at = now()
       where payout_id = v_row.payroll_payout_id and status = 'SENDING';
      return 'OK';
    end if;
    update ops.personal_withdrawals
       set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, completed_at = now(), updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    update ops.payroll_payouts
       set status = 'COMPLETED', settle_journal_id = v_journal, fee_refund_journal_id = coalesce(v_fee_refund_journal, fee_refund_journal_id), tx_hash = p_tx_hash, completed_at = now(), updated_at = now()
     where payout_id = v_row.payroll_payout_id and status = 'SENDING';
    return 'OK';
  end if;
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

create or replace function ops.settle_route_withdrawal(
  p_withdrawal_id uuid,
  p_outcome text,
  p_destination_tx text,
  p_received text,
  p_refunded_units numeric
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_src identity.personal_accounts;
  v_p ops.payroll_payouts;
  v_refund bigint;
  v_credit numeric;
begin
  if p_outcome not in ('COMPLETED', 'REFUNDED') then return 'INVALID'; end if;
  select * into v_row from ops.personal_withdrawals where withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null or v_row.route <> 'intents' then return 'NOT_FOUND'; end if;
  if v_row.state in ('COMPLETED', 'FAILED') then return 'OK'; end if;
  if v_row.state not in ('ROUTING', 'REVIEW') or v_row.journal_id is null then return 'CONFLICT'; end if;

  if v_row.payroll_payout_id is not null then
    select * into v_p from ops.payroll_payouts where payout_id = v_row.payroll_payout_id for update;
    if p_outcome = 'COMPLETED' then
      update ops.personal_withdrawals
         set state = 'COMPLETED', destination_tx = coalesce(p_destination_tx, destination_tx), received = p_received, completed_at = now(), updated_at = now(), failure = null
       where withdrawal_id = p_withdrawal_id;
      update ops.payroll_payouts
         set status = 'COMPLETED', tx_hash = coalesce(p_destination_tx, tx_hash), completed_at = now(), updated_at = now()
       where payout_id = v_row.payroll_payout_id and status = 'SENDING';
      return 'OK';
    end if;
    v_credit := least(coalesce(p_refunded_units, v_row.amount), v_row.amount);
    if v_credit > 0 then
      v_refund := ledger.post_journal_internal(
        'REAL', 'stellar_wd_refund:' || p_withdrawal_id, 'PAYROLL_REFUND',
        jsonb_build_array(
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', (-v_credit)::text, 'currency', 'USDC'),
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || v_p.business_id, 'USDC'), 'amount', v_credit::text, 'currency', 'USDC')
        ),
        jsonb_build_object('business_id', v_p.business_id, 'payout_id', v_p.payout_id::text, 'reason', 'route_refunded')
      );
    end if;
    update ops.personal_withdrawals
       set state = 'FAILED', failure = 'refunded', refund_journal_id = v_refund, updated_at = now()
     where withdrawal_id = p_withdrawal_id;
    update ops.payroll_payouts
       set status = 'FAILED', failure = 'route_refunded', refund_journal_id = v_refund, updated_at = now()
     where payout_id = v_p.payout_id and status = 'SENDING';
    return 'OK';
  end if;

  if p_outcome = 'COMPLETED' then
    update ops.personal_withdrawals
       set state = 'COMPLETED', destination_tx = coalesce(p_destination_tx, destination_tx), received = p_received, completed_at = now(), updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    insert into infra.outbox(topic, payload)
    values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_COMPLETED', 'ref', null,
      'dedupe', 'withdrawal:' || p_withdrawal_id || ':COMPLETED',
      'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
        'destination', coalesce(left(v_row.target->>'symbol' || ' on ' || (v_row.target->>'networkName'), 60), 'External wallet'),
        'recipient', coalesce(v_row.target->>'recipient', v_row.destination), 'received', p_received,
        'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
    return 'OK';
  end if;

  select * into v_src from identity.personal_accounts pa where pa.id = v_row.source_account_id;
  v_credit := least(coalesce(p_refunded_units, v_row.amount), v_row.amount);
  v_refund := ledger.post_journal_internal(
    'REAL', 'stellar_wd_refund:' || p_withdrawal_id, 'STELLAR_WITHDRAWAL_REFUND',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', (-v_credit)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC'), 'amount', v_credit::text, 'currency', 'USDC')
    ),
    jsonb_build_object('transfer_id', p_withdrawal_id::text, 'reason', 'refunded')
  );
  update ops.personal_withdrawals
     set state = 'FAILED', failure = 'refunded', refund_journal_id = v_refund, updated_at = now()
   where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_FAILED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':FAILED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', coalesce(left(v_row.target->>'symbol' || ' on ' || (v_row.target->>'networkName'), 60), 'External wallet'),
      'recipient', coalesce(v_row.target->>'recipient', v_row.destination), 'received', null, 'refunded', true,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

drop function if exists bridge.open_payroll_payout(uuid, text, uuid, uuid, text, text, numeric, text, text);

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
    if v_exec_route = 'starknet_direct' then
      select * into v_room from ops.starknet_withdrawal_room();
    else
      select * into v_room from ops.stellar_withdrawal_room(v_exec_route);
    end if;
    if not v_room.enabled or v_total_reserve > v_room.daily_left::numeric or v_total_reserve > v_room.liquidity_left::numeric then
      return 'RAIL_BUSY';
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
    else
      insert into ops.personal_withdrawals(withdrawal_id, client_ref, uid, source_account_id, destination, route, amount, max_fee_units, network, state, hold_ref, payroll_payout_id, quote_pending)
      values (v_withdrawal, 'payroll-' || replace(p_payout_id::text, '-', ''), null, null, v_dest, v_exec_route, p_units, 0, p_network, 'QUEUED',
              'payroll_payout:' || p_payout_id, p_payout_id, false);
    end if;
  end if;
  return 'OK';
end $$;

revoke all on function ops.is_valid_payout_network(text), ops.is_valid_payout_destination(text, text),
  ops.starknet_withdrawal_room(), ops.record_starknet_funder_status(text, text, text, numeric, numeric),
  ops.network_liquidity_summary(),
  ops.request_personal_starknet_withdrawal(uuid, text, uuid, text, numeric, text),
  ops.starknet_withdrawals_due(integer), ops.payroll_intents_quotes_due(integer),
  ops.attach_payroll_intents_quote(uuid, text, text, numeric, jsonb),
  ops.mark_starknet_withdrawal_submitted(uuid, text), ops.complete_starknet_withdrawal(uuid, text, bigint),
  bridge.open_payroll_payout(uuid, text, uuid, uuid, text, text, numeric, text, text, numeric) from public;

grant execute on function ops.starknet_withdrawal_room(), ops.network_liquidity_summary(),
  ops.request_personal_starknet_withdrawal(uuid, text, uuid, text, numeric, text) to obiba_app;
grant execute on function ops.starknet_withdrawal_room(), ops.record_starknet_funder_status(text, text, text, numeric, numeric),
  ops.network_liquidity_summary(),
  ops.starknet_withdrawals_due(integer), ops.payroll_intents_quotes_due(integer),
  ops.attach_payroll_intents_quote(uuid, text, text, numeric, jsonb),
  ops.mark_starknet_withdrawal_submitted(uuid, text), ops.complete_starknet_withdrawal(uuid, text, bigint) to obiba_worker;
grant execute on function ops.starknet_withdrawal_room(), ops.network_liquidity_summary() to obiba_ops;
grant execute on function bridge.open_payroll_payout(uuid, text, uuid, uuid, text, text, numeric, text, text, numeric) to obiba_confidential_bridge, obiba_app, obiba_worker;
