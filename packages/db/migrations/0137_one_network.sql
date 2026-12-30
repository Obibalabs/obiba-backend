create table ops.deployment (
  one boolean primary key default true check (one),
  network text not null check (network in ('mainnet', 'testnet', 'sandbox')),
  set_at timestamptz not null default now()
);

create function ops.use_network(p_network text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_network text;
begin
  select d.network into v_network from ops.deployment d;
  if v_network is null then
    if p_network = 'mainnet' and exists (select 1 from chain.accounts) then raise exception 'NETWORK_MISMATCH'; end if;
    insert into ops.deployment(network) values (p_network) on conflict do nothing;
    select d.network into v_network from ops.deployment d;
  end if;
  if v_network <> p_network then raise exception 'NETWORK_MISMATCH'; end if;
  return v_network;
end;
$$;

create function bridge.network()
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select d.network from ops.deployment d;
$$;

revoke all on ops.deployment from public;
revoke all on function ops.use_network(text), bridge.network() from public;
grant usage on schema ops to obiba_indexer;
grant execute on function ops.use_network(text) to obiba_app, obiba_worker, obiba_indexer, obiba_guardian_ro, obiba_ops;
grant execute on function bridge.network() to obiba_confidential_bridge;
