alter table ops.savings_earn_operations drop constraint savings_earn_operations_verb_check;
alter table ops.savings_earn_operations add constraint savings_earn_operations_verb_check
  check (verb in ('ADD', 'WITHDRAW', 'EARN_ON', 'EARN_OFF', 'MOVE'));

create table ops.savings_earn_old_signers (
  signer_id text primary key check (signer_id ~ '^[0-9a-f]{64}$'),
  uid text not null references ops.savings_earn_signers(uid) on delete restrict,
  public_key text not null unique,
  replaced_at timestamptz not null default now(),
  emptied_at timestamptz
);
create index savings_earn_old_signers_owner on ops.savings_earn_old_signers(uid) where emptied_at is null;
alter table ops.savings_earn_old_signers enable row level security;
create policy app_own on ops.savings_earn_old_signers for all to obiba_app
  using (uid = ops.current_uid()) with check (uid = ops.current_uid());
create policy ops_read on ops.savings_earn_old_signers for select to obiba_ops using (true);
grant select, insert on ops.savings_earn_old_signers to obiba_app;
grant update (emptied_at) on ops.savings_earn_old_signers to obiba_app;
grant select (uid, replaced_at, emptied_at) on ops.savings_earn_old_signers to obiba_ops;

create function ops.savings_earn_key_due(p_uid text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from ops.savings_earn_signers s
     where s.uid = p_uid
       and (exists (select 1 from ops.recoveries r where r.uid = s.uid and r.status = 'COMPLETED' and r.updated_at > s.created_at)
         or exists (select 1 from ops.savings_earn_key_copies k join identity.passkeys p on p.uid = k.uid and p.credential_id = k.ref_id
                     where k.uid = s.uid and k.kind = 'passkey' and p.status = 'revoked')));
$$;
revoke all on function ops.savings_earn_key_due(text) from public;
grant execute on function ops.savings_earn_key_due(text) to obiba_app, obiba_worker, obiba_ops;

create or replace function ops.recovery_ready(p_uid text, p_kind text default null)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((
    select (p_kind is distinct from 'EARN' or not ops.savings_earn_key_due(p_uid))
       and (not u.recovery_gate or exists (
      select 1 from ops.recovery_vaults v
       where v.uid = u.uid and v.status = 'CURRENT' and v.ready_at is not null
         and (p_kind is null or exists (
           select 1 from ops.recovery_vault_items i
            where i.vault_id = v.vault_id and i.kind = p_kind
              and (p_kind <> 'EARN' or not exists (select 1 from ops.savings_earn_signers s where s.uid = u.uid and s.public_key <> i.ref))))))
      from identity.users u where u.uid = p_uid), false);
$$;

create or replace function ops.recovery_refs(p_uid text)
returns table(kind text, ref text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select 'SAVINGS', b.account_id::text || ':' || b.tongo_x
    from starknet.savings_key_backups b join starknet.accounts a on a.id = b.account_id where a.owner_uid = p_uid and a.status <> 'ARCHIVED'
  union all
  select 'EARN', s.public_key from ops.savings_earn_signers s where s.uid = p_uid
  union all
  select 'EARN', o.public_key from ops.savings_earn_old_signers o where o.uid = p_uid and o.emptied_at is null;
$$;
