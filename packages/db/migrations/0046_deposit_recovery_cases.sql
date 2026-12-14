create table ops.deposit_recovery_cases (
  id bigserial primary key,
  deposit_id uuid not null references ops.deposits(id),
  uid text not null,
  chain_id bigint not null check (chain_id > 0),
  tx_hash text not null check (tx_hash ~ '^(0x[0-9a-f]{64}|balance)$'),
  log_index integer not null check (log_index >= -1),
  block_number bigint not null check (block_number >= 0),
  block_hash text check (block_hash ~ '^0x[0-9a-f]{64}$'),
  confirmed boolean not null default false,
  token text not null check (token ~ '^(0x[0-9a-f]{40}|native)$'),
  from_address text check (from_address ~ '^0x[0-9a-f]{40}$'),
  to_address text not null check (to_address ~ '^0x[0-9a-f]{40}$'),
  amount numeric(78, 0) not null check (amount > 0),
  reason text not null check (reason in ('wrong_token', 'wrong_network', 'after_completion', 'native_asset')),
  status text not null default 'OPEN' check (status in ('OPEN', 'PROVIDER_REFUNDED', 'RESOLVED', 'REORGED')),
  resolved_by text check (length(resolved_by) <= 120),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (chain_id, tx_hash, log_index, to_address, token)
);
create index deposit_recovery_cases_open on ops.deposit_recovery_cases(created_at) where status = 'OPEN';
create index deposit_recovery_cases_by_uid on ops.deposit_recovery_cases(uid, created_at desc);

alter table ops.deposit_recovery_cases enable row level security;
create policy app_own on ops.deposit_recovery_cases for select to obiba_app using (uid = ops.current_uid());
create policy worker_all on ops.deposit_recovery_cases for all to obiba_worker using (true) with check (true);
create policy ops_read on ops.deposit_recovery_cases for select to obiba_ops using (true);
grant select on ops.deposit_recovery_cases to obiba_app, obiba_ops;
grant select, insert, update on ops.deposit_recovery_cases to obiba_worker;
grant usage on sequence ops.deposit_recovery_cases_id_seq to obiba_worker;
