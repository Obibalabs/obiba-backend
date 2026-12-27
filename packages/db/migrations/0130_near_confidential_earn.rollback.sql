drop table if exists ops.savings_earn_operations;
drop table if exists ops.savings_earn_key_copies;
drop table if exists ops.savings_earn_signers;
delete from obiba_migrations.applied where name = '0130_near_confidential_earn.sql';
