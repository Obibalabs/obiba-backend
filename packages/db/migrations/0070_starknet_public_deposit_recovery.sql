alter table starknet.deposit_tracking add column block_hash text;

drop index starknet.starknet_deposit_tracking_due;
create index starknet_deposit_tracking_due on starknet.deposit_tracking (next_check_at)
  where status not in ('COMPLETED', 'FAILED') or finality_status = 'ACCEPTED_ON_L2';

create table starknet.deposit_recovery_cursors (
  account_id uuid not null references starknet.accounts(id),
  mode text not null check (mode in ('PUBLIC_ONLY', 'DIRECT_GATEWAY')),
  last_block_number bigint not null,
  primary key (account_id, mode)
);

insert into starknet.deposit_recovery_cursors (account_id, mode, last_block_number)
select a.id, m.mode, c.last_block_number
from starknet.accounts a
join starknet.indexer_cursors c on c.contract_address = a.smart_account_address
cross join (values ('PUBLIC_ONLY'), ('DIRECT_GATEWAY')) as m(mode);

alter table starknet.deposit_recovery_cursors enable row level security;
create policy worker_all on starknet.deposit_recovery_cursors for all to obiba_worker using (true) with check (true);
grant select, insert, update on starknet.deposit_recovery_cursors to obiba_worker;
