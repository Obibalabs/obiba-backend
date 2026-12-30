do $$
begin
  if exists (select 1 from ops.savings_earn_old_signers) or exists (select 1 from ops.savings_earn_operations where verb = 'MOVE') then
    raise exception 'replaced keys are in use';
  end if;
end $$;
create or replace function ops.recovery_ready(p_uid text, p_kind text default null)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((
    select not u.recovery_gate or exists (
      select 1 from ops.recovery_vaults v
       where v.uid = u.uid and v.status = 'CURRENT' and v.ready_at is not null
         and (p_kind is null or exists (select 1 from ops.recovery_vault_items i where i.vault_id = v.vault_id and i.kind = p_kind)))
      from identity.users u where u.uid = p_uid), false);
$$;
create or replace function ops.recovery_refs(p_uid text)
returns table(kind text, ref text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select 'SAVINGS', b.account_id::text || ':' || b.tongo_x
    from starknet.savings_key_backups b join starknet.accounts a on a.id = b.account_id where a.owner_uid = p_uid and a.status <> 'ARCHIVED'
  union all
  select 'EARN', s.public_key from ops.savings_earn_signers s where s.uid = p_uid;
$$;
drop function ops.savings_earn_key_due(text);
drop table ops.savings_earn_old_signers;
alter table ops.savings_earn_operations drop constraint savings_earn_operations_verb_check;
alter table ops.savings_earn_operations add constraint savings_earn_operations_verb_check
  check (verb in ('ADD', 'WITHDRAW', 'EARN_ON', 'EARN_OFF'));
