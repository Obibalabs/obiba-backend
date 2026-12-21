create table starknet.strk20_notes (
  note_id text primary key check (note_id ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  account_id uuid not null references starknet.accounts(id),
  nullifier text not null unique check (nullifier ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  amount_units numeric(39,0) not null check (amount_units > 0 and amount_units < 340282366920938463463374607431768211456),
  created_block bigint not null check (created_block >= 0),
  verified_block bigint not null check (verified_block >= created_block),
  verified_block_hash text not null check (verified_block_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  spent_block bigint check (spent_block >= created_block),
  unique (account_id, note_id)
);

create table starknet.strk20_operations (
  id uuid primary key,
  account_id uuid not null references starknet.accounts(id),
  recipient_id uuid references starknet.accounts(id),
  request_key uuid not null,
  direction text not null check (direction in ('SHIELD', 'TRANSFER', 'WITHDRAW')),
  amount_units numeric(39,0) not null check (amount_units > 0 and amount_units < 340282366920938463463374607431768211456),
  max_gas_fee numeric(39,0) not null check (max_gas_fee >= 0 and max_gas_fee < 340282366920938463463374607431768211456),
  max_pool_fee numeric(39,0) not null check (max_pool_fee >= 0 and max_pool_fee < 340282366920938463463374607431768211456),
  state text not null default 'PREPARED' check (state in ('PREPARED', 'SUBMISSION_UNKNOWN', 'SUBMITTED', 'RECONCILED', 'REVERTED', 'EXPIRED')),
  reservation_expires_at timestamptz not null,
  transaction_hash text unique check (transaction_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (account_id, request_key),
  unique (account_id, id),
  check ((direction = 'TRANSFER' and recipient_id is not null and recipient_id <> account_id) or
         (direction <> 'TRANSFER' and recipient_id is null)),
  check ((state in ('PREPARED', 'EXPIRED')) = (transaction_hash is null))
);

create unique index strk20_one_active_debit on starknet.strk20_operations(account_id)
  where state in ('PREPARED', 'SUBMISSION_UNKNOWN', 'SUBMITTED');

create table starknet.strk20_note_reservations (
  note_id text primary key,
  account_id uuid not null,
  operation_id uuid not null,
  foreign key (account_id, note_id) references starknet.strk20_notes(account_id, note_id),
  foreign key (account_id, operation_id) references starknet.strk20_operations(account_id, id)
);

alter table starknet.strk20_notes enable row level security;
alter table starknet.strk20_operations enable row level security;
alter table starknet.strk20_note_reservations enable row level security;

create policy strk20_notes_worker on starknet.strk20_notes for all to obiba_worker using (true) with check (true);
create policy strk20_operations_worker on starknet.strk20_operations for all to obiba_worker using (true) with check (true);
create policy strk20_reservations_worker on starknet.strk20_note_reservations for all to obiba_worker using (true) with check (true);

grant select, insert, update on starknet.strk20_notes, starknet.strk20_operations to obiba_worker;
grant select, insert, delete on starknet.strk20_note_reservations to obiba_worker;

create table starknet.strk20_ledger_entries (
  operation_id uuid not null references starknet.strk20_operations(id),
  account_id uuid not null references starknet.accounts(id),
  entry_kind text not null check (entry_kind in ('PUBLIC_USDC', 'SAVINGS_USDC', 'GAS_FRI', 'POOL_FRI')),
  units numeric(39,0) not null check (units <> 0),
  settled_block bigint not null check (settled_block >= 0),
  settled_block_hash text not null check (settled_block_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  created_at timestamptz not null default now(),
  primary key (operation_id, account_id, entry_kind)
);

alter table starknet.strk20_ledger_entries enable row level security;
create policy strk20_ledger_worker_read on starknet.strk20_ledger_entries for select to obiba_worker using (true);
create policy strk20_ledger_worker_insert on starknet.strk20_ledger_entries for insert to obiba_worker with check (true);
grant select, insert on starknet.strk20_ledger_entries to obiba_worker;
