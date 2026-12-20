alter table starknet.account_provisioning
  add column admission_tx_hash text,
  add column admission_retry_at timestamptz,
  add column admission_completed_at timestamptz,
  add constraint account_provisioning_admission_target
    check (admission_retry_at is null or (account_id is not null and deployment_address is not null)),
  add constraint account_provisioning_admission_transaction
    check (admission_tx_hash is null or admission_retry_at is not null);

create index starknet_account_admission_due
  on starknet.account_provisioning (chain_id, asset_contract, next_attempt_at, owner_uid)
  where account_id is not null and deployment_address is not null and admission_completed_at is null;
