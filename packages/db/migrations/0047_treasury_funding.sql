create table ops.treasury_fundings (
  funding_id uuid primary key,
  business_id text not null references ops.businesses(business_id),
  client_id text not null check (client_id ~ '^[A-Za-z0-9_.:-]{8,128}$'),
  source_account_id uuid not null references identity.personal_accounts(id),
  units numeric(39, 0) not null check (units > 0 and units <= 1000000000000000),
  note text check (note is null or (length(note) <= 140 and note !~ '[\r\n<>]')),
  state text not null check (state in ('PENDING', 'COMPLETED', 'FAILED')),
  debit_journal_id bigint not null references ledger.journals(id),
  settle_journal_id bigint references ledger.journals(id),
  return_journal_id bigint references ledger.journals(id),
  treasury_transfer_id uuid,
  failure text check (failure is null or failure ~ '^[a-z_]{2,48}$'),
  created_by text not null references identity.users(uid),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (business_id, client_id),
  check ((state = 'COMPLETED') = (settle_journal_id is not null and treasury_transfer_id is not null)),
  check ((state = 'FAILED') = (failure is not null and return_journal_id is not null))
);
create index treasury_fundings_pending on ops.treasury_fundings(created_at) where state = 'PENDING';
create index treasury_fundings_by_source on ops.treasury_fundings(source_account_id, created_at desc);
alter table ops.treasury_fundings enable row level security;
create policy app_own on ops.treasury_fundings for select to obiba_app using (created_by = ops.current_uid());
create policy ops_read on ops.treasury_fundings for select to obiba_ops using (true);
grant select on ops.treasury_fundings to obiba_app, obiba_ops;

create function bridge.begin_treasury_funding(
  p_funding_id uuid,
  p_uid text,
  p_business_id text,
  p_source_account_id uuid,
  p_client_id text,
  p_units numeric,
  p_note text
)
returns table(status text, funding_id uuid, state text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_biz ops.businesses;
  v_prior ops.treasury_fundings;
  v_src identity.personal_accounts;
  v_src_ledger bigint;
  v_clearing bigint;
  v_bal ledger.balances;
  v_journal bigint;
  v_outcome text;
begin
  if p_uid is null or not exists (select 1 from identity.users u where u.uid = p_uid) then
    return query select 'FORBIDDEN'::text, null::uuid, null::text; return;
  end if;
  if p_units is null or p_units <= 0 or p_units <> trunc(p_units) or p_units > 1000000000000000
     or p_client_id is null or p_client_id !~ '^[A-Za-z0-9_.:-]{8,128}$' then
    return query select 'INVALID'::text, null::uuid, null::text; return;
  end if;
  select * into v_biz from ops.businesses b where b.business_id = p_business_id;
  if v_biz.business_id is null or v_biz.owner_uid <> p_uid then
    return query select 'FORBIDDEN'::text, null::uuid, null::text; return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('treasury_funding:' || p_business_id, 0));
  select * into v_prior from ops.treasury_fundings x where x.business_id = p_business_id and x.client_id = p_client_id;
  if v_prior.funding_id is not null then
    return query select case when v_prior.created_by = p_uid and v_prior.units = p_units and v_prior.source_account_id = p_source_account_id
                             then 'OK' else 'CONFLICT' end,
                        v_prior.funding_id, v_prior.state;
    return;
  end if;

  select * into v_src from identity.personal_accounts pa
   where pa.id = p_source_account_id and pa.uid = p_uid and pa.status <> 'ARCHIVED'
   for update;
  v_outcome := case
    when v_src.id is null then 'SOURCE_NOT_FOUND'
    when v_src.account_type <> 'PUBLIC' or v_src.ledger_ref is null or left(v_src.ledger_ref, 7) = 'wallet:' then 'SOURCE_UNSUPPORTED'
    when v_src.status <> 'ACTIVE' then 'SOURCE_INACTIVE'
    when v_src.asset <> 'USDC' or v_src.asset_decimals <> 6 then 'ASSET_UNSUPPORTED'
  end;
  if v_outcome is null then
    v_src_ledger := ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC');
    select * into v_bal from ledger.balances b where b.account_id = v_src_ledger for update;
    if v_bal.posted - v_bal.held < p_units then v_outcome := 'INSUFFICIENT_FUNDS'; end if;
  end if;
  if v_outcome is not null then
    return query select v_outcome, null::uuid, null::text; return;
  end if;

  v_clearing := ledger.ensure_account('REAL', 'CLEARING', 'treasury_funding:' || p_business_id, 'USDC');
  v_journal := ledger.post_journal_internal(
    'REAL',
    'treasury_funding:' || p_funding_id,
    'TREASURY_FUNDING',
    jsonb_build_array(
      jsonb_build_object('account_id', v_src_ledger, 'amount', (-p_units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', v_clearing, 'amount', p_units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', p_business_id, 'transfer_id', p_funding_id::text,
                       'counterparty_label', left(v_biz.name, 48) || ' Treasury', 'destination', 'BUSINESS_TREASURY')
  );
  insert into ops.treasury_fundings(funding_id, business_id, client_id, source_account_id, units, note, state, debit_journal_id, created_by)
  values (p_funding_id, p_business_id, p_client_id, p_source_account_id, p_units, p_note, 'PENDING', v_journal, p_uid);
  return query select 'OK'::text, p_funding_id, 'PENDING'::text;
end $$;

create function bridge.pending_treasury_fundings(p_limit integer, p_min_age_seconds integer)
returns table(funding_id uuid, business_id text, business_name text, client_id text, units text, note text, created_by text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.funding_id, x.business_id, b.name, x.client_id, x.units::text, x.note, x.created_by
    from ops.treasury_fundings x join ops.businesses b on b.business_id = x.business_id
   where x.state = 'PENDING' and x.created_at <= now() - make_interval(secs => greatest(p_min_age_seconds, 0))
   order by x.created_at limit least(greatest(p_limit, 1), 100);
$$;

create function bridge.complete_treasury_funding(p_funding_id uuid, p_transfer_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.treasury_fundings;
  v_clearing bigint;
  v_treasury bigint;
  v_journal bigint;
begin
  select * into v_row from ops.treasury_fundings x where x.funding_id = p_funding_id for update;
  if v_row.funding_id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'COMPLETED' then return case when v_row.treasury_transfer_id = p_transfer_id then 'OK' else 'CONFLICT' end; end if;
  if v_row.state <> 'PENDING' then return v_row.state; end if;
  v_clearing := ledger.ensure_account('REAL', 'CLEARING', 'treasury_funding:' || v_row.business_id, 'USDC');
  v_treasury := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || v_row.business_id, 'USDC');
  v_journal := ledger.post_journal_internal(
    'REAL',
    'treasury_funding_settle:' || p_funding_id,
    'TREASURY_FUNDING_SETTLED',
    jsonb_build_array(
      jsonb_build_object('account_id', v_clearing, 'amount', (-v_row.units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', v_treasury, 'amount', v_row.units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', v_row.business_id, 'funding_id', p_funding_id::text, 'treasury_transfer_id', p_transfer_id::text)
  );
  update ops.treasury_fundings
     set state = 'COMPLETED', settle_journal_id = v_journal, treasury_transfer_id = p_transfer_id, completed_at = now(), updated_at = now()
   where treasury_fundings.funding_id = p_funding_id;
  return 'OK';
end $$;

create function bridge.fail_treasury_funding(p_funding_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.treasury_fundings;
  v_src identity.personal_accounts;
  v_clearing bigint;
  v_src_ledger bigint;
  v_journal bigint;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then raise exception 'invalid reason' using errcode = 'check_violation'; end if;
  select * into v_row from ops.treasury_fundings x where x.funding_id = p_funding_id for update;
  if v_row.funding_id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'FAILED' then return 'OK'; end if;
  if v_row.state <> 'PENDING' then return v_row.state; end if;
  select * into v_src from identity.personal_accounts pa where pa.id = v_row.source_account_id;
  v_clearing := ledger.ensure_account('REAL', 'CLEARING', 'treasury_funding:' || v_row.business_id, 'USDC');
  v_src_ledger := ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC');
  v_journal := ledger.post_journal_internal(
    'REAL',
    'treasury_funding_return:' || p_funding_id,
    'TREASURY_FUNDING_RETURNED',
    jsonb_build_array(
      jsonb_build_object('account_id', v_clearing, 'amount', (-v_row.units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', v_src_ledger, 'amount', v_row.units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', v_row.business_id, 'transfer_id', p_funding_id::text, 'reason', p_reason)
  );
  update ops.treasury_fundings
     set state = 'FAILED', failure = p_reason, return_journal_id = v_journal, updated_at = now()
   where treasury_fundings.funding_id = p_funding_id;
  return 'OK';
end $$;

revoke all on function bridge.begin_treasury_funding(uuid, text, text, uuid, text, numeric, text), bridge.pending_treasury_fundings(integer, integer),
  bridge.complete_treasury_funding(uuid, uuid), bridge.fail_treasury_funding(uuid, text) from public;
grant execute on function bridge.begin_treasury_funding(uuid, text, text, uuid, text, numeric, text), bridge.pending_treasury_fundings(integer, integer),
  bridge.complete_treasury_funding(uuid, uuid), bridge.fail_treasury_funding(uuid, text) to obiba_confidential_bridge;
