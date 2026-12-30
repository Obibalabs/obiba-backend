do $$
begin
  drop policy if exists definer_read on ops.savings_earn_signers;
  if exists (select 1 from pg_roles where rolname = 'obiba_migrator')
    and (select tableowner from pg_tables where schemaname = 'ops' and tablename = 'savings_earn_signers') <> 'obiba_migrator' then
    revoke select on ops.savings_earn_signers from obiba_migrator;
    revoke execute on function ops.business_held(text, text) from obiba_migrator;
  end if;
end $$;
