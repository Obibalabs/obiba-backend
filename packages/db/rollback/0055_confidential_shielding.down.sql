drop function if exists ops.shielding_reconciliation();
drop function if exists ops.request_shield_retry(uuid);
drop function if exists bridge.fail_shield_deposit(uuid, text);
drop function if exists bridge.defer_shield_deposit(uuid, text, integer);
drop function if exists bridge.complete_shield_deposit(uuid, text, text);
drop function if exists bridge.claim_shield_deposit(uuid);
drop function if exists bridge.due_shield_deposits(integer);
drop index if exists ops.deposits_shield_due;
update ops.deposits d
   set status = 'SHIELDING_FAILED', shielding_status = 'FAILED', shielding_error = 'shielding_paused', updated_at = now()
 where d.status = 'SHIELDING_PENDING' and ops.shieldable_deposit(d);
drop function if exists ops.shieldable_deposit(ops.deposits);
alter table ops.deposits
  drop column if exists shielding_batch,
  drop column if exists shielding_claimed_at,
  drop column if exists shielding_next_at;
