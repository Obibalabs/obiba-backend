drop index if exists starknet.strk20_one_active_debit;
create unique index strk20_one_active_debit on starknet.strk20_operations(account_id)
  where state in ('PREPARED', 'SUBMISSION_UNKNOWN', 'SUBMITTED') and l2_confirmed_at is null;
