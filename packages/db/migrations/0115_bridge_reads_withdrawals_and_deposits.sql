do $$
begin
  if exists (select 1 from pg_roles where rolname = 'obiba_migrator') then
    grant select on ops.withdrawal_orders to obiba_migrator;
    grant select, update on ops.network_treasury_deposits to obiba_migrator;
    create policy bridge_read on ops.withdrawal_orders for select to obiba_migrator using (true);
    create policy bridge_read on ops.network_treasury_deposits for select to obiba_migrator using (true);
    create policy bridge_complete on ops.network_treasury_deposits for update to obiba_migrator using (true) with check (true);
  end if;
end $$;
