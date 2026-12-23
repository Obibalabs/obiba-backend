do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'obiba_savings_indexer') then
    create role obiba_savings_indexer nologin;
  end if;
end $$;

grant usage on schema starknet, audit, ops to obiba_savings_indexer;

create table starknet.strk20_background_sync (
  account_id uuid primary key references starknet.accounts(id) on delete cascade,
  owner_uid text not null,
  enabled boolean not null,
  decided_at timestamptz not null default now(),
  revoked_at timestamptz
);

create index strk20_background_sync_by_owner on starknet.strk20_background_sync (owner_uid);

alter table starknet.strk20_background_sync enable row level security;

create policy worker_all on starknet.strk20_background_sync for all to obiba_worker using (true) with check (true);
create policy indexer_read on starknet.strk20_background_sync for select to obiba_savings_indexer using (true);
create policy app_own on starknet.strk20_background_sync for select to obiba_app
  using (owner_uid = ops.current_uid());

grant select, insert, update, delete on starknet.strk20_background_sync to obiba_worker;
grant select on starknet.strk20_background_sync to obiba_savings_indexer, obiba_app, obiba_ops;
create policy ops_read on starknet.strk20_background_sync for select to obiba_ops using (true);

create function starknet.set_strk20_background_sync(p_account uuid, p_enabled boolean)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
begin
  if v_uid is null then return false; end if;
  if not exists (
    select 1 from starknet.accounts a
     where a.id = p_account and a.owner_uid = v_uid and a.account_class = 'PERSONAL'
  ) then
    return false;
  end if;
  insert into starknet.strk20_background_sync (account_id, owner_uid, enabled, decided_at, revoked_at)
    values (p_account, v_uid, p_enabled, statement_timestamp(),
            case when p_enabled then null else statement_timestamp() end)
  on conflict (account_id) do update
    set enabled = excluded.enabled, decided_at = statement_timestamp(),
        revoked_at = case when excluded.enabled then null else statement_timestamp() end;
  if not p_enabled then
    update starknet.strk20_viewing_keys
       set sealed = decode(repeat('00', 60), 'hex'), revoked_at = statement_timestamp()
     where account_id = p_account and revoked_at is null;
    delete from indexing.balance_snapshots
     where provider_id = 'starknet-strk20' and account_ref = p_account::text;
  end if;
  insert into audit.log (actor, action, target, outcome, details)
    values (v_uid, 'savings.background_sync', p_account::text, 'ALLOWED',
            jsonb_build_object('enabled', p_enabled));
  return true;
end $$;

revoke all on function starknet.set_strk20_background_sync(uuid, boolean) from public;
grant execute on function starknet.set_strk20_background_sync(uuid, boolean) to obiba_app;

revoke all on starknet.strk20_viewing_keys from obiba_worker;
grant select (account_address, account_id, owner_uid, kek_id, created_at, rotated_at, last_used_at, revoked_at),
      update (sealed, revoked_at, last_used_at)
  on starknet.strk20_viewing_keys to obiba_worker;

grant select, insert, update on starknet.strk20_viewing_keys to obiba_savings_indexer;
create policy indexer_all on starknet.strk20_viewing_keys for all to obiba_savings_indexer using (true) with check (true);

grant select on starknet.accounts, starknet.strk20_note_snapshots, starknet.strk20_notes,
      starknet.strk20_note_reservations, starknet.strk20_operations to obiba_savings_indexer;
create policy indexer_read on starknet.accounts for select to obiba_savings_indexer using (true);
create policy indexer_read on starknet.strk20_note_snapshots for select to obiba_savings_indexer using (true);
create policy indexer_read on starknet.strk20_notes for select to obiba_savings_indexer using (true);
create policy indexer_read on starknet.strk20_note_reservations for select to obiba_savings_indexer using (true);
create policy indexer_read on starknet.strk20_operations for select to obiba_savings_indexer using (true);

grant insert on audit.log to obiba_savings_indexer;
grant usage on sequence audit.log_id_seq to obiba_savings_indexer;

grant execute on function starknet.felt_key(text) to obiba_savings_indexer;
