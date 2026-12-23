create table starknet.strk20_viewing_keys (
  account_address text primary key,
  account_id uuid not null references starknet.accounts(id) on delete cascade,
  owner_uid text not null,
  kek_id text not null,
  sealed bytea not null,
  created_at timestamptz not null default now(),
  rotated_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  constraint viewing_keys_address_check check (account_address ~ '^0x[0-9a-f]{1,64}$'),
  constraint viewing_keys_kek_check check (kek_id ~ '^[0-9a-f]{16}$'),
  constraint viewing_keys_sealed_check check (octet_length(sealed) = 60)
);

create unique index viewing_keys_by_account on starknet.strk20_viewing_keys (account_id);
create index viewing_keys_live on starknet.strk20_viewing_keys (revoked_at) where revoked_at is null;

alter table starknet.strk20_viewing_keys enable row level security;

create policy worker_all on starknet.strk20_viewing_keys for all to obiba_worker using (true) with check (true);

create or replace function starknet.strk20_viewing_key_state(p_account uuid)
returns table (stored boolean, revoked boolean, rotated_at timestamptz)
language sql stable security definer set search_path = pg_catalog as $$
  select k.revoked_at is null, k.revoked_at is not null, k.rotated_at
  from starknet.strk20_viewing_keys k
  join starknet.accounts a on a.id = k.account_id
  where k.account_id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
$$;

revoke all on function starknet.strk20_viewing_key_state(uuid) from public;
grant execute on function starknet.strk20_viewing_key_state(uuid) to obiba_app;

grant select, insert, update, delete on starknet.strk20_viewing_keys to obiba_worker;

create view starknet.strk20_viewing_key_health
  with (security_invoker = false) as
  select account_id, kek_id, created_at, rotated_at, last_used_at, revoked_at
  from starknet.strk20_viewing_keys;

grant select on starknet.strk20_viewing_key_health to obiba_ops;
