create table starknet.strk20_scan_leases (
  account_id uuid primary key references starknet.accounts(id) on delete cascade,
  holder text not null,
  leased_at timestamptz not null default now(),
  expires_at timestamptz not null,
  constraint scan_leases_holder_check check (holder <> '' and length(holder) <= 64),
  constraint scan_leases_window_check check (expires_at > leased_at)
);

create index strk20_scan_leases_expiry on starknet.strk20_scan_leases (expires_at);

alter table starknet.strk20_scan_leases enable row level security;

create policy worker_all on starknet.strk20_scan_leases for all to obiba_worker using (true) with check (true);

grant select, insert, update, delete on starknet.strk20_scan_leases to obiba_worker;
grant select on starknet.strk20_scan_leases to obiba_ops;
create policy ops_read on starknet.strk20_scan_leases for select to obiba_ops using (true);
