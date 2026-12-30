import type { Pool } from 'pg';

export const SCHEMA = `
create table if not exists enrolments (
  account text primary key,
  statement jsonb not null,
  statement_hash text not null,
  sealed_share jsonb not null,
  sealed_contact jsonb not null,
  passkeys text[] not null,
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists kept (
  account text not null references enrolments(account),
  statement_hash text not null,
  statement jsonb not null,
  sealed_share jsonb not null,
  sealed_contact jsonb not null,
  created_at timestamptz not null default now(),
  primary key (account, statement_hash)
);
create table if not exists cases (
  id uuid primary key,
  account text not null references enrolments(account),
  new_key text not null,
  opened_nonce text not null,
  status text not null check (status in ('OPEN', 'APPROVED', 'STOPPED')),
  stop_hash bytea not null,
  notified_at timestamptz,
  approved_by text,
  approval jsonb,
  signature jsonb,
  support jsonb,
  clearance jsonb,
  wrong_codes int not null default 0,
  cleared_by text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists cases_account on cases(account, created_at desc);
create table if not exists log (
  seq bigint primary key,
  at timestamptz not null,
  account text,
  kind text not null,
  detail jsonb not null,
  prev text not null,
  hash text not null unique,
  signature text not null
);
create or replace function log_is_final() returns trigger language plpgsql as $$ begin raise exception 'the log cannot be changed'; end $$;
create or replace trigger log_final before update or delete on log for each statement execute function log_is_final();
create or replace trigger log_no_truncate before truncate on log for each statement execute function log_is_final();
create table if not exists heads (
  seq bigint primary key,
  hash text not null,
  at timestamptz not null default now()
);
create or replace trigger heads_final before update or delete on heads for each statement execute function log_is_final();`;

export async function prepare(pool: Pool): Promise<void> {
  await pool.query(SCHEMA);
}
