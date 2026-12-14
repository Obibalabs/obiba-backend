begin;
drop table ops.deposit_findings;
drop table ops.deposit_refunds;
drop table ops.deposit_settlements;
drop table ops.evm_watch_cursor;
drop table ops.evm_source_transfers;
drop table ops.deposit_events;
drop index ops.deposits_client_request;
drop index ops.deposits_credit_evidence;
drop index ops.deposits_by_uid;
drop index ops.deposits_due;
drop index ops.deposits_by_correlation;
alter table ops.deposits drop constraint deposits_evm_complete;
alter table ops.deposits
  drop column provider,
  drop column privacy_mode,
  drop column source_network,
  drop column source_chain_id,
  drop column source_token,
  drop column source_asset,
  drop column source_address,
  drop column token_decimals,
  drop column refund_address,
  drop column destination_network,
  drop column destination_asset,
  drop column destination_address,
  drop column min_amount_in,
  drop column expected_amount_out,
  drop column fees,
  drop column quote_verified_at,
  drop column deadline,
  drop column provider_status,
  drop column next_check_at,
  drop column check_failures,
  drop column last_error,
  drop column client_request_id;
drop trigger users_privacy_mode_permanent on identity.users;
drop function identity.keep_privacy_mode();
alter table identity.users drop column privacy_mode;
revoke select on ledger.journals from obiba_indexer;
delete from obiba_migrations.applied where name = '0028_evm_deposits.sql';
commit;
