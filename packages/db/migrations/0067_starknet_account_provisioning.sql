create table starknet.account_provisioning (
  owner_uid text not null references identity.users(uid),
  chain_id text not null,
  asset_contract text not null,
  salt uuid not null default gen_random_uuid(),
  passkey_id uuid references identity.passkeys(id),
  deployment_address text unique,
  deployment_tx_hash text,
  deployment_retry_at timestamptz,
  account_id uuid unique references starknet.accounts(id),
  next_attempt_at timestamptz not null,
  primary key (owner_uid, chain_id, asset_contract),
  check ((passkey_id is null) = (deployment_address is null)),
  check (deployment_tx_hash is null or deployment_address is not null)
);

create index starknet_account_provisioning_due
  on starknet.account_provisioning (chain_id, asset_contract, next_attempt_at, owner_uid)
  where account_id is null;

alter table starknet.account_provisioning enable row level security;
create policy worker_all on starknet.account_provisioning
  for all to obiba_worker using (true) with check (true);
grant select, insert, update on starknet.account_provisioning to obiba_worker;
