create or replace function ops.business_can(p_business_id text, p_uid text, p_action text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from ops.business_members m join ops.business_grants g on g.role = m.role
     where m.business_id = p_business_id and m.uid = p_uid and g.action = p_action);
$$;

create or replace function bridge.business_access(p_business_id text, p_uid text)
returns table(role text, actions text[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.role, coalesce(array_agg(g.action order by g.action) filter (where g.action is not null), '{}')
    from ops.business_members m left join ops.business_grants g on g.role = m.role
   where m.business_id = p_business_id and m.uid = p_uid
   group by m.role;
$$;

drop trigger business_member_stamp on ops.business_members;
drop function ops.stamp_business_member();
drop function bridge.approver_standing(text, text[]);
drop function ops.business_held(text, text);
drop function ops.recovered_at(text);
drop function ops.recovery_open(text);
