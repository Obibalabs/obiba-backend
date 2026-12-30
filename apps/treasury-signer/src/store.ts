import type { Pool } from 'pg';

export const SCHEMA = `
create table if not exists signed_intents (
  id uuid primary key,
  business text not null,
  order_id text not null,
  run integer not null,
  kind text not null check (kind in ('shield', 'line', 'return')),
  line_index integer,
  deposit_address text not null,
  deposit_memo text,
  asset_id text not null,
  amount_in numeric(39,0) not null,
  amount_out numeric(39,0),
  payload text not null,
  signature text not null,
  public_key text not null,
  expires_at timestamptz not null,
  status text not null check (status in ('ACTIVE', 'REFUNDED', 'EXPIRED_UNDEPOSITED', 'SETTLED')),
  last_oneclick_status text,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create unique index if not exists signed_intents_shield_active on signed_intents(business, order_id, run) where kind = 'shield' and status in ('ACTIVE', 'SETTLED');
create unique index if not exists signed_intents_line_active on signed_intents(business, order_id, run, line_index) where kind = 'line' and status in ('ACTIVE', 'SETTLED');
create unique index if not exists signed_intents_return_active on signed_intents(business, order_id, run) where kind = 'return' and status = 'ACTIVE';
create unique index if not exists signed_intents_deposit on signed_intents(deposit_address, coalesce(deposit_memo, ''));
create index if not exists signed_intents_run on signed_intents(business, order_id, run, kind);
create table if not exists log (
  seq bigint primary key,
  at timestamptz not null,
  kind text not null,
  detail jsonb not null,
  prev text not null,
  hash text not null unique,
  signature text not null
);
create or replace function signer_log_is_final() returns trigger language plpgsql as $$ begin raise exception 'the log cannot be changed'; end $$;
create or replace trigger signer_log_final before update or delete on log for each statement execute function signer_log_is_final();
create or replace trigger signer_log_no_truncate before truncate on log for each statement execute function signer_log_is_final();`;

export async function prepare(pool: Pool): Promise<void> {
  await pool.query(SCHEMA);
}
