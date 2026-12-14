drop index if exists ops.deposits_by_destination_chain;
drop index if exists ops.deposits_confidential_ref_uniq;

alter table ops.deposits
  drop column if exists orchestration_state,
  drop column if exists actual_credited_amount,
  drop column if exists actual_settled_amount,
  drop column if exists shielding_attempts,
  drop column if exists shielding_error,
  drop column if exists confidential_settlement_ref,
  drop column if exists shielding_tx_hash,
  drop column if exists shielding_status,
  drop column if exists requires_shielding,
  drop column if exists destination_tx_hash,
  drop column if exists route_id,
  drop column if exists privacy_pool_id,
  drop column if exists destination_usdc_contract,
  drop column if exists destination_id,
  drop column if exists destination_adapter,
  drop column if exists destination_chain;
