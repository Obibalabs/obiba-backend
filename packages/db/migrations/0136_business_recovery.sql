create function ops.recovery_open(p_uid text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.recoveries r where r.uid = p_uid
                    and r.status in ('REQUESTED', 'SIGNED', 'SUBMITTED', 'PENDING_TIMELOCK', 'CANCEL_REQUESTED'))
      or exists (select 1 from ops.support_cases s where s.uid = p_uid and s.status in ('VERIFIED', 'APPROVED'));
$$;

create function ops.recovered_at(p_uid text)
returns timestamptz
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select max(r.updated_at) from ops.recoveries r where r.uid = p_uid and r.status = 'COMPLETED';
$$;

create function ops.business_held(p_business_id text, p_uid text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select ops.recovery_open(p_uid) or exists (
    select 1
      from ops.business_members m
      join ops.recoveries r on r.uid = m.added_by and r.status in ('REQUESTED', 'SIGNED', 'SUBMITTED', 'PENDING_TIMELOCK', 'CANCEL_REQUESTED', 'COMPLETED')
      left join ops.support_cases s on s.id = r.support_case_id
     where m.business_id = p_business_id and m.uid = p_uid and m.added_by <> p_uid
       and m.added_at > coalesce(s.created_at, r.created_at) - interval '7 days'
       and (r.status <> 'COMPLETED' or m.added_at <= r.updated_at));
$$;

create or replace function ops.business_can(p_business_id text, p_uid text, p_action text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from ops.business_members m join ops.business_grants g on g.role = m.role
     where m.business_id = p_business_id and m.uid = p_uid and g.action = p_action)
    and (p_action like '%.view' or not ops.business_held(p_business_id, p_uid));
$$;

create or replace function bridge.business_access(p_business_id text, p_uid text)
returns table(role text, actions text[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.role, coalesce(array_agg(g.action order by g.action)
           filter (where g.action is not null and (g.action like '%.view' or not h.held)), '{}')
    from ops.business_members m
    cross join lateral (select ops.business_held(m.business_id, m.uid) as held) h
    left join ops.business_grants g on g.role = m.role
   where m.business_id = p_business_id and m.uid = p_uid
   group by m.role;
$$;

create function bridge.approver_standing(p_business_id text, p_uids text[])
returns table(uid text, held boolean, recovered_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select u.uid, ops.business_held(p_business_id, u.uid), ops.recovered_at(u.uid)
    from unnest(p_uids) as u(uid);
$$;

create function ops.stamp_business_member()
returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if ops.current_uid() is not null then
    new.added_by := ops.current_uid();
    new.added_at := now();
  end if;
  return new;
end;
$$;

create trigger business_member_stamp before update on ops.business_members
  for each row execute function ops.stamp_business_member();

revoke all on function ops.recovery_open(text), ops.recovered_at(text), ops.business_held(text, text), ops.stamp_business_member(),
  bridge.approver_standing(text, text[]) from public;
grant execute on function bridge.approver_standing(text, text[]) to obiba_confidential_bridge;
grant execute on function ops.recovered_at(text) to obiba_app;
