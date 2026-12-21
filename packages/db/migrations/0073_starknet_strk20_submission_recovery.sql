alter table starknet.strk20_operations
  drop constraint strk20_operations_state_check,
  add constraint strk20_operations_state_check check (state in (
    'PREPARED', 'SUBMISSION_UNKNOWN', 'SUBMITTED', 'RECONCILED', 'REVERTED', 'EXPIRED', 'SUPERSEDED'
  )),
  add column submission_nonce text check (submission_nonce ~ '^0x(0|[1-9a-f][0-9a-f]{0,63})$'),
  add column proof_block_number bigint check (proof_block_number >= 0),
  add column proof_block_hash text check (proof_block_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  add column replacement_tx_hash text check (replacement_tx_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  add column replacement_block_number bigint check (replacement_block_number >= 0),
  add column replacement_block_hash text check (replacement_block_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  add constraint strk20_submission_anchor check (
    (submission_nonce is null and proof_block_number is null and proof_block_hash is null)
    or (transaction_hash is not null and submission_nonce is not null and proof_block_number is not null and proof_block_hash is not null)
  ),
  add constraint strk20_replacement_anchor check (
    (state <> 'SUPERSEDED' and replacement_tx_hash is null and replacement_block_number is null and replacement_block_hash is null)
    or (state = 'SUPERSEDED' and replacement_tx_hash <> transaction_hash and replacement_tx_hash is not null
        and replacement_block_number is not null and replacement_block_hash is not null)
  );
