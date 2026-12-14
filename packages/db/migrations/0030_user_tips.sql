create table identity.dismissed_tips (
  uid text not null references identity.users(uid),
  tip text not null check (tip ~ '^[a-z][a-z_]{2,39}$'),
  dismissed_at timestamptz not null default now(),
  primary key (uid, tip)
);
alter table identity.dismissed_tips enable row level security;

create function identity.my_dismissed_tips()
returns setof text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select d.tip from identity.dismissed_tips d where d.uid = ops.current_uid() order by d.tip;
$$;

create function identity.dismiss_tip(p_tip text)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
begin
  if v_me is null or not exists (select 1 from identity.users u where u.uid = v_me) then
    raise exception 'no profile' using errcode = 'no_data_found';
  end if;
  insert into identity.dismissed_tips(uid, tip) values (v_me, p_tip) on conflict (uid, tip) do nothing;
end $$;

revoke all on function identity.my_dismissed_tips(), identity.dismiss_tip(text) from public;
grant execute on function identity.my_dismissed_tips(), identity.dismiss_tip(text) to obiba_app;
