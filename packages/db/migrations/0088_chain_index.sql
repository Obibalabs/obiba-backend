create schema if not exists indexing;

grant usage on schema indexing to obiba_app, obiba_worker, obiba_ops;

create table indexing.cursors (
  provider_id text not null,
  stream text not null,
  block_number bigint not null default 0,
  block_hash text not null default '',
  head_block_number bigint not null default 0,
  reorgs bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (provider_id, stream),
  constraint cursors_block_number_check check (block_number >= 0),
  constraint cursors_head_check check (head_block_number >= 0)
);

create table indexing.events (
  provider_id text not null,
  stream text not null,
  event_id text not null,
  block_number bigint not null,
  block_hash text not null,
  tx_hash text not null,
  event_key text not null,
  payload text[] not null,
  observed_at timestamptz not null default now(),
  primary key (provider_id, stream, event_id),
  constraint events_block_number_check check (block_number >= 0),
  constraint events_block_hash_check check (block_hash ~ '^0x[0-9a-f]{1,64}$'),
  constraint events_tx_hash_check check (tx_hash ~ '^0x[0-9a-f]{1,64}$')
);

create index events_by_block on indexing.events (provider_id, stream, block_number);
create index events_by_key on indexing.events (provider_id, stream, event_key, block_number);

create table indexing.balance_snapshots (
  provider_id text not null,
  account_ref text not null,
  owner_uid text not null,
  decimals int not null,
  available_units numeric(40, 0) not null default 0,
  pending_units numeric(40, 0) not null default 0,
  confirmed_units numeric(40, 0) not null default 0,
  block_number bigint not null,
  block_hash text not null,
  providers_agreed boolean not null default false,
  verified_at timestamptz not null default now(),
  primary key (provider_id, account_ref),
  constraint snapshots_decimals_check check (decimals between 0 and 18),
  constraint snapshots_units_check check (available_units >= 0 and pending_units >= 0 and confirmed_units >= 0)
);

create index balance_snapshots_by_owner on indexing.balance_snapshots (owner_uid);

alter table indexing.cursors enable row level security;
alter table indexing.events enable row level security;
alter table indexing.balance_snapshots enable row level security;

create policy worker_all on indexing.cursors for all to obiba_worker using (true) with check (true);
create policy worker_all on indexing.events for all to obiba_worker using (true) with check (true);
create policy worker_all on indexing.balance_snapshots for all to obiba_worker using (true) with check (true);

create policy ops_read on indexing.cursors for select to obiba_ops using (true);
create policy ops_read on indexing.events for select to obiba_ops using (true);
create policy ops_read on indexing.balance_snapshots for select to obiba_ops using (true);

create policy app_read on indexing.cursors for select to obiba_app using (true);
create policy app_own on indexing.balance_snapshots for select to obiba_app using (owner_uid = ops.current_uid());

revoke all on indexing.events from obiba_app;

grant select, insert, update, delete on indexing.cursors, indexing.events, indexing.balance_snapshots to obiba_worker;
grant select on indexing.cursors, indexing.balance_snapshots to obiba_app, obiba_ops;
grant select on indexing.events to obiba_ops;
