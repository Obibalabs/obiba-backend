do $$
begin
  if exists (select 1 from ops.recovery_vaults) or exists (select 1 from starknet.recovery_moves) then
    raise exception 'recovery backups are in use';
  end if;
end $$;
drop function starknet.savings_key_id(uuid);
drop function starknet.restore_savings_key(uuid, text, text);
drop function starknet.settle_recovery_move(uuid, boolean);
revoke select (id, owner_uid, smart_account_address) on starknet.accounts from obiba_guardian_ro;
drop policy guardian_read on starknet.accounts;
drop table starknet.recovery_moves;
drop function ops.confirm_recovery_vault(text, text, jsonb);
drop function ops.recovery_ready_account(text);
drop function ops.recovery_refs(text);
drop function ops.recovery_ready(text, text);
drop table ops.recovery_vault_items;
drop table ops.recovery_vaults;
alter table identity.users drop column recovery_gate;
