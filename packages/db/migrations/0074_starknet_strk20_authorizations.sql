create table starknet.strk20_authorizations (
  digest text primary key check (digest ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  operation_id uuid not null references starknet.strk20_operations(id),
  account_id uuid not null references starknet.accounts(id),
  owner_uid text not null,
  stage text not null check (stage in ('ALLOWANCE', 'PROOF', 'SUBMIT')),
  chain_id text not null check (chain_id ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  pool_address text not null check (pool_address ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  account_address text not null check (account_address ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  asset text not null check (asset ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  direction text not null check (direction in ('SHIELD', 'TRANSFER', 'WITHDRAW')),
  amount_units numeric(39,0) not null check (amount_units > 0 and amount_units < 340282366920938463463374607431768211456),
  recipient_address text check (recipient_address ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  max_gas_fee numeric(39,0) not null check (max_gas_fee >= 0 and max_gas_fee < 340282366920938463463374607431768211456),
  max_pool_fee numeric(39,0) not null check (max_pool_fee >= 0 and max_pool_fee < 340282366920938463463374607431768211456),
  created_at timestamptz not null default now(),
  unique (operation_id, stage),
  check ((direction = 'TRANSFER') = (recipient_address is not null)),
  check (recipient_address is null or recipient_address <> account_address),
  check (account_address <> pool_address)
);

create index strk20_authorizations_operation on starknet.strk20_authorizations(operation_id);

alter table starknet.strk20_authorizations enable row level security;

create policy strk20_authorizations_worker on starknet.strk20_authorizations for all to obiba_worker using (true) with check (true);

grant select, insert on starknet.strk20_authorizations to obiba_worker;
