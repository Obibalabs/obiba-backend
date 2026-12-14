do $$
declare c text;
begin
  for c in select conname from pg_constraint where conrelid = 'ops.support_cases'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%approved_by <> verified_by%' loop
    execute format('alter table ops.support_cases drop constraint %I', c);
  end loop;
end $$;
alter table ops.support_cases add constraint support_cases_approved_after_verified check (approved_by is null or verified_by is not null);
