create table identity.personal_accounts (
  id uuid primary key default gen_random_uuid(),
  uid text not null references identity.users(uid),
  account_type text not null check (account_type in ('CONFIDENTIAL', 'PUBLIC')),
  slot smallint not null check (slot in (1, 2)),
  label text not null check (length(trim(label)) between 1 and 48),
  status text not null default 'active' check (status in ('provisioning', 'active', 'frozen', 'closed')),
  network text not null check (network ~ '^[a-z0-9-]{2,32}$'),
  network_name text not null check (length(network_name) between 2 and 64),
  asset text not null default 'USDC' check (asset ~ '^[A-Z0-9_]{2,16}$'),
  asset_decimals smallint not null check (asset_decimals between 0 and 18),
  wallet_address text check (wallet_address is null or length(wallet_address) between 2 and 128),
  ledger_ref text check (ledger_ref is null or length(ledger_ref) between 2 and 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (uid, account_type, slot),
  check ((account_type = 'CONFIDENTIAL' and slot = 1) or (account_type = 'PUBLIC' and slot in (1, 2))),
  check ((account_type = 'CONFIDENTIAL' and ledger_ref is null) or (account_type = 'PUBLIC' and ledger_ref is not null))
);

create index personal_accounts_by_uid on identity.personal_accounts(uid, account_type, slot);
create unique index personal_accounts_ledger_ref_uniq on identity.personal_accounts(ledger_ref) where ledger_ref is not null;

create table ops.personal_account_transfers (
  id uuid primary key default gen_random_uuid(),
  uid text not null references identity.users(uid),
  client_request_id uuid,
  source_account_id uuid not null references identity.personal_accounts(id),
  destination_account_id uuid not null references identity.personal_accounts(id),
  asset text not null default 'USDC' check (asset ~ '^[A-Z0-9_]{2,16}$'),
  amount numeric(39, 0) not null check (amount > 0),
  source_decimals smallint not null check (source_decimals between 0 and 18),
  destination_amount numeric(39, 0) check (destination_amount is null or destination_amount > 0),
  destination_decimals smallint not null check (destination_decimals between 0 and 18),
  fee_amount numeric(39, 0) not null default 0 check (fee_amount >= 0),
  source_network text not null check (source_network ~ '^[a-z0-9-]{2,32}$'),
  destination_network text not null check (destination_network ~ '^[a-z0-9-]{2,32}$'),
  direction text not null check (direction in ('PUBLIC_TO_PUBLIC', 'PUBLIC_TO_CONFIDENTIAL', 'CONFIDENTIAL_TO_PUBLIC')),
  execution_method text not null check (execution_method in ('INTERNAL_LEDGER', 'ON_CHAIN_BRIDGE_SHIELD', 'CONFIDENTIAL_WITHDRAWAL')),
  status text not null check (status in ('PENDING', 'PROCESSING', 'SETTLED_AWAITING_SHIELDING', 'COMPLETED', 'FAILED', 'CANCELLED', 'RECOVERY_REQUIRED')),
  provider_ref text check (provider_ref is null or length(provider_ref) <= 200),
  source_tx_hash text check (source_tx_hash is null or length(source_tx_hash) <= 128),
  destination_tx_hash text check (destination_tx_hash is null or length(destination_tx_hash) <= 128),
  shielding_tx_hash text check (shielding_tx_hash is null or length(shielding_tx_hash) <= 128),
  journal_id bigint references ledger.journals(id),
  disclosure_accepted boolean not null default false,
  error_code text check (error_code is null or length(error_code) <= 64),
  error_message text check (error_message is null or length(error_message) <= 240),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  check (source_account_id <> destination_account_id)
);

create unique index personal_account_transfers_client_req_uniq
  on ops.personal_account_transfers(uid, client_request_id)
  where client_request_id is not null;

create index personal_account_transfers_by_uid
  on ops.personal_account_transfers(uid, created_at desc);

create index personal_account_transfers_by_account
  on ops.personal_account_transfers(source_account_id, destination_account_id, created_at desc);

create function ledger.personal_account_balance(p_personal_account_id uuid)
returns table (posted numeric, held numeric, available numeric)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_ref text;
  v_asset text;
  v_type text;
begin
  select ledger_ref, asset, account_type
    into v_ref, v_asset, v_type
    from identity.personal_accounts
   where id = p_personal_account_id
     and uid = ops.current_uid();
  if not found then
    raise exception 'personal account not found' using errcode = 'no_data_found';
  end if;
  if v_type <> 'PUBLIC' or v_ref is null then
    return query select 0::numeric, 0::numeric, 0::numeric;
    return;
  end if;
  return query
    select coalesce(b.posted, 0::numeric), coalesce(b.held, 0::numeric), coalesce(b.posted - b.held, 0::numeric)
      from ledger.accounts a
      join ledger.balances b on b.account_id = a.id
     where a.domain = 'REAL'
       and a.kind = 'WALLET'
       and a.ref = v_ref
       and a.currency = v_asset;
  if not found then
    return query select 0::numeric, 0::numeric, 0::numeric;
  end if;
end $$;

create function ledger.personal_account_activity(p_personal_account_id uuid, p_limit integer default 20, p_before bigint default null)
returns table (
  journal_id bigint,
  kind text,
  amount text,
  currency text,
  created_at timestamptz,
  tx_hash text,
  counterparty text,
  transfer_id text
)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_ref text;
  v_asset text;
  v_type text;
begin
  select ledger_ref, asset, account_type
    into v_ref, v_asset, v_type
    from identity.personal_accounts
   where id = p_personal_account_id
     and uid = ops.current_uid();
  if not found or v_type <> 'PUBLIC' or v_ref is null then
    return;
  end if;
  return query
    select j.id,
           j.kind,
           e.amount::text,
           e.currency,
           j.created_at,
           j.source->>'tx_hash',
           coalesce(j.source->>'counterparty_label', j.source->>'counterparty', j.source->>'to_account', j.source->>'from_account'),
           j.source->>'transfer_id'
      from ledger.accounts a
      join ledger.entries e on e.account_id = a.id
      join ledger.journals j on j.id = e.journal_id
     where a.domain = 'REAL'
       and a.kind = 'WALLET'
       and a.ref = v_ref
       and a.currency = v_asset
       and (p_before is null or j.id < p_before)
     order by j.id desc
     limit least(greatest(coalesce(p_limit, 20), 1), 100);
end $$;

create function ledger.transfer_personal_public(
  p_transfer_id uuid,
  p_source_account_id uuid,
  p_destination_account_id uuid,
  p_amount numeric,
  p_source jsonb default '{}'::jsonb
)
returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
  v_src record;
  v_dst record;
  v_src_ledger bigint;
  v_dst_ledger bigint;
  v_first bigint;
  v_second bigint;
  v_avail numeric;
  v_journal bigint;
begin
  if p_source_account_id = p_destination_account_id then
    raise exception 'same_account' using errcode = 'check_violation';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount <> trunc(p_amount) then
    raise exception 'invalid_amount' using errcode = 'check_violation';
  end if;

  select * into v_src from identity.personal_accounts where id = p_source_account_id and uid = v_uid;
  if not found then
    raise exception 'source_not_found' using errcode = 'no_data_found';
  end if;
  select * into v_dst from identity.personal_accounts where id = p_destination_account_id and uid = v_uid;
  if not found then
    raise exception 'destination_not_found' using errcode = 'no_data_found';
  end if;

  if v_src.account_type <> 'PUBLIC' or v_dst.account_type <> 'PUBLIC' then
    raise exception 'not_public_to_public' using errcode = 'check_violation';
  end if;
  if v_src.status <> 'active' or v_dst.status <> 'active' then
    raise exception 'account_not_active' using errcode = 'check_violation';
  end if;
  if v_src.network <> v_dst.network or v_src.asset <> v_dst.asset then
    raise exception 'network_or_asset_mismatch' using errcode = 'check_violation';
  end if;

  v_src_ledger := ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, v_src.asset);
  v_dst_ledger := ledger.ensure_account('REAL', 'WALLET', v_dst.ledger_ref, v_dst.asset);

  v_first := least(v_src_ledger, v_dst_ledger);
  v_second := greatest(v_src_ledger, v_dst_ledger);
  perform 1 from ledger.balances where account_id = v_first for update;
  if v_second <> v_first then
    perform 1 from ledger.balances where account_id = v_second for update;
  end if;

  select posted - held into v_avail from ledger.balances where account_id = v_src_ledger;
  if coalesce(v_avail, 0) < p_amount then
    raise exception 'insufficient_funds' using errcode = 'check_violation';
  end if;

  v_journal := ledger.post_journal_internal(
    'REAL',
    'pat:' || p_transfer_id::text,
    'PERSONAL_ACCOUNT_TRANSFER',
    jsonb_build_array(
      jsonb_build_object('account_id', v_src_ledger, 'amount', (-p_amount)::text, 'currency', v_src.asset),
      jsonb_build_object('account_id', v_dst_ledger, 'amount', p_amount::text, 'currency', v_dst.asset)
    ),
    coalesce(p_source, '{}'::jsonb) || jsonb_build_object(
      'transfer_id', p_transfer_id::text,
      'source_account_id', p_source_account_id::text,
      'destination_account_id', p_destination_account_id::text,
      'from_account', v_src.label,
      'to_account', v_dst.label
    )
  );
  return v_journal;
end $$;

alter table identity.personal_accounts enable row level security;
alter table ops.personal_account_transfers enable row level security;

create policy app_own on identity.personal_accounts
  for all to obiba_app
  using (uid = ops.current_uid())
  with check (uid = ops.current_uid());

create policy app_own on ops.personal_account_transfers
  for all to obiba_app
  using (uid = ops.current_uid())
  with check (uid = ops.current_uid());

create policy worker_all on identity.personal_accounts for all to obiba_worker using (true) with check (true);
create policy worker_all on ops.personal_account_transfers for all to obiba_worker using (true) with check (true);
create policy ops_read on identity.personal_accounts for select to obiba_ops using (true);
create policy ops_read on ops.personal_account_transfers for select to obiba_ops using (true);

grant select, insert, update on identity.personal_accounts to obiba_app, obiba_worker;
grant select, insert, update on ops.personal_account_transfers to obiba_app, obiba_worker;
grant select on identity.personal_accounts, ops.personal_account_transfers to obiba_ops;
grant execute on function
  ledger.personal_account_balance(uuid),
  ledger.personal_account_activity(uuid, integer, bigint),
  ledger.transfer_personal_public(uuid, uuid, uuid, numeric, jsonb)
  to obiba_app, obiba_worker;
