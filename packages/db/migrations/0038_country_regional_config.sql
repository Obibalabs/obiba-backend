alter table identity.users
  add column if not exists country_code text not null default 'GH' check (country_code ~ '^[A-Z]{2}$');

alter table identity.users
  alter column phone_e164 drop not null;

alter table identity.users
  drop constraint if exists users_phone_e164_check;

alter table identity.users
  add constraint users_phone_e164_check
  check (phone_e164 is null or phone_e164 ~ '^\+[1-9][0-9]{6,14}$');

grant insert (country_code), update (country_code, phone_e164) on identity.users to obiba_app;

create table if not exists ops.simulated_offramps (
  id uuid primary key default gen_random_uuid(),
  uid text not null references identity.users(uid),
  country_code text not null check (country_code ~ '^[A-Z]{2}$'),
  local_currency text not null check (local_currency ~ '^[A-Z]{3}$'),
  usdc_amount numeric(39, 0) not null check (usdc_amount > 0),
  local_amount text,
  exchange_rate text,
  rate_source text,
  rate_as_of timestamptz,
  payout_method text not null check (length(payout_method) between 2 and 80),
  destination_label text not null check (length(destination_label) between 2 and 120),
  status text not null default 'SIMULATION_ONLY' check (status = 'SIMULATION_ONLY'),
  disclosure text not null check (length(disclosure) between 10 and 240),
  created_at timestamptz not null default now()
);

create index if not exists simulated_offramps_by_uid
  on ops.simulated_offramps(uid, created_at desc);

alter table ops.simulated_offramps enable row level security;
alter table ops.simulated_offramps force row level security;

drop policy if exists app_own on ops.simulated_offramps;
create policy app_own on ops.simulated_offramps
  to obiba_app
  using (uid = ops.current_uid())
  with check (uid = ops.current_uid());

grant select, insert on ops.simulated_offramps to obiba_app;
grant select on ops.simulated_offramps to obiba_ops;

create or replace function identity.update_user_country(
  p_country_code text,
  p_phone_e164 text default null,
  p_phone_changed boolean default false
)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
begin
  if v_uid is null then raise exception 'UNAUTHENTICATED'; end if;
  update identity.users
     set country_code = p_country_code,
         phone_e164 = case when p_phone_changed then p_phone_e164 else phone_e164 end,
         phone_verified_at = case when p_phone_changed then null else phone_verified_at end,
         updated_at = now()
   where uid = v_uid;
  return found;
end;
$$;

grant execute on function identity.update_user_country(text, text, boolean) to obiba_app;
