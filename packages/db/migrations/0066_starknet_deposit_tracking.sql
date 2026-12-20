create table starknet.deposit_tracking (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references starknet.accounts(id),
  tx_hash text not null,
  sender text not null,
  mode text not null check (mode in ('PUBLIC_ONLY', 'DIRECT_GATEWAY')),
  amount_units numeric(39, 0) not null check (amount_units > 0),
  status text not null default 'SUBMITTED' check (status in ('SUBMITTED', 'PENDING', 'CONFIRMED', 'PROCESSING', 'COMPLETED', 'FAILED')),
  submitted_at timestamptz,
  detected_at timestamptz not null default now(),
  accepted_at timestamptz,
  processing_at timestamptz,
  completed_at timestamptz,
  balance_synced_at timestamptz,
  finality_status text,
  execution_status text,
  event_indices integer[],
  failure_code text,
  block_number bigint,
  next_check_at timestamptz not null default now(),
  attempts integer not null default 0,
  unique (account_id, tx_hash, sender, mode, amount_units)
);

create index starknet_deposit_tracking_due
  on starknet.deposit_tracking (next_check_at) where status not in ('COMPLETED', 'FAILED');

create index starknet_deposit_tracking_history
  on starknet.deposit_tracking (account_id, detected_at desc);

alter table starknet.deposit_tracking enable row level security;
create policy app_own on starknet.deposit_tracking for all to obiba_app
  using (exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()))
  with check (exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()));
create policy worker_all on starknet.deposit_tracking for all to obiba_worker using (true) with check (true);
grant select, insert, update on starknet.deposit_tracking to obiba_app, obiba_worker;
