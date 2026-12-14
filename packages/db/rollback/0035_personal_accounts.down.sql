drop function if exists ledger.transfer_personal_public(uuid, uuid, uuid, numeric, jsonb);
drop function if exists ledger.personal_account_activity(uuid, integer, bigint);
drop function if exists ledger.personal_account_balance(uuid);
drop table if exists ops.personal_account_transfers;
drop table if exists identity.personal_accounts;
