create table ops.record_access (
  access_id uuid primary key,
  uid text not null references identity.users(uid),
  business_id text references ops.businesses(business_id),
  auditor_uid text references identity.users(uid),
  auditor_email text check (auditor_email = lower(auditor_email) and length(auditor_email) between 5 and 254),
  auditor_label text not null check (length(auditor_label) between 2 and 254),
  records_from timestamptz not null,
  records_to timestamptz not null,
  link_hash bytea not null unique check (length(link_hash) = 32),
  approved_with text not null check (length(approved_with) between 8 and 1400),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  cancelled_at timestamptz,
  cancelled_by text references identity.users(uid),
  check ((auditor_uid is null) <> (auditor_email is null)),
  check (auditor_uid is distinct from uid),
  check (records_to > records_from and records_to <= records_from + interval '367 days'),
  check (expires_at > created_at and expires_at <= created_at + interval '91 days'),
  check ((cancelled_at is null) = (cancelled_by is null))
);
create index record_access_personal on ops.record_access(uid, created_at desc) where business_id is null;
create index record_access_business on ops.record_access(business_id, created_at desc) where business_id is not null;

create table ops.record_access_events (
  id bigserial primary key,
  access_id uuid not null references ops.record_access(access_id),
  kind text not null check (kind in ('GRANTED', 'VIEWED', 'REFUSED', 'CANCELLED')),
  uid text not null references identity.users(uid),
  reason text check (reason in ('ACCOUNT', 'EXPIRED', 'CANCELLED', 'DATES', 'PAUSED')),
  records_from timestamptz,
  records_to timestamptz,
  created_at timestamptz not null default now(),
  check ((kind = 'REFUSED') = (reason is not null))
);
create index record_access_events_by_access on ops.record_access_events(access_id, id desc);

create function ops.record_access_events_kept()
returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  raise exception 'record access history is permanent' using errcode = 'check_violation';
end $$;
create trigger record_access_events_append_only before update or delete on ops.record_access_events
  for each row execute function ops.record_access_events_kept();

create function ops.record_access_frozen()
returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' or old.cancelled_at is not null
     or to_jsonb(new) - 'cancelled_at' - 'cancelled_by' <> to_jsonb(old) - 'cancelled_at' - 'cancelled_by' then
    raise exception 'record access can only be cancelled' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger record_access_only_cancelled before update or delete on ops.record_access
  for each row execute function ops.record_access_frozen();

create function ops.may_share_records(p_uid text, p_business_id text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from identity.users u where u.uid = p_uid and u.status = 'active') and not ops.recovery_open(p_uid)
     and (p_business_id is null or (ops.business_can(p_business_id, p_uid, 'treasury.manage') and ops.business_can(p_business_id, p_uid, 'payroll.approve')));
$$;

create function ops.record_access_auditor(p_handle text)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select u.uid from identity.users u where ops.current_uid() is not null and u.handle = p_handle and u.status = 'active';
$$;

create function ops.grant_record_access(p_access_id uuid, p_business_id text, p_auditor_uid text, p_auditor_email text, p_label text,
  p_from timestamptz, p_to timestamptz, p_link_hash bytea, p_credential text, p_expires_at timestamptz)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
begin
  if v_me is null or not ops.may_share_records(v_me, p_business_id) then return 'FORBIDDEN'; end if;
  if not exists (select 1 from identity.passkeys k where k.uid = v_me and k.credential_id = p_credential and k.status = 'active' and (k.usable_at is null or k.usable_at <= now())) then return 'FORBIDDEN'; end if;
  if p_auditor_uid = v_me or p_auditor_email = (select lower(u.email) from identity.users u where u.uid = v_me) then return 'SELF'; end if;
  perform pg_advisory_xact_lock(hashtextextended('record_access:' || coalesce(p_business_id, v_me), 0));
  if (select count(*) from ops.record_access a where a.cancelled_at is null and a.expires_at > now()
       and case when p_business_id is null then a.business_id is null and a.uid = v_me else a.business_id = p_business_id end) >= 20 then return 'LIMIT'; end if;
  insert into ops.record_access(access_id, uid, business_id, auditor_uid, auditor_email, auditor_label, records_from, records_to, link_hash, approved_with, expires_at)
  values (p_access_id, v_me, p_business_id, p_auditor_uid, p_auditor_email, p_label, p_from, p_to, p_link_hash, p_credential, p_expires_at);
  insert into ops.record_access_events(access_id, kind, uid, records_from, records_to) values (p_access_id, 'GRANTED', v_me, p_from, p_to);
  return 'OK';
end $$;

create function ops.my_record_access(p_business_id text)
returns table(access_id uuid, auditor text, records_from timestamptz, records_to timestamptz, created_at timestamptz, expires_at timestamptz, state text, views bigint, last_views timestamptz[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.access_id, a.auditor_label, a.records_from, a.records_to, a.created_at, a.expires_at,
         case when a.cancelled_at is not null then 'CANCELLED' when a.expires_at <= now() then 'EXPIRED' else 'ACTIVE' end,
         (select count(*) from ops.record_access_events e where e.access_id = a.access_id and e.kind = 'VIEWED'),
         array(select e.created_at from ops.record_access_events e where e.access_id = a.access_id and e.kind = 'VIEWED' order by e.id desc limit 10)
    from ops.record_access a
   where case when p_business_id is null then a.business_id is null and a.uid = ops.current_uid()
              else a.business_id = p_business_id and ops.business_can(p_business_id, ops.current_uid(), 'treasury.manage') and ops.business_can(p_business_id, ops.current_uid(), 'payroll.approve') end
   order by a.created_at desc limit 200;
$$;

create function ops.cancel_record_access(p_access_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_row ops.record_access;
begin
  select * into v_row from ops.record_access a where a.access_id = p_access_id for update;
  if v_row.access_id is null or v_me is null then return 'NOT_FOUND'; end if;
  if v_row.uid <> v_me and (v_row.business_id is null or not ops.business_can(v_row.business_id, v_me, 'treasury.manage')) then return 'NOT_FOUND'; end if;
  if v_row.cancelled_at is not null then return 'OK'; end if;
  update ops.record_access set cancelled_at = now(), cancelled_by = v_me where access_id = p_access_id;
  insert into ops.record_access_events(access_id, kind, uid) values (p_access_id, 'CANCELLED', v_me);
  return 'OK';
end $$;

create function ops.open_record_access(p_link_hash bytea, p_verified_email text, p_from timestamptz, p_to timestamptz)
returns table(status text, access_id uuid, owner_uid text, business_id text, owner_name text, records_from timestamptz, records_to timestamptz, expires_at timestamptz)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_row ops.record_access;
  v_reason text;
  v_from timestamptz;
  v_to timestamptz;
begin
  select * into v_row from ops.record_access a where a.link_hash = p_link_hash for share;
  if v_row.access_id is null or v_me is null then return query select 'NOT_FOUND', null::uuid, null::text, null::text, null::text, null::timestamptz, null::timestamptz, null::timestamptz; return; end if;
  v_from := coalesce(p_from, v_row.records_from);
  v_to := coalesce(p_to, v_row.records_to);
  v_reason := case
    when not coalesce(v_row.auditor_uid = v_me, v_row.auditor_email = lower(p_verified_email), false) then 'ACCOUNT'
    when v_row.cancelled_at is not null then 'CANCELLED'
    when v_row.expires_at <= now() then 'EXPIRED'
    when not ops.may_share_records(v_row.uid, v_row.business_id) then 'PAUSED'
    when v_from < v_row.records_from or v_to > v_row.records_to or v_from >= v_to then 'DATES'
  end;
  insert into ops.record_access_events(access_id, kind, uid, reason, records_from, records_to)
  values (v_row.access_id, case when v_reason is null then 'VIEWED' else 'REFUSED' end, v_me, v_reason, v_from, v_to);
  if v_reason is not null then return query select v_reason, null::uuid, null::text, null::text, null::text, null::timestamptz, null::timestamptz, null::timestamptz; return; end if;
  return query select 'OK', v_row.access_id, v_row.uid, v_row.business_id,
    coalesce((select b.name from ops.businesses b where b.business_id = v_row.business_id), (select u.display_name from identity.users u where u.uid = v_row.uid)),
    v_row.records_from, v_row.records_to, v_row.expires_at;
end $$;

alter table ops.record_access enable row level security;
alter table ops.record_access_events enable row level security;

revoke all on function ops.record_access_events_kept(), ops.record_access_frozen(), ops.may_share_records(text, text), ops.record_access_auditor(text),
  ops.grant_record_access(uuid, text, text, text, text, timestamptz, timestamptz, bytea, text, timestamptz), ops.my_record_access(text), ops.cancel_record_access(uuid),
  ops.open_record_access(bytea, text, timestamptz, timestamptz) from public;
grant execute on function ops.record_access_auditor(text), ops.grant_record_access(uuid, text, text, text, text, timestamptz, timestamptz, bytea, text, timestamptz),
  ops.my_record_access(text), ops.cancel_record_access(uuid), ops.open_record_access(bytea, text, timestamptz, timestamptz) to obiba_app;
