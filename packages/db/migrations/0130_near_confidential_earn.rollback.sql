begin;
lock table ops.savings_earn_signers in access exclusive mode;
do $$
begin
  if exists (select 1 from ops.savings_earn_signers) then
    raise exception 'savings earn signers exist; rollback would delete their key copies';
  end if;
end
$$;
drop table if exists ops.savings_earn_operations;
drop table if exists ops.savings_earn_key_copies;
drop table if exists ops.savings_earn_signers;
delete from obiba_migrations.applied where name = '0130_near_confidential_earn.sql';
commit;
