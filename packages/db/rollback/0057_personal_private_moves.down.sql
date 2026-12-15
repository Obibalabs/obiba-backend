do $$
begin
  if exists (select 1 from ops.personal_account_transfers where execution_method = 'CUSTODY_SHIELD_BATCH' and status = 'PROCESSING') then
    raise exception 'private moves in flight: finish or recover them before rolling back 0057';
  end if;
end $$;
select bridge.fail_private_move(t.id, 'move_paused')
  from ops.personal_account_transfers t
 where t.execution_method = 'CUSTODY_SHIELD_BATCH' and t.status = 'PENDING';
drop function if exists bridge.complete_private_move(uuid, text, text);
drop function if exists bridge.fail_private_move(uuid, text);
drop function if exists bridge.defer_private_move(uuid, text, integer);
drop function if exists bridge.claim_private_move(uuid);
drop function if exists bridge.custody_backing(text, integer);
drop function if exists bridge.due_private_moves(integer);
drop function if exists ledger.hold_personal_private_move(uuid, uuid, numeric);
drop index if exists ops.personal_private_moves_due;
alter table ops.personal_account_transfers
  drop column if exists shield_batch,
  drop column if exists shield_claimed_at,
  drop column if exists shield_next_at;
alter table ops.personal_account_transfers drop constraint if exists personal_account_transfers_execution_method_check;
alter table ops.personal_account_transfers add constraint personal_account_transfers_execution_method_check
  check (execution_method in ('INTERNAL_LEDGER', 'ON_CHAIN_BRIDGE_SHIELD', 'CONFIDENTIAL_WITHDRAWAL')) not valid;
