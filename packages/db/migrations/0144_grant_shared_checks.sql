do $$
begin
  if exists (select 1 from pg_roles where rolname = 'obiba_migrator') then
    grant execute on function ops.business_held(text, text) to obiba_migrator;
    grant select on ops.savings_earn_signers to obiba_migrator;
    if (select tableowner from pg_tables where schemaname = 'ops' and tablename = 'savings_earn_signers') <> 'obiba_migrator' then
      create policy definer_read on ops.savings_earn_signers for select to obiba_migrator using (true);
    end if;
  end if;
end $$;
