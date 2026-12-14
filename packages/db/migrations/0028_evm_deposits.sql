alter table identity.users add column privacy_mode text not null default 'public' check (privacy_mode in ('public', 'confidential'));

create function identity.keep_privacy_mode() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if new.privacy_mode is distinct from old.privacy_mode then
    raise exception 'privacy mode is permanent for an account' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger users_privacy_mode_permanent before update of privacy_mode on identity.users
  for each row execute function identity.keep_privacy_mode();

alter table ops.deposits
  add column provider text not null default 'oneclick' check (provider in ('oneclick')),
  add column privacy_mode text check (privacy_mode in ('public', 'confidential')),
  add column source_network text check (source_network ~ '^[a-z0-9-]{2,32}$'),
  add column source_chain_id bigint check (source_chain_id > 0),
  add column source_token text check (source_token ~ '^0x[0-9a-f]{40}$'),
  add column source_asset text check (length(source_asset) between 2 and 256),
  add column source_address text check (length(source_address) between 2 and 128),
  add column token_decimals smallint check (token_decimals between 0 and 24),
  add column refund_address text check (length(refund_address) between 2 and 128),
  add column destination_network text check (destination_network ~ '^[a-z0-9-]{2,32}$'),
  add column destination_asset text check (length(destination_asset) between 2 and 256),
  add column destination_address text check (length(destination_address) between 2 and 128),
  add column min_amount_in numeric(78, 0) check (min_amount_in >= 0),
  add column expected_amount_out numeric(78, 0) check (expected_amount_out >= 0),
  add column fees jsonb,
  add column quote_verified_at timestamptz,
  add column deadline timestamptz,
  add column provider_status text check (length(provider_status) between 1 and 40),
  add column next_check_at timestamptz,
  add column check_failures integer not null default 0 check (check_failures >= 0),
  add column last_error text check (length(last_error) <= 200),
  add column client_request_id uuid;

update ops.deposits d set
  privacy_mode = 'public',
  destination_network = 'near',
  destination_asset = d.quote->'quoteRequest'->>'destinationAsset',
  destination_address = d.account_id,
  refund_address = d.quote->'quoteRequest'->>'refundTo',
  source_asset = d.quote->'quoteRequest'->>'originAsset',
  deadline = case when d.quote->'quote'->>'deadline' ~ '^\d{4}-\d{2}-\d{2}T' then (d.quote->'quote'->>'deadline')::timestamptz end
where d.privacy_mode is null;

alter table ops.deposits add constraint deposits_evm_complete check (
  source_chain_id is null or (
    privacy_mode is not null and source_network is not null and source_token is not null and source_asset is not null
    and token_decimals is not null and refund_address is not null and destination_network is not null
    and destination_asset is not null and destination_address is not null and deadline is not null and quote_verified_at is not null
  )
);
create unique index deposits_client_request on ops.deposits(uid, client_request_id) where client_request_id is not null;
create unique index deposits_credit_evidence on ops.deposits((credited_event->>'receipt_id'), (credited_event->>'log_index'))
  where status = 'CREDITED' and credited_event ? 'receipt_id';
create index deposits_by_uid on ops.deposits(uid, created_at desc);
create index deposits_due on ops.deposits(status, next_check_at);
create index deposits_by_correlation on ops.deposits(correlation_id) where correlation_id is not null;

create table ops.deposit_events (
  id bigserial primary key,
  deposit_id uuid not null references ops.deposits(id),
  uid text not null references identity.users(uid),
  from_status text,
  to_status text not null check (length(to_status) between 2 and 40),
  source text not null check (source in ('api', 'provider', 'source_chain', 'expiry', 'indexer', 'reconciler')),
  reference text check (length(reference) <= 200),
  details jsonb not null default '{}'::jsonb,
  error text check (length(error) <= 200),
  at timestamptz not null default now()
);
create index deposit_events_by_deposit on ops.deposit_events(deposit_id, id);
create trigger deposit_events_append_only before update or delete on ops.deposit_events
  for each statement execute function infra.reject_mutation();

create table ops.evm_source_transfers (
  chain_id bigint not null check (chain_id > 0),
  tx_hash text not null check (tx_hash ~ '^0x[0-9a-f]{64}$'),
  log_index integer not null check (log_index >= 0),
  tx_index integer not null check (tx_index >= 0),
  block_number bigint not null check (block_number >= 0),
  block_hash text not null check (block_hash ~ '^0x[0-9a-f]{64}$'),
  token text not null check (token ~ '^0x[0-9a-f]{40}$'),
  from_address text not null check (from_address ~ '^0x[0-9a-f]{40}$'),
  to_address text not null check (to_address ~ '^0x[0-9a-f]{40}$'),
  amount numeric(78, 0) not null check (amount >= 0),
  direction text not null check (direction in ('in', 'out')),
  deposit_id uuid not null references ops.deposits(id),
  status text not null default 'observed' check (status in ('observed', 'final', 'reorged')),
  observed_at timestamptz not null default now(),
  finalized_at timestamptz,
  reorged_at timestamptz,
  primary key (chain_id, tx_hash, log_index),
  check ((status = 'final') = (finalized_at is not null)),
  check ((status = 'reorged') = (reorged_at is not null))
);
create index evm_source_transfers_by_deposit on ops.evm_source_transfers(deposit_id, direction);
create index evm_source_transfers_pending on ops.evm_source_transfers(chain_id, block_number) where status = 'observed';

create table ops.evm_watch_cursor (
  chain_id bigint primary key check (chain_id > 0),
  last_block bigint not null check (last_block >= 0),
  failures integer not null default 0 check (failures >= 0),
  next_attempt_at timestamptz,
  last_error text check (length(last_error) <= 200),
  updated_at timestamptz not null default now()
);

create table ops.deposit_settlements (
  id bigserial primary key,
  deposit_id uuid not null references ops.deposits(id),
  uid text not null references identity.users(uid),
  provider_ref text check (length(provider_ref) <= 200),
  destination_network text not null check (destination_network ~ '^[a-z0-9-]{2,32}$'),
  destination_asset text not null check (length(destination_asset) between 2 and 256),
  destination_token text not null check (length(destination_token) between 2 and 128),
  recipient text not null check (length(recipient) between 2 and 128),
  amount numeric(78, 0) not null check (amount > 0),
  tx_hash text not null check (length(tx_hash) between 32 and 90),
  receipt_id text not null check (length(receipt_id) between 32 and 90),
  log_index integer not null check (log_index >= 0),
  block_height bigint not null check (block_height >= 0),
  journal_op_ref text not null references ledger.journals(op_ref),
  verified_at timestamptz not null default now(),
  unique (deposit_id),
  unique (destination_network, receipt_id, log_index),
  unique (journal_op_ref)
);
create trigger deposit_settlements_append_only before update or delete on ops.deposit_settlements
  for each statement execute function infra.reject_mutation();

create table ops.deposit_refunds (
  deposit_id uuid primary key references ops.deposits(id),
  uid text not null references identity.users(uid),
  source_network text not null check (source_network ~ '^[a-z0-9-]{2,32}$'),
  source_chain_id bigint check (source_chain_id > 0),
  original_sender text check (length(original_sender) between 2 and 128),
  refund_address text not null check (length(refund_address) between 2 and 128),
  refund_asset text not null check (length(refund_asset) between 2 and 256),
  expected_amount numeric(78, 0) check (expected_amount >= 0),
  provider_status text check (length(provider_status) between 1 and 40),
  provider_reason text check (length(provider_reason) <= 64),
  provider_amount numeric(78, 0) check (provider_amount >= 0),
  status text not null check (status in ('EXPECTED', 'PROVIDER_REPORTED', 'TX_DETECTED', 'COMPLETED', 'FAILED', 'MANUAL')),
  refund_tx_hash text check (refund_tx_hash ~ '^0x[0-9a-f]{64}$'),
  refund_log_index integer check (refund_log_index >= 0),
  refund_amount numeric(78, 0) check (refund_amount >= 0),
  failure_reason text check (length(failure_reason) <= 200),
  reconciliation jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  reported_at timestamptz,
  detected_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  check (status <> 'COMPLETED' or (refund_tx_hash is not null and completed_at is not null))
);
create index deposit_refunds_open on ops.deposit_refunds(status, updated_at) where status not in ('COMPLETED', 'FAILED');

create table ops.deposit_findings (
  deposit_id uuid not null references ops.deposits(id),
  kind text not null check (kind ~ '^[a-z_]{3,48}$'),
  details jsonb not null default '{}'::jsonb,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by text check (length(resolved_by) <= 120),
  primary key (deposit_id, kind)
);
create index deposit_findings_open on ops.deposit_findings(first_seen) where resolved_at is null;

alter table ops.deposit_events enable row level security;
alter table ops.deposit_findings enable row level security;
alter table ops.evm_source_transfers enable row level security;
alter table ops.evm_watch_cursor enable row level security;
alter table ops.deposit_settlements enable row level security;
alter table ops.deposit_refunds enable row level security;

create policy app_own on ops.deposit_events for all to obiba_app using (uid = ops.current_uid()) with check (uid = ops.current_uid());
create policy app_own on ops.deposit_settlements for select to obiba_app using (uid = ops.current_uid());
create policy app_own on ops.deposit_refunds for select to obiba_app using (uid = ops.current_uid());
create policy app_own on ops.evm_source_transfers for select to obiba_app
  using (exists (select 1 from ops.deposits d where d.id = deposit_id and d.uid = ops.current_uid()));

create policy worker_all on ops.deposit_events for all to obiba_worker using (true) with check (true);
create policy worker_all on ops.evm_source_transfers for all to obiba_worker using (true) with check (true);
create policy worker_all on ops.evm_watch_cursor for all to obiba_worker using (true) with check (true);
create policy worker_read on ops.deposit_settlements for select to obiba_worker using (true);
create policy worker_all on ops.deposit_refunds for all to obiba_worker using (true) with check (true);

create policy indexer_all on ops.deposit_events for all to obiba_indexer using (true) with check (true);
create policy indexer_all on ops.deposit_settlements for all to obiba_indexer using (true) with check (true);

create policy ops_read on ops.deposit_events for select to obiba_ops using (true);
create policy ops_read on ops.evm_source_transfers for select to obiba_ops using (true);
create policy ops_read on ops.evm_watch_cursor for select to obiba_ops using (true);
create policy ops_read on ops.deposit_settlements for select to obiba_ops using (true);
create policy ops_read on ops.deposit_refunds for select to obiba_ops using (true);
create policy worker_all on ops.deposit_findings for all to obiba_worker using (true) with check (true);
create policy ops_all on ops.deposit_findings for all to obiba_ops using (true) with check (true);

grant select, insert on ops.deposit_events to obiba_app, obiba_worker, obiba_indexer;
grant usage on sequence ops.deposit_events_id_seq to obiba_app, obiba_worker, obiba_indexer;
grant select on ops.evm_source_transfers, ops.deposit_settlements, ops.deposit_refunds to obiba_app;
grant select, insert on ops.evm_source_transfers to obiba_worker;
grant update (status, finalized_at, reorged_at) on ops.evm_source_transfers to obiba_worker;
grant select, insert, update on ops.evm_watch_cursor, ops.deposit_refunds to obiba_worker;
grant select on ops.deposit_settlements to obiba_worker;
grant select, insert on ops.deposit_settlements to obiba_indexer;
grant usage on sequence ops.deposit_settlements_id_seq to obiba_indexer;
grant select on ledger.journals to obiba_indexer;
grant select on ops.deposit_events, ops.evm_source_transfers, ops.evm_watch_cursor, ops.deposit_settlements, ops.deposit_refunds to obiba_ops;
grant select, insert, update (details, last_seen) on ops.deposit_findings to obiba_worker;
grant select, update (resolved_at, resolved_by) on ops.deposit_findings to obiba_ops;
