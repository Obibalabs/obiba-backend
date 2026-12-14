create index if not exists personal_account_transfers_uid_cursor
  on ops.personal_account_transfers(uid, created_at desc, id desc);

create function ledger.personal_account_balances_for_user()
returns table (
  personal_account_id uuid,
  posted numeric,
  held numeric,
  available numeric
)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select
    pa.id as personal_account_id,
    coalesce(b.posted, 0::numeric) as posted,
    coalesce(b.held, 0::numeric) as held,
    coalesce(b.posted - b.held, 0::numeric) as available
  from identity.personal_accounts pa
  left join ledger.accounts a
    on a.domain = 'REAL'
   and a.kind = 'WALLET'
   and a.ref = pa.ledger_ref
   and a.currency = pa.asset
  left join ledger.balances b
    on b.account_id = a.id
  where pa.uid = ops.current_uid()
    and pa.account_type = 'PUBLIC'
    and pa.ledger_ref is not null;
$$;

create function ledger.personal_unified_activity(
  p_limit integer default 25,
  p_before_at timestamptz default null,
  p_before_id text default null
)
returns table (
  item_id text,
  account_id uuid,
  account_label text,
  account_type text,
  counterparty_account_id uuid,
  counterparty_account_label text,
  counterparty_label text,
  kind text,
  direction text,
  status text,
  amount text,
  fee_amount text,
  asset text,
  decimals smallint,
  network text,
  tx_hash text,
  transfer_id text,
  error_message text,
  created_at timestamptz,
  completed_at timestamptz
)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
  v_lim integer := greatest(1, least(coalesce(p_limit, 25), 100));
begin
  if v_uid is null then
    return;
  end if;
  return query
  with ledger_rows as (
    select
      ('j:' || e.id::text) as item_id,
      pa.id as account_id,
      pa.label as account_label,
      pa.account_type as account_type,
      null::uuid as counterparty_account_id,
      null::text as counterparty_account_label,
      nullif(j.source ->> 'counterparty_label', '') as counterparty_label,
      j.kind as kind,
      case when e.amount > 0 then 'IN' else 'OUT' end as direction,
      'COMPLETED'::text as status,
      abs(e.amount)::text as amount,
      '0'::text as fee_amount,
      e.currency as asset,
      pa.asset_decimals as decimals,
      pa.network as network,
      nullif(j.source ->> 'tx_hash', '') as tx_hash,
      nullif(j.source ->> 'transfer_id', '') as transfer_id,
      null::text as error_message,
      j.created_at as created_at,
      j.created_at as completed_at
    from identity.personal_accounts pa
    join ledger.accounts a
      on a.domain = 'REAL'
     and a.kind = 'WALLET'
     and a.ref = pa.ledger_ref
     and a.currency = pa.asset
    join ledger.entries e
      on e.account_id = a.id
    join ledger.journals j
      on j.id = e.journal_id
    where pa.uid = v_uid
      and pa.account_type = 'PUBLIC'
      and pa.ledger_ref is not null
      and not exists (
        select 1
          from ops.personal_account_transfers pat
         where pat.uid = v_uid
           and pat.journal_id = j.id
      )
  ),
  transfer_rows as (
    select
      ('tr:' || t.id::text) as item_id,
      t.source_account_id as account_id,
      src.label as account_label,
      src.account_type as account_type,
      t.destination_account_id as counterparty_account_id,
      dst.label as counterparty_account_label,
      dst.label as counterparty_label,
      'INTERNAL_TRANSFER'::text as kind,
      'SELF'::text as direction,
      t.status as status,
      t.amount::text as amount,
      t.fee_amount::text as fee_amount,
      t.asset as asset,
      t.source_decimals as decimals,
      t.source_network as network,
      coalesce(t.shielding_tx_hash, t.destination_tx_hash, t.source_tx_hash) as tx_hash,
      t.id::text as transfer_id,
      t.error_message as error_message,
      t.created_at as created_at,
      t.completed_at as completed_at
    from ops.personal_account_transfers t
    join identity.personal_accounts src on src.id = t.source_account_id
    join identity.personal_accounts dst on dst.id = t.destination_account_id
    where t.uid = v_uid
  ),
  combined as (
    select * from ledger_rows
    union all
    select * from transfer_rows
  )
  select *
    from combined c
   where (
     p_before_at is null
     or c.created_at < p_before_at
     or (c.created_at = p_before_at and (p_before_id is null or c.item_id < p_before_id))
   )
   order by c.created_at desc, c.item_id desc
   limit v_lim;
end $$;

grant execute on function ledger.personal_account_balances_for_user() to obiba_app, obiba_worker;
grant execute on function ledger.personal_unified_activity(integer, timestamptz, text) to obiba_app, obiba_worker;

alter table ops.businesses
  add column if not exists privacy_mode text not null default 'PUBLIC' check (privacy_mode in ('PUBLIC', 'CONFIDENTIAL')),
  add column if not exists confidential_account_ref text check (confidential_account_ref is null or length(confidential_account_ref) between 2 and 128);

create or replace function ops.business_profile_json(b ops.businesses)
returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object(
    'businessId', b.business_id,
    'name', b.name,
    'legalName', b.legal_name,
    'category', b.category,
    'city', b.city,
    'supportEmail', b.support_email,
    'prefix', b.prefix,
    'ownerAccount', b.owner_account,
    'since', to_char(b.created_at, 'YYYY-MM-DD'),
    'privacyMode', b.privacy_mode,
    'confidentialAccountRef', b.confidential_account_ref
  );
$$;

drop function if exists ops.create_business(text, text, text, text, text, text, text, text);

create function ops.create_business(
  p_business_id text,
  p_creation_key text,
  p_name text,
  p_legal_name text,
  p_category text,
  p_city text,
  p_support_email text,
  p_prefix text,
  p_privacy_mode text default 'PUBLIC'
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_account text;
  v_existing text;
  v_mode text := upper(coalesce(nullif(trim(p_privacy_mode), ''), 'PUBLIC'));
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if v_mode not in ('PUBLIC', 'CONFIDENTIAL') then raise exception 'BUSINESS_PRIVACY_INVALID'; end if;
  perform pg_advisory_xact_lock(hashtext('ops.create_business:' || v_me));
  select b.business_id into v_existing from ops.businesses b where b.owner_uid = v_me and b.creation_key = p_creation_key;
  if v_existing is not null then return v_existing; end if;
  select a.account_id into v_account from chain.accounts a where a.uid = v_me and a.status = 'active';
  if v_account is null then raise exception 'COMMERCE_NO_ACCOUNT'; end if;
  if (select count(*) from ops.businesses b where b.owner_uid = v_me) >= 5 then raise exception 'BUSINESS_LIMIT'; end if;
  insert into ops.businesses(business_id, owner_uid, owner_account, name, legal_name, category, city, support_email, prefix, creation_key, privacy_mode)
  values (p_business_id, v_me, v_account, p_name, p_legal_name, p_category, p_city, p_support_email, p_prefix, p_creation_key, v_mode);
  insert into ops.business_members(business_id, uid, role, added_by) values (p_business_id, v_me, 'admin', v_me);
  return p_business_id;
end;
$$;

create table ops.business_privacy_transitions (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references ops.businesses(business_id),
  client_request_id uuid,
  requested_by text not null references identity.users(uid),
  from_mode text not null check (from_mode in ('PUBLIC', 'CONFIDENTIAL')),
  to_mode text not null check (to_mode in ('PUBLIC', 'CONFIDENTIAL')),
  status text not null check (status in ('REQUESTED', 'PROVISIONING', 'AWAITING_SETTLEMENT', 'COMPLETED', 'FAILED', 'CANCELLED', 'RECOVERY_REQUIRED')),
  disclosure_accepted boolean not null default false,
  fund_handling text not null default 'NONE' check (fund_handling in ('NONE', 'MIGRATE_FUNDS', 'KEEP_FUNDS_SEPARATE')),
  existing_public_balance numeric(39, 0) not null default 0 check (existing_public_balance >= 0),
  existing_confidential_balance numeric(39, 0) not null default 0 check (existing_confidential_balance >= 0),
  confidential_account_ref text check (confidential_account_ref is null or length(confidential_account_ref) between 2 and 128),
  settlement_tx_hash text check (settlement_tx_hash is null or length(settlement_tx_hash) <= 128),
  shielding_tx_hash text check (shielding_tx_hash is null or length(shielding_tx_hash) <= 128),
  verified_at timestamptz,
  failure_code text check (failure_code is null or length(failure_code) <= 64),
  failure_reason text check (failure_reason is null or length(failure_reason) <= 240),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  check (from_mode <> to_mode)
);

create unique index business_privacy_transitions_active_uniq
  on ops.business_privacy_transitions(business_id)
  where status in ('REQUESTED', 'PROVISIONING', 'AWAITING_SETTLEMENT', 'RECOVERY_REQUIRED');

create unique index business_privacy_transitions_req_uniq
  on ops.business_privacy_transitions(business_id, client_request_id)
  where client_request_id is not null;

create index business_privacy_transitions_recent
  on ops.business_privacy_transitions(business_id, created_at desc);

create function ops.set_business_privacy_mode(
  p_business_id text,
  p_target_mode text,
  p_confidential_ref text default null
)
returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_mode text := upper(trim(coalesce(p_target_mode, '')));
  v_row ops.businesses;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if v_mode not in ('PUBLIC', 'CONFIDENTIAL') then raise exception 'BUSINESS_PRIVACY_INVALID'; end if;
  select * into v_row from ops.businesses b where b.business_id = p_business_id for update;
  if v_row.business_id is null or not ops.business_can(p_business_id, v_me, 'treasury.manage') then
    raise exception 'BUSINESS_FORBIDDEN';
  end if;
  update ops.businesses
     set privacy_mode = v_mode,
         confidential_account_ref = coalesce(p_confidential_ref, confidential_account_ref)
   where business_id = p_business_id
  returning * into v_row;
  return ops.business_profile_json(v_row);
end;
$$;

create function ops.business_privacy_context(
  p_business_id text,
  p_require_manage boolean default false,
  p_for_update boolean default false
)
returns table (
  business_id text,
  owner_uid text,
  owner_account text,
  name text,
  privacy_mode text,
  confidential_account_ref text,
  can_switch boolean,
  open_payment_links integer,
  public_balance numeric
)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_row ops.businesses;
  v_view boolean;
  v_manage boolean;
  v_open integer;
  v_pub numeric;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if p_for_update then
    select * into v_row from ops.businesses b where b.business_id = p_business_id for update;
  else
    select * into v_row from ops.businesses b where b.business_id = p_business_id;
  end if;
  if v_row.business_id is null then raise exception 'BUSINESS_NOT_FOUND'; end if;
  v_view := ops.business_can(p_business_id, v_me, 'business.view');
  v_manage := ops.business_can(p_business_id, v_me, 'treasury.manage');
  if not v_view or (p_require_manage and not v_manage) then
    raise exception 'BUSINESS_FORBIDDEN';
  end if;
  select count(*)::integer into v_open
    from ops.checkouts c
   where c.business_id = p_business_id
     and c.status = 'OPEN'
     and c.expires_at > now();
  select coalesce(b.posted - b.held, 0::numeric) into v_pub
    from ledger.accounts a
    join ledger.balances b on b.account_id = a.id
   where a.domain = 'REAL'
     and a.kind = 'WALLET'
     and a.ref = 'biz:' || p_business_id
     and a.currency = 'USDC';
  return query select
    v_row.business_id,
    v_row.owner_uid,
    v_row.owner_account,
    v_row.name,
    v_row.privacy_mode,
    v_row.confidential_account_ref,
    v_manage,
    coalesce(v_open, 0),
    coalesce(v_pub, 0::numeric);
end;
$$;

grant execute on function ops.business_privacy_context(text, boolean, boolean) to obiba_app;
grant execute on function ops.create_business(text, text, text, text, text, text, text, text, text) to obiba_app;
grant execute on function ops.set_business_privacy_mode(text, text, text) to obiba_app;
grant select, insert, update on ops.business_privacy_transitions to obiba_app, obiba_worker;
grant select on ops.business_privacy_transitions to obiba_ops;
