create table starknet.strk20_fee_sponsorships (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references starknet.accounts(id),
  operation_id uuid references starknet.strk20_operations(id),
  units_fri numeric(39,0) not null check (units_fri > 0),
  state text not null default 'PLANNED' check (state in ('PLANNED', 'SUBMITTED', 'SETTLED', 'FAILED')),
  transaction_hash text unique check (transaction_hash ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((state in ('SUBMITTED', 'SETTLED')) = (transaction_hash is not null))
);

create unique index strk20_one_open_sponsorship on starknet.strk20_fee_sponsorships(account_id)
  where state in ('PLANNED', 'SUBMITTED');
create index strk20_sponsorship_day on starknet.strk20_fee_sponsorships(created_at)
  where state <> 'FAILED';

alter table starknet.strk20_fee_sponsorships enable row level security;
create policy strk20_sponsorship_worker on starknet.strk20_fee_sponsorships for all to obiba_worker using (true) with check (true);
grant select, insert, update on starknet.strk20_fee_sponsorships to obiba_worker;
