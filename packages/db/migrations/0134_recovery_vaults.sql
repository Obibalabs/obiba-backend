alter table identity.users add column recovery_gate boolean not null default false;
alter table identity.users alter column recovery_gate set default true;

create table ops.recovery_vaults (
  vault_id text primary key check (vault_id ~ '^[0-9a-f]{32}$'),
  uid text not null references identity.users(uid),
  account_id text not null check (account_id ~ '^[a-z0-9._-]{2,64}$'),
  statement jsonb not null,
  statement_hash text not null unique check (statement_hash ~ '^[0-9a-f]{64}$'),
  guardian_box jsonb not null,
  status text not null default 'PENDING' check (status in ('PENDING', 'CURRENT', 'OLD')),
  attestations jsonb not null default '[]',
  ready_at timestamptz,
  checked_at timestamptz,
  created_at timestamptz not null default now(),
  check (status <> 'CURRENT' or ready_at is not null)
);
create unique index recovery_vaults_one_current on ops.recovery_vaults(uid) where status = 'CURRENT';
create index recovery_vaults_owner on ops.recovery_vaults(uid, created_at desc);
alter table ops.recovery_vaults enable row level security;
create policy app_own on ops.recovery_vaults for all to obiba_app using (uid = ops.current_uid()) with check (uid = ops.current_uid());
create policy worker_all on ops.recovery_vaults for all to obiba_worker using (true) with check (true);
create policy guardian_read on ops.recovery_vaults for select to obiba_guardian_ro using (true);
create policy ops_read on ops.recovery_vaults for select to obiba_ops using (true);
grant select, insert on ops.recovery_vaults to obiba_app;
grant select on ops.recovery_vaults to obiba_worker, obiba_guardian_ro;
grant select (vault_id, uid, account_id, status, ready_at, checked_at, created_at) on ops.recovery_vaults to obiba_ops;

create table ops.recovery_vault_items (
  vault_id text not null references ops.recovery_vaults(vault_id),
  uid text not null references identity.users(uid),
  kind text not null check (kind in ('STELLAR', 'SAVINGS', 'EARN')),
  ref text not null check (length(ref) between 1 and 200),
  box jsonb not null,
  created_at timestamptz not null default now(),
  primary key (vault_id, kind, ref)
);
create index recovery_vault_items_owner on ops.recovery_vault_items(uid);
alter table ops.recovery_vault_items enable row level security;
create policy app_own on ops.recovery_vault_items for all to obiba_app using (uid = ops.current_uid()) with check (uid = ops.current_uid());
create policy ops_read on ops.recovery_vault_items for select to obiba_ops using (true);
grant select, insert on ops.recovery_vault_items to obiba_app;
create policy worker_read on ops.recovery_vault_items for select to obiba_worker using (true);
grant select (vault_id, uid, kind, ref) on ops.recovery_vault_items to obiba_worker;
grant select (vault_id, uid, kind, created_at) on ops.recovery_vault_items to obiba_ops;

create function ops.recovery_ready(p_uid text, p_kind text default null)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((
    select not u.recovery_gate or exists (
      select 1 from ops.recovery_vaults v
       where v.uid = u.uid and v.status = 'CURRENT' and v.ready_at is not null
         and (p_kind is null or exists (select 1 from ops.recovery_vault_items i where i.vault_id = v.vault_id and i.kind = p_kind)))
      from identity.users u where u.uid = p_uid), false);
$$;
revoke all on function ops.recovery_ready(text, text) from public;
grant execute on function ops.recovery_ready(text, text) to obiba_app, obiba_worker;

create function ops.recovery_refs(p_uid text)
returns table(kind text, ref text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select 'SAVINGS', b.account_id::text || ':' || b.tongo_x
    from starknet.savings_key_backups b join starknet.accounts a on a.id = b.account_id where a.owner_uid = p_uid and a.status <> 'ARCHIVED'
  union all
  select 'EARN', s.public_key from ops.savings_earn_signers s where s.uid = p_uid;
$$;
revoke all on function ops.recovery_refs(text) from public;
grant execute on function ops.recovery_refs(text) to obiba_app, obiba_worker, obiba_ops;

create table starknet.recovery_moves (
  id uuid primary key default gen_random_uuid(),
  recovery_id uuid not null references ops.recoveries(id),
  account_id uuid not null references starknet.accounts(id),
  owner_uid text not null references identity.users(uid),
  to_passkey_id uuid not null references identity.passkeys(id),
  to_key text not null check (length(to_key) = 44),
  to_x text not null check (to_x ~ '^0x[0-9a-f]{1,64}$'),
  to_y text not null check (to_y ~ '^0x[0-9a-f]{1,64}$'),
  state text not null default 'WAITING' check (state in ('WAITING', 'BEGUN', 'COMPLETE', 'STOPPED')),
  begin_tx_hash text check (begin_tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  finish_tx_hash text check (finish_tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  next_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (recovery_id, account_id)
);
create unique index recovery_moves_one_open on starknet.recovery_moves(account_id) where state in ('WAITING', 'BEGUN');
create index recovery_moves_due on starknet.recovery_moves(next_attempt_at) where state in ('WAITING', 'BEGUN');
alter table starknet.recovery_moves enable row level security;
create policy worker_all on starknet.recovery_moves for all to obiba_worker using (true) with check (true);
create policy app_own on starknet.recovery_moves for select to obiba_app using (owner_uid = ops.current_uid());
create policy guardian_read on starknet.recovery_moves for select to obiba_guardian_ro using (true);
grant select, insert, update on starknet.recovery_moves to obiba_worker;
grant select on starknet.recovery_moves to obiba_app, obiba_guardian_ro;
create policy guardian_read on starknet.accounts for select to obiba_guardian_ro using (true);
grant select (id, owner_uid, smart_account_address) on starknet.accounts to obiba_guardian_ro;

create function starknet.settle_recovery_move(p_id uuid, p_moved boolean)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  m starknet.recovery_moves;
begin
  select * into m from starknet.recovery_moves where id = p_id and state in ('WAITING', 'BEGUN') for update;
  if m.id is null then return false; end if;
  if p_moved then
    update starknet.account_provisioning set passkey_id = m.to_passkey_id where account_id = m.account_id;
    if not found then raise exception 'savings account binding changed'; end if;
    update starknet.accounts set passkey_x = m.to_x, passkey_y = m.to_y, updated_at = now() where id = m.account_id;
    update starknet.strk20_savings_settings set authorized_passkey_id = m.to_passkey_id, updated_at = now() where account_id = m.account_id;
    update starknet.strk20_approvals set state = 'SUPERSEDED', settled_at = now() where user_id = m.owner_uid and state = 'PENDING';
    update starknet.savings_returns set state = 'EXPIRED', call_payload = null, settled_at = now() where account_id = m.account_id and state = 'AUTHORIZED';
  end if;
  update starknet.recovery_moves set state = case when p_moved then 'COMPLETE' else 'STOPPED' end, updated_at = now() where id = m.id;
  insert into audit.log(actor, action, target, outcome, details)
    values ('worker', 'savings.recovery', m.account_id::text, case when p_moved then 'ALLOWED' else 'FAILED' end, jsonb_build_object('recovery', m.recovery_id));
  return true;
end $$;
revoke all on function starknet.settle_recovery_move(uuid, boolean) from public;
grant execute on function starknet.settle_recovery_move(uuid, boolean) to obiba_worker;

create function starknet.savings_key_id(p_account uuid)
returns table(tongo_x text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select b.tongo_x from starknet.savings_key_backups b join starknet.accounts a on a.id = b.account_id where b.account_id = p_account and a.owner_uid = ops.current_uid();
$$;
revoke all on function starknet.savings_key_id(uuid) from public;
grant execute on function starknet.savings_key_id(uuid) to obiba_app;

create function starknet.restore_savings_key(p_account uuid, p_wrapped_key text, p_wrap_iv text)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update starknet.savings_key_backups b set passkey_id = v.passkey_id, wrapped_key = p_wrapped_key, wrap_iv = p_wrap_iv
    from starknet.account_provisioning v
    join identity.passkeys k on k.id = v.passkey_id and k.status = 'active'
   where b.account_id = p_account and v.account_id = p_account and v.owner_uid = ops.current_uid() and k.uid = v.owner_uid
     and exists (select 1 from starknet.recovery_moves m where m.account_id = p_account and m.state = 'COMPLETE' and m.to_passkey_id = v.passkey_id);
  return found;
end $$;
revoke all on function starknet.restore_savings_key(uuid, text, text) from public;
grant execute on function starknet.restore_savings_key(uuid, text, text) to obiba_app;

create function ops.recovery_ready_account(p_account text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select ops.recovery_ready(a.uid) from chain.accounts a where a.account_id = p_account), true);
$$;
revoke all on function ops.recovery_ready_account(text) from public;
grant execute on function ops.recovery_ready_account(text) to obiba_app, obiba_worker;

create function ops.confirm_recovery_vault(p_vault text, p_statement_hash text, p_attestations jsonb)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v ops.recovery_vaults;
begin
  select * into v from ops.recovery_vaults where vault_id = p_vault and statement_hash = p_statement_hash and status in ('PENDING', 'CURRENT') for update;
  if v.vault_id is null then return false; end if;
  if v.status = 'PENDING' then
    if exists (select 1 from ops.recovery_vaults n where n.uid = v.uid and n.status = 'CURRENT' and n.created_at > v.created_at) then return false; end if;
    if exists (select 1 from ops.recovery_vaults o join ops.recovery_vault_items i on i.vault_id = o.vault_id
                where o.uid = v.uid and o.status = 'CURRENT'
                  and not exists (select 1 from ops.recovery_vault_items n where n.vault_id = v.vault_id and n.kind = i.kind and n.ref = i.ref)) then return false; end if;
    update ops.recovery_vaults set status = 'OLD'
     where uid = v.uid and vault_id <> v.vault_id and (status = 'CURRENT' or (status = 'PENDING' and created_at <= v.created_at));
  end if;
  update ops.recovery_vaults set status = 'CURRENT', attestations = p_attestations, ready_at = coalesce(ready_at, now()), checked_at = now() where vault_id = v.vault_id;
  return true;
end $$;
revoke all on function ops.confirm_recovery_vault(text, text, jsonb) from public;
grant execute on function ops.confirm_recovery_vault(text, text, jsonb) to obiba_app, obiba_worker;
