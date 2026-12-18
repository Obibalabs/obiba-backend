create schema if not exists starknet;

create table starknet.accounts (
  id uuid primary key,
  owner_uid text not null,
  business_id uuid,
  account_class text not null check (account_class in ('PERSONAL', 'BUSINESS')),
  smart_account_address text not null unique check (smart_account_address ~ '^0x[0-9a-f]{1,64}$'),
  stark_public_key text not null check (stark_public_key ~ '^0x[0-9a-f]{1,64}$'),
  passkey_x text check (passkey_x is null or passkey_x ~ '^0x[0-9a-f]{1,64}$'),
  passkey_y text check (passkey_y is null or passkey_y ~ '^0x[0-9a-f]{1,64}$'),
  passkey_rp_id_hash text check (passkey_rp_id_hash is null or passkey_rp_id_hash ~ '^0x[0-9a-f]{1,64}$'),
  passkey_enabled boolean not null default false,
  guardian_address text check (guardian_address is null or guardian_address ~ '^0x[0-9a-f]{1,64}$'),
  recovery_delay_sec integer not null default 0 check (recovery_delay_sec >= 0),
  pending_recovery_key text check (pending_recovery_key is null or pending_recovery_key ~ '^0x[0-9a-f]{1,64}$'),
  recovery_eta timestamptz,
  recovery_expires_at timestamptz,
  tongo_pub_x text check (tongo_pub_x is null or tongo_pub_x ~ '^0x[0-9a-f]{1,64}$'),
  tongo_pub_y text check (tongo_pub_y is null or tongo_pub_y ~ '^0x[0-9a-f]{1,64}$'),
  tongo_key_nonce bigint not null default 0 check (tongo_key_nonce >= 0),
  retired_tongo_keys jsonb not null default '[]'::jsonb,
  gateway_admitted boolean not null default false,
  can_shielded_fund boolean not null default false,
  can_receive boolean not null default false,
  frozen boolean not null default false,
  asset_contract text not null check (asset_contract ~ '^0x[0-9a-f]{1,64}$'),
  gateway_contract text not null check (gateway_contract ~ '^0x[0-9a-f]{1,64}$'),
  ledger_contract text not null check (ledger_contract ~ '^0x[0-9a-f]{1,64}$'),
  public_balance_units numeric(39,0) not null default 0 check (public_balance_units >= 0),
  tongo_nonce bigint not null default 0 check (tongo_nonce >= 0),
  last_synced_block bigint not null default 0 check (last_synced_block >= 0),
  status text not null default 'PROVISIONING' check (status in ('PROVISIONING', 'ACTIVE', 'FROZEN', 'RECOVERY_PENDING', 'ARCHIVED')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint starknet_account_isolation check (
    (account_class = 'PERSONAL' and business_id is null)
    or (account_class = 'BUSINESS' and business_id is not null)
  )
);

create unique index starknet_accounts_personal_owner_uniq
  on starknet.accounts(owner_uid, asset_contract)
  where account_class = 'PERSONAL' and status <> 'ARCHIVED';

create unique index starknet_accounts_business_uniq
  on starknet.accounts(business_id, asset_contract)
  where account_class = 'BUSINESS' and status <> 'ARCHIVED';

create table starknet.key_lifecycle (
  id uuid primary key,
  account_id uuid not null references starknet.accounts(id),
  action text not null check (action in (
    'STARK_KEY_ROTATED',
    'PASSKEY_REGISTERED',
    'PASSKEY_ROTATED',
    'PASSKEY_REVOKED',
    'GUARDIAN_SET',
    'GUARDIAN_REVOKED',
    'RECOVERY_INITIATED',
    'RECOVERY_CANCELLED',
    'RECOVERY_EXPIRED',
    'RECOVERY_FINALIZED',
    'TONGO_KEY_REGISTERED',
    'TONGO_KEY_ROTATION_PROPOSED',
    'TONGO_KEY_ROTATED'
  )),
  key_fingerprint text not null,
  tx_hash text check (tx_hash is null or tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  block_number bigint,
  confirmed boolean not null default false,
  created_at timestamptz not null default now()
);

create table starknet.deposits (
  id uuid primary key,
  account_id uuid not null references starknet.accounts(id),
  owner_uid text not null,
  account_class text not null check (account_class in ('PERSONAL', 'BUSINESS')),
  asset_contract text not null check (asset_contract ~ '^0x[0-9a-f]{1,64}$'),
  asset_symbol text not null,
  asset_decimals smallint not null check (asset_decimals between 6 and 18),
  amount_units numeric(39,0) not null check (amount_units > 0),
  tongo_units numeric(20,0) check (tongo_units is null or tongo_units > 0),
  source_tx_hash text not null check (source_tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  source_event_index integer not null check (source_event_index >= 0),
  source_block_number bigint not null check (source_block_number >= 0),
  sender_address text not null check (sender_address ~ '^0x[0-9a-f]{1,64}$'),
  shielding_mode text not null check (shielding_mode in ('DIRECT_GATEWAY', 'SHIELDED_POOL', 'PUBLIC_ONLY')),
  status text not null check (status in (
    'DETECTED',
    'VERIFIED',
    'SHIELDING_QUEUED',
    'SHIELDING_SUBMITTED',
    'SHIELDED',
    'PUBLIC_CREDITED',
    'REJECTED_ASSET',
    'FAILED_RETRYABLE',
    'RECOVERY_REQUIRED'
  )),
  shielding_op_id uuid,
  shielding_tx_hash text check (shielding_tx_hash is null or shielding_tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  confirmed_at timestamptz,
  unique (source_tx_hash, source_event_index)
);

create table starknet.operations (
  id uuid primary key,
  account_id uuid not null references starknet.accounts(id),
  owner_uid text not null,
  account_class text not null check (account_class in ('PERSONAL', 'BUSINESS')),
  idempotency_key text not null,
  onchain_op_id text not null check (onchain_op_id ~ '^0x[0-9a-f]{1,64}$'),
  operation_type text not null check (operation_type in (
    'DEPOSIT_SHIELD',
    'SHIELDED_POOL_FUND',
    'SHIELDED_POOL_CLAIM',
    'SHIELDED_POOL_REFUND',
    'SHIELDED_POOL_RECLAIM',
    'CONFIDENTIAL_TRANSFER',
    'CONFIDENTIAL_ROLLOVER',
    'CONFIDENTIAL_WITHDRAW',
    'CONFIDENTIAL_RAGEQUIT',
    'PUBLIC_TRANSFER',
    'BUSINESS_PROPOSAL_EXECUTE',
    'KEY_REGISTER',
    'KEY_ROTATE'
  )),
  asset_contract text not null check (asset_contract ~ '^0x[0-9a-f]{1,64}$'),
  public_amount_units numeric(39,0) check (public_amount_units is null or public_amount_units >= 0),
  destination_address text check (destination_address is null or destination_address ~ '^0x[0-9a-f]{1,64}$'),
  call_payload jsonb not null,
  outside_nonce text check (outside_nonce is null or outside_nonce ~ '^0x[0-9a-f]{1,64}$'),
  status text not null check (status in (
    'QUEUED',
    'SUBMITTED',
    'CONFIRMED',
    'REVERTED',
    'FAILED_RETRYABLE',
    'RECOVERY_REQUIRED'
  )),
  tx_hash text check (tx_hash is null or tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  block_number bigint,
  finality_status text,
  execution_status text,
  onchain_op_settled boolean not null default false,
  attempt_count integer not null default 0 check (attempt_count >= 0),
  max_attempts integer not null default 5 check (max_attempts >= 1),
  claimed_by text,
  claimed_at timestamptz,
  next_retry_at timestamptz,
  error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  confirmed_at timestamptz,
  unique (account_id, idempotency_key),
  unique (account_id, onchain_op_id)
);

create index starknet_operations_due_idx
  on starknet.operations(next_retry_at)
  where status in ('QUEUED', 'FAILED_RETRYABLE');

create index starknet_operations_submitted_idx
  on starknet.operations(updated_at)
  where status = 'SUBMITTED';

create table starknet.disclosures (
  id uuid primary key,
  account_id uuid not null references starknet.accounts(id),
  owner_address text not null check (owner_address ~ '^0x[0-9a-f]{1,64}$'),
  grant_id text not null check (grant_id ~ '^0x[0-9a-f]{1,64}$'),
  reviewer_address text not null check (reviewer_address ~ '^0x[0-9a-f]{1,64}$'),
  purpose_tag text not null check (purpose_tag in ('SUPPORT', 'COMPLIANCE', 'THIRD_PARTY')),
  scope_hash text not null check (scope_hash ~ '^0x[0-9a-f]{1,64}$'),
  incoming_only boolean not null default false,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  grant_tx_hash text check (grant_tx_hash is null or grant_tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  revoke_tx_hash text check (revoke_tx_hash is null or revoke_tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  onchain_confirmed boolean not null default false,
  created_at timestamptz not null default now(),
  unique (owner_address, grant_id)
);

create table starknet.disclosure_access_logs (
  id uuid primary key,
  disclosure_id uuid references starknet.disclosures(id),
  operator_address text not null check (operator_address ~ '^0x[0-9a-f]{1,64}$'),
  operator_role text not null check (operator_role in ('SUPPORT', 'COMPLIANCE')),
  case_id_hash text not null check (case_id_hash ~ '^0x[0-9a-f]{1,64}$'),
  scope_hash text not null check (scope_hash ~ '^0x[0-9a-f]{1,64}$'),
  onchain_entry_id bigint,
  tx_hash text check (tx_hash is null or tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  created_at timestamptz not null default now()
);

create table starknet.treasury_reconciliations (
  id uuid primary key,
  chain_id text not null,
  block_number bigint not null,
  asset_contract text not null,
  gateway_balance_units numeric(39,0) not null,
  gateway_allowance_units numeric(39,0) not null,
  vault_balance_units numeric(39,0) not null,
  ledger_backing_units numeric(39,0) not null,
  pool_balance_units numeric(39,0) not null,
  pool_pending_units numeric(39,0) not null,
  ledger_gateway_locked boolean not null,
  direct_bypass_events_found integer not null default 0,
  healthy boolean not null,
  anomalies jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create table starknet.indexer_cursors (
  contract_address text primary key,
  last_block_number bigint not null default 0,
  updated_at timestamptz not null default now()
);

alter table starknet.accounts enable row level security;
alter table starknet.key_lifecycle enable row level security;
alter table starknet.deposits enable row level security;
alter table starknet.operations enable row level security;
alter table starknet.disclosures enable row level security;
alter table starknet.disclosure_access_logs enable row level security;
alter table starknet.treasury_reconciliations enable row level security;
alter table starknet.indexer_cursors enable row level security;

create policy app_own on starknet.accounts for all to obiba_app using (owner_uid = ops.current_uid()) with check (owner_uid = ops.current_uid());
create policy app_own on starknet.key_lifecycle for all to obiba_app
  using (exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()))
  with check (exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()));
create policy app_own on starknet.deposits for all to obiba_app using (owner_uid = ops.current_uid()) with check (owner_uid = ops.current_uid());
create policy app_own on starknet.operations for all to obiba_app using (owner_uid = ops.current_uid()) with check (owner_uid = ops.current_uid());
create policy app_own on starknet.disclosures for all to obiba_app
  using (exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()))
  with check (exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()));
create policy app_own on starknet.disclosure_access_logs for select to obiba_app
  using (exists (select 1 from starknet.disclosures d join starknet.accounts a on a.id = d.account_id where d.id = disclosure_id and a.owner_uid = ops.current_uid()));
create policy app_read on starknet.treasury_reconciliations for select to obiba_app using (true);
create policy app_read on starknet.indexer_cursors for select to obiba_app using (true);

create policy worker_all on starknet.accounts for all to obiba_worker using (true) with check (true);
create policy worker_all on starknet.key_lifecycle for all to obiba_worker using (true) with check (true);
create policy worker_all on starknet.deposits for all to obiba_worker using (true) with check (true);
create policy worker_all on starknet.operations for all to obiba_worker using (true) with check (true);
create policy worker_all on starknet.disclosures for all to obiba_worker using (true) with check (true);
create policy worker_all on starknet.disclosure_access_logs for all to obiba_worker using (true) with check (true);
create policy worker_all on starknet.treasury_reconciliations for all to obiba_worker using (true) with check (true);
create policy worker_all on starknet.indexer_cursors for all to obiba_worker using (true) with check (true);

create policy ops_read on starknet.accounts for select to obiba_ops using (true);
create policy ops_read on starknet.key_lifecycle for select to obiba_ops using (true);
create policy ops_read on starknet.deposits for select to obiba_ops using (true);
create policy ops_read on starknet.operations for select to obiba_ops using (true);
create policy ops_read on starknet.disclosures for select to obiba_ops using (true);
create policy ops_read on starknet.disclosure_access_logs for select to obiba_ops using (true);
create policy ops_read on starknet.treasury_reconciliations for select to obiba_ops using (true);
create policy ops_read on starknet.indexer_cursors for select to obiba_ops using (true);

revoke all on all tables in schema starknet from public;
grant usage on schema starknet to obiba_app, obiba_worker, obiba_ops;
grant select, insert, update on starknet.accounts, starknet.key_lifecycle, starknet.deposits, starknet.operations, starknet.disclosures to obiba_app;
grant select on starknet.disclosure_access_logs, starknet.treasury_reconciliations, starknet.indexer_cursors to obiba_app;
grant select, insert, update on all tables in schema starknet to obiba_worker;
grant select on all tables in schema starknet to obiba_ops;
