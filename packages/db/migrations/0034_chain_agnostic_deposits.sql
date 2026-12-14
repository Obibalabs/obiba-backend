alter table ops.deposits
  drop constraint if exists deposits_provider_check;

alter table ops.deposits
  add constraint deposits_provider_check check (provider ~ '^[a-z0-9_-]{2,32}$');

alter table ops.deposits
  drop constraint if exists deposits_evm_complete;

alter table ops.deposits
  add constraint deposits_evm_complete check (
    source_chain_id is null or (
      privacy_mode is not null and source_network is not null and source_asset is not null
      and token_decimals is not null and refund_address is not null and destination_network is not null
      and destination_asset is not null and destination_address is not null and deadline is not null and quote_verified_at is not null
    )
  );

alter table ops.deposits
  alter column account_id drop not null;

alter table ops.deposits
  add column if not exists destination_chain text check (destination_chain ~ '^[a-z0-9-]{2,32}$'),
  add column if not exists destination_adapter text check (destination_adapter ~ '^[a-z0-9_-]{2,64}$'),
  add column if not exists destination_id text check (length(destination_id) between 2 and 128),
  add column if not exists destination_usdc_contract text check (length(destination_usdc_contract) between 2 and 128),
  add column if not exists privacy_pool_id text check (length(privacy_pool_id) between 2 and 128),
  add column if not exists route_id text check (length(route_id) between 2 and 200),
  add column if not exists destination_tx_hash text check (length(destination_tx_hash) between 16 and 128),
  add column if not exists requires_shielding boolean not null default false,
  add column if not exists shielding_status text check (shielding_status in ('NOT_REQUIRED', 'PENDING', 'CONFIRMED', 'FAILED')),
  add column if not exists shielding_tx_hash text check (length(shielding_tx_hash) between 16 and 128),
  add column if not exists confidential_settlement_ref text check (length(confidential_settlement_ref) between 2 and 160),
  add column if not exists shielding_error text check (length(shielding_error) <= 200),
  add column if not exists shielding_attempts integer not null default 0 check (shielding_attempts >= 0),
  add column if not exists actual_settled_amount numeric(78, 0) check (actual_settled_amount >= 0),
  add column if not exists actual_credited_amount numeric(78, 0) check (actual_credited_amount >= 0),
  add column if not exists orchestration_state text check (length(orchestration_state) between 2 and 48);

update ops.deposits
   set destination_chain = coalesce(destination_chain, 'near'),
       destination_adapter = coalesce(destination_adapter, 'near-public'),
       shielding_status = coalesce(shielding_status, 'NOT_REQUIRED')
 where destination_chain is null;

create unique index if not exists deposits_confidential_ref_uniq
  on ops.deposits (destination_chain, confidential_settlement_ref)
  where confidential_settlement_ref is not null;

create index if not exists deposits_by_destination_chain
  on ops.deposits (destination_chain, status, updated_at);
