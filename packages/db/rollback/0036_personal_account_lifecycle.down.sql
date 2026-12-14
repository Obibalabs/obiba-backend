drop table if exists identity.personal_account_events;
drop index if exists identity.personal_accounts_active_slot_uniq;
alter table identity.personal_accounts
  drop column if exists deactivated_at,
  drop column if exists suspended_at,
  drop column if exists deletion_requested_at,
  drop column if exists archived_at,
  drop column if exists status_reason;
