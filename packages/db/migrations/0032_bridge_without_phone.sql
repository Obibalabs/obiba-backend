drop function bridge.profile(text);
create function bridge.profile(p_uid text)
returns table(handle text, display_name text, active boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select u.handle, u.display_name, u.status = 'active'
    from identity.users u
   where u.uid = p_uid;
$$;

drop function bridge.resolve_handle(text);
create function bridge.resolve_handle(p_handle text)
returns table(uid text, handle text, display_name text, active boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select u.uid, u.handle, u.display_name, u.status = 'active'
    from identity.users u
   where u.handle = lower(p_handle) and u.status = 'active';
$$;

revoke all on function bridge.profile(text), bridge.resolve_handle(text) from public;
grant execute on function bridge.profile(text), bridge.resolve_handle(text) to obiba_confidential_bridge;
