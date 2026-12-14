alter table identity.personal_accounts
  drop constraint if exists personal_accounts_status_check;

update identity.personal_accounts
   set status = case lower(status)
     when 'provisioning' then 'CREATING'
     when 'active' then 'ACTIVE'
     when 'frozen' then 'SUSPENDED'
     when 'closed' then 'ARCHIVED'
     when 'inactive' then 'INACTIVE'
     when 'deletion_pending' then 'DELETION_PENDING'
     when 'archived' then 'ARCHIVED'
     when 'suspended' then 'SUSPENDED'
     when 'creating' then 'CREATING'
     else 'ACTIVE'
   end;

alter table identity.personal_accounts
  alter column status set default 'ACTIVE',
  add constraint personal_accounts_status_check
    check (status in ('CREATING', 'ACTIVE', 'INACTIVE', 'SUSPENDED', 'DELETION_PENDING', 'ARCHIVED'));

alter table identity.personal_accounts
  drop constraint if exists personal_accounts_uid_account_type_slot_key;

create unique index if not exists personal_accounts_active_slot_uniq
  on identity.personal_accounts(uid, account_type, slot)
  where status <> 'ARCHIVED';

alter table identity.personal_accounts
  add column if not exists deactivated_at timestamptz,
  add column if not exists suspended_at timestamptz,
  add column if not exists deletion_requested_at timestamptz,
  add column if not exists archived_at timestamptz,
  add column if not exists status_reason text check (status_reason is null or length(status_reason) <= 240);

create table if not exists identity.personal_account_events (
  id bigserial primary key,
  account_id uuid not null references identity.personal_accounts(id),
  uid text not null references identity.users(uid),
  event_type text not null check (event_type in ('CREATED', 'ACTIVATED', 'RENAMED', 'DEACTIVATED', 'REACTIVATED', 'SUSPENDED', 'DELETION_REQUESTED', 'DELETION_CANCELLED', 'ARCHIVED')),
  from_status text,
  to_status text,
  from_label text,
  to_label text,
  reason text check (reason is null or length(reason) <= 240),
  created_at timestamptz not null default now()
);

create index if not exists personal_account_events_by_account
  on identity.personal_account_events(account_id, id desc);

drop trigger if exists personal_account_events_append_only on identity.personal_account_events;
create trigger personal_account_events_append_only
  before update or delete on identity.personal_account_events
  for each statement execute function infra.reject_mutation();

alter table identity.personal_account_events enable row level security;

drop policy if exists app_own on identity.personal_account_events;
create policy app_own on identity.personal_account_events
  for all to obiba_app
  using (uid = ops.current_uid())
  with check (uid = ops.current_uid());

drop policy if exists worker_all on identity.personal_account_events;
create policy worker_all on identity.personal_account_events
  for all to obiba_worker using (true) with check (true);

drop policy if exists ops_read on identity.personal_account_events;
create policy ops_read on identity.personal_account_events
  for select to obiba_ops using (true);

grant select, insert on identity.personal_account_events to obiba_app, obiba_worker;
grant usage on sequence identity.personal_account_events_id_seq to obiba_app, obiba_worker;
grant select on identity.personal_account_events to obiba_ops;

create or replace function ledger.transfer_personal_public(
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
  if v_src.status <> 'ACTIVE' or v_dst.status <> 'ACTIVE' then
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
