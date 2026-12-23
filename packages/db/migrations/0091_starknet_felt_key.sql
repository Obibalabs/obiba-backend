create or replace function starknet.felt_key(p_value text)
returns text
language sql immutable strict set search_path = pg_catalog, pg_temp as $$
  select '0x' || coalesce(nullif(ltrim(lower(right(p_value, -2)), '0'), ''), '0')
$$;

revoke all on function starknet.felt_key(text) from public;
grant execute on function starknet.felt_key(text) to obiba_app, obiba_worker, obiba_ops;

create index accounts_by_felt_key on starknet.accounts (starknet.felt_key(smart_account_address));
