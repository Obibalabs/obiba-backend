create table ops.savings_earn_signers (
  uid text primary key,
  public_key text not null unique,
  signer_id text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table ops.savings_earn_signers enable row level security;
create policy app_own on ops.savings_earn_signers for all to obiba_app
  using (uid = ops.current_uid()) with check (uid = ops.current_uid());
create policy ops_read on ops.savings_earn_signers for select to obiba_ops using (true);
grant select, insert, update on ops.savings_earn_signers to obiba_app;
grant select (uid, created_at) on ops.savings_earn_signers to obiba_ops;

create table ops.savings_earn_key_copies (
  uid text not null references ops.savings_earn_signers(uid) on delete cascade,
  copy_id text not null,
  kind text not null check (kind in ('passkey', 'kit')),
  ref_id text not null,
  wrapped_key text not null,
  wrap_iv text not null,
  ephemeral_pub text,
  created_at timestamptz not null default now(),
  primary key (uid, copy_id)
);

create index savings_earn_key_copies_kind_ref on ops.savings_earn_key_copies(uid, kind, ref_id);
alter table ops.savings_earn_key_copies enable row level security;
create policy app_own on ops.savings_earn_key_copies for all to obiba_app
  using (uid = ops.current_uid()) with check (uid = ops.current_uid());
grant select, insert, delete on ops.savings_earn_key_copies to obiba_app;

create table ops.savings_earn_operations (
  id uuid primary key,
  uid text not null references ops.savings_earn_signers(uid) on delete restrict,
  request_key uuid not null,
  verb text not null check (verb in ('ADD', 'WITHDRAW')),
  state text not null check (state in ('PREPARED', 'AWAITING_AUTHORIZATION', 'AUTHORIZED', 'SUBMITTED', 'SUBMISSION_UNKNOWN', 'CONFIRMED', 'FAILED', 'EXPIRED', 'SUPERSEDED')),
  origin_key text not null,
  origin_asset_id text not null,
  destination_asset_id text not null,
  amount_units text not null,
  quoted_out_units text not null,
  min_out_units text not null,
  decimals integer not null,
  recipient_address text not null,
  refund_address text not null,
  deposit_address text,
  deposit_memo text,
  signed_quote_json text not null,
  requested_deadline timestamptz not null,
  quote_deadline timestamptz not null,
  auth_expires_at timestamptz,
  intent_payload_json text,
  intent_hash text,
  destination_tx_hash text,
  pre_balance_shares text,
  reason text,
  occurred_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (uid, request_key)
);

create unique index savings_earn_operations_one_open on ops.savings_earn_operations(uid)
  where state in ('PREPARED', 'AWAITING_AUTHORIZATION', 'AUTHORIZED', 'SUBMITTED', 'SUBMISSION_UNKNOWN');
create index savings_earn_operations_uid_occurred on ops.savings_earn_operations(uid, occurred_at desc);
alter table ops.savings_earn_operations enable row level security;
create policy app_own on ops.savings_earn_operations for all to obiba_app
  using (uid = ops.current_uid()) with check (uid = ops.current_uid());
create policy ops_read on ops.savings_earn_operations for select to obiba_ops using (true);
grant select, insert, update on ops.savings_earn_operations to obiba_app;
grant select (id, uid, verb, state, reason, origin_key, deposit_address, intent_hash, destination_tx_hash, occurred_at, updated_at)
  on ops.savings_earn_operations to obiba_ops;
