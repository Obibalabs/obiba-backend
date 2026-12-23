create table starknet.strk20_approvals (
  digest text primary key,
  user_id text not null,
  challenge jsonb not null,
  signature text[],
  state text not null default 'PENDING' check (state in ('PENDING', 'APPROVED', 'DENIED', 'SUPERSEDED', 'EXPIRED')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  settled_at timestamptz,
  constraint approvals_digest_check check (digest ~ '^0x[0-9a-f]{1,64}$'),
  constraint approvals_signature_check check ((state = 'APPROVED') = (signature is not null)),
  constraint approvals_settled_check check ((state = 'PENDING') = (settled_at is null)),
  constraint approvals_window_check check (expires_at > created_at)
);

create unique index strk20_one_open_approval on starknet.strk20_approvals (user_id) where state = 'PENDING';
create index strk20_approvals_expiry on starknet.strk20_approvals (expires_at) where state = 'PENDING';

alter table starknet.strk20_approvals enable row level security;

create policy worker_all on starknet.strk20_approvals for all to obiba_worker using (true) with check (true);

grant select, insert, update, delete on starknet.strk20_approvals to obiba_worker;

create view starknet.strk20_approval_health
  with (security_invoker = false) as
  select digest, state, created_at, expires_at, settled_at from starknet.strk20_approvals;

grant select on starknet.strk20_approval_health to obiba_ops;
