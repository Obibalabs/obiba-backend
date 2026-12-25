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
       and d.detected_at >= s.created_at
     where d.account_id = p_account and d.destination = 'SAVINGS' and d.status = 'COMPLETED' and d.mode = 'PUBLIC_ONLY'
       and not exists (select 1 from starknet.savings_returns q where q.deposit_id = d.id and q.state in ('QUEUED', 'RETURNED'))
       and (p_force or d.completed_at <= now() - interval '5 minutes'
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

do $$
declare
  r record;
begin
  for r in
    select s.id, s.account_id, s.wallet_address, s.units, s.created_at, s.settled_at
      from starknet.savings_returns s join starknet.deposit_tracking d on d.id = s.deposit_id
     where s.state = 'RETURNED' and d.detected_at < s.created_at
     order by s.created_at desc
  loop
    update starknet.savings_returns set deposit_id = coalesce((
      select d.id from starknet.deposit_tracking d
       where d.account_id = r.account_id and d.destination = 'SAVINGS' and d.status = 'COMPLETED'
         and d.sender = r.wallet_address and d.amount_units = r.units
         and d.detected_at >= r.created_at and d.detected_at <= r.settled_at
         and not exists (select 1 from starknet.savings_returns q where q.deposit_id = d.id and q.id <> r.id)
       order by d.detected_at limit 1), deposit_id)
     where id = r.id;
  end loop;
end $$;

grant select (account_id, settled_block) on starknet.strk20_ledger_entries to obiba_savings_indexer;
create policy indexer_read on starknet.strk20_ledger_entries for select to obiba_savings_indexer using (true);
