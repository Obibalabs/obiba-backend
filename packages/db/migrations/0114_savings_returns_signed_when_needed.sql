create table starknet.savings_add_intents (
  account_id uuid not null references starknet.accounts(id),
  owner_uid text not null,
  wallet_address text not null check (wallet_address ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  units numeric(39, 0) not null check (units > 0),
  created_at timestamptz not null default now(),
  primary key (account_id, wallet_address, units)
);
alter table starknet.savings_add_intents enable row level security;
create policy app_own on starknet.savings_add_intents to obiba_app using (owner_uid = ops.current_uid()) with check (
  owner_uid = ops.current_uid()
  and exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()
    and a.account_class = 'PERSONAL' and a.business_id is null));
create policy worker_read on starknet.savings_add_intents for select to obiba_worker using (true);
grant select, insert, update on starknet.savings_add_intents to obiba_app;
grant select on starknet.savings_add_intents to obiba_worker;

alter table starknet.savings_returns add column requested_for uuid references starknet.deposit_tracking(id);

create function starknet.savings_return_fits(p_deposit uuid, p_account uuid, p_wallet text, p_units numeric)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from starknet.deposit_tracking d join starknet.accounts a on a.id = d.account_id
     where d.id = p_deposit and d.account_id = p_account and a.owner_uid = ops.current_uid()
       and d.destination = 'SAVINGS' and d.status = 'COMPLETED' and d.mode = 'PUBLIC_ONLY'
       and d.sender = p_wallet and d.amount_units = p_units)
$$;
revoke all on function starknet.savings_return_fits(uuid, uuid, text, numeric) from public;
grant execute on function starknet.savings_return_fits(uuid, uuid, text, numeric) to obiba_app;

drop policy app_add on starknet.savings_returns;
create policy app_add on starknet.savings_returns for insert to obiba_app with check (
  owner_uid = ops.current_uid() and state = 'AUTHORIZED' and deposit_id is null and operation_id is null
  and (requested_for is null or starknet.savings_return_fits(requested_for, account_id, wallet_address, units))
  and exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()
    and a.account_class = 'PERSONAL' and a.business_id is null));

create function starknet.unfinished_savings_adds(p_account uuid)
returns table(deposit_id uuid, wallet_address text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with owned as (
    select a.id from starknet.accounts a
     where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL' and a.business_id is null
       and not exists (select 1 from starknet.strk20_operations o where o.account_id = a.id and o.direction = 'SHIELD'
         and (o.state = 'PREPARED' and o.reservation_expires_at > now()
           or o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED') and o.l2_confirmed_at is null))
  )
  select d.id, d.sender
    from starknet.deposit_tracking d join owned on owned.id = d.account_id
   where d.destination = 'SAVINGS' and d.status = 'COMPLETED' and d.mode = 'PUBLIC_ONLY'
     and d.amount_units <= (select p.waiting_units from starknet.public_position(p_account) p)
     and not exists (select 1 from starknet.savings_returns r where r.deposit_id = d.id and r.state in ('QUEUED', 'RETURNED'))
     and not exists (
       select 1 from starknet.strk20_operations o
        where o.account_id = d.account_id and o.direction = 'SHIELD' and o.amount_units = d.amount_units
          and o.l2_confirmed_at is not null and o.state in ('SUBMITTED', 'RECONCILED') and o.created_at >= d.completed_at
          and not exists (select 1 from starknet.deposit_tracking n where n.account_id = d.account_id and n.destination = 'SAVINGS'
            and n.status = 'COMPLETED' and n.amount_units = d.amount_units and n.completed_at > d.completed_at and n.completed_at <= o.created_at))
$$;
revoke all on function starknet.unfinished_savings_adds(uuid) from public;
grant execute on function starknet.unfinished_savings_adds(uuid) to obiba_app, obiba_worker;

create or replace function starknet.queue_savings_returns(p_account uuid, p_force boolean)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_waiting numeric;
  r record;
begin
  perform 1 from starknet.accounts where id = p_account for update;
  with closed as (
    update starknet.strk20_operations set state = 'EXPIRED', updated_at = now()
     where account_id = p_account and direction = 'SHIELD' and state = 'PREPARED' and transaction_hash is null
       and (p_force or reservation_expires_at <= now())
    returning id
  ) delete from starknet.strk20_note_reservations where operation_id in (select id from closed);
  if exists (select 1 from starknet.strk20_operations where account_id = p_account and direction = 'SHIELD'
       and state in ('PREPARED', 'SUBMISSION_UNKNOWN', 'SUBMITTED') and l2_confirmed_at is null) then
    return;
  end if;
  select p.waiting_units into v_waiting from starknet.public_position(p_account) p;
  for r in
    select distinct on (d.id) d.id as deposit_id, s.id as return_id, s.units
      from starknet.deposit_tracking d
      join starknet.savings_returns s on s.account_id = d.account_id and s.state = 'AUTHORIZED'
       and s.wallet_address = d.sender and s.units = d.amount_units and s.expires_at > now() + interval '5 minutes'
       and (s.requested_for = d.id or s.requested_for is null and d.detected_at >= s.created_at)
     where d.account_id = p_account and d.destination = 'SAVINGS' and d.status = 'COMPLETED' and d.mode = 'PUBLIC_ONLY'
       and not exists (select 1 from starknet.savings_returns q where q.deposit_id = d.id and q.state in ('QUEUED', 'RETURNED'))
       and (p_force or s.requested_for = d.id or d.completed_at <= now() - interval '5 minutes'
         or exists (select 1 from starknet.strk20_operations o where o.account_id = d.account_id and o.direction = 'SHIELD'
              and o.created_at >= d.completed_at and o.state in ('EXPIRED', 'REVERTED', 'SUPERSEDED')))
     order by d.id desc, s.created_at desc
  loop
    exit when r.units > v_waiting;
    update starknet.savings_returns set state = 'QUEUED', deposit_id = r.deposit_id where id = r.return_id and state = 'AUTHORIZED';
    if found then
      v_waiting := v_waiting - r.units;
      update starknet.strk20_autoshield_queue set state = 'SKIPPED', skip_reason = 'RETURNED', updated_at = now()
       where deposit_id = r.deposit_id and state = 'PENDING';
    end if;
  end loop;
end $$;
