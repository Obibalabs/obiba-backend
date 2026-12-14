create table ops.personal_network_corrections (
  id bigserial primary key,
  table_name text not null check (table_name in ('personal_accounts', 'personal_account_transfers')),
  row_id uuid not null,
  column_name text not null check (column_name in ('network', 'network_name', 'source_network', 'destination_network')),
  old_value text not null,
  new_value text not null,
  created_at timestamptz not null default now()
);

alter table ops.personal_network_corrections enable row level security;
revoke all on ops.personal_network_corrections from public;
create policy ops_read on ops.personal_network_corrections for select to obiba_ops using (true);
grant select on ops.personal_network_corrections to obiba_ops;

create function pg_temp.stellar_network(p_near text) returns text
language sql stable as $$
  select case p_near
    when 'near' then 'stellar'
    when 'near-testnet' then 'stellar-testnet'
    else coalesce(
      (select pa.network from identity.personal_accounts pa
        where pa.account_type = 'CONFIDENTIAL' and pa.network in ('stellar-testnet', 'stellar-local')
        group by pa.network order by count(*) desc limit 1),
      'stellar-testnet')
  end;
$$;

create function pg_temp.stellar_network_name(p_near text) returns text
language sql stable as $$
  select case pg_temp.stellar_network(p_near) when 'stellar' then 'Stellar' when 'stellar-testnet' then 'Stellar Testnet' else 'Stellar Local' end;
$$;

insert into ops.personal_network_corrections(table_name, row_id, column_name, old_value, new_value)
select 'personal_accounts', pa.id, c.col, c.old_value, c.new_value
  from identity.personal_accounts pa
  cross join lateral (values
    ('network', pa.network, pg_temp.stellar_network(pa.network)),
    ('network_name', pa.network_name, pg_temp.stellar_network_name(pa.network))
  ) as c(col, old_value, new_value)
 where pa.account_type = 'PUBLIC' and pa.network in ('near', 'near-testnet', 'near-sandbox');

insert into ops.personal_network_corrections(table_name, row_id, column_name, old_value, new_value)
select 'personal_account_transfers', t.id, c.col, c.old_value, pg_temp.stellar_network(c.old_value)
  from ops.personal_account_transfers t
  cross join lateral (values ('source_network', t.source_network), ('destination_network', t.destination_network)) as c(col, old_value)
 where c.old_value in ('near', 'near-testnet', 'near-sandbox');

update identity.personal_accounts pa
   set network = pg_temp.stellar_network(pa.network),
       network_name = pg_temp.stellar_network_name(pa.network),
       updated_at = now()
 where pa.account_type = 'PUBLIC' and pa.network in ('near', 'near-testnet', 'near-sandbox');

update ops.personal_account_transfers t
   set source_network = case when t.source_network in ('near', 'near-testnet', 'near-sandbox') then pg_temp.stellar_network(t.source_network) else t.source_network end,
       destination_network = case when t.destination_network in ('near', 'near-testnet', 'near-sandbox') then pg_temp.stellar_network(t.destination_network) else t.destination_network end
 where t.source_network in ('near', 'near-testnet', 'near-sandbox') or t.destination_network in ('near', 'near-testnet', 'near-sandbox');
