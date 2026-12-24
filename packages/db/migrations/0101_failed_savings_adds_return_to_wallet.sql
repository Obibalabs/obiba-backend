create table starknet.savings_returns (
  id uuid primary key,
  account_id uuid not null references starknet.accounts(id),
  owner_uid text not null,
  wallet_address text not null check (wallet_address ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  units numeric(39, 0) not null check (units > 0),
  outside_nonce text not null check (outside_nonce ~ '^0x[1-9a-f][0-9a-f]{0,63}$'),
  expires_at timestamptz not null,
  call_payload jsonb,
  state text not null default 'AUTHORIZED' check (state in ('AUTHORIZED', 'QUEUED', 'RETURNED', 'UNUSED', 'EXPIRED', 'FAILED')),
  deposit_id uuid references starknet.deposit_tracking(id),
  operation_id uuid references starknet.operations(id),
  tx_hash text check (tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  unique (account_id, outside_nonce),
  constraint savings_return_target check (state not in ('QUEUED', 'RETURNED') or deposit_id is not null),
  constraint savings_return_payload check (state not in ('AUTHORIZED', 'QUEUED') or call_payload is not null)
);
create unique index savings_returns_deposit on starknet.savings_returns (deposit_id) where state in ('QUEUED', 'RETURNED');
create index savings_returns_open on starknet.savings_returns (account_id) where state in ('AUTHORIZED', 'QUEUED');
alter table starknet.savings_returns enable row level security;
create policy app_own on starknet.savings_returns for select to obiba_app using (owner_uid = ops.current_uid());
create policy app_add on starknet.savings_returns for insert to obiba_app with check (
  owner_uid = ops.current_uid() and state = 'AUTHORIZED' and deposit_id is null and operation_id is null
  and exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()
    and a.account_class = 'PERSONAL' and a.business_id is null));
create policy worker_all on starknet.savings_returns to obiba_worker using (true) with check (true);
grant select, insert on starknet.savings_returns to obiba_app;
grant select, insert, update on starknet.savings_returns to obiba_worker;

create or replace function starknet.public_position(p_account uuid)
returns table(chain_units numeric, waiting_units numeric, public_units numeric)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with acct as (
    select a.id, a.public_balance_units, a.last_synced_block from starknet.accounts a where a.id = p_account
  ),
  unsynced as (
    select coalesce(sum(e.units), 0) as units
      from starknet.strk20_ledger_entries e join acct on acct.id = e.account_id
      join starknet.strk20_operations o on o.id = e.operation_id
     where e.entry_kind = 'PUBLIC_USDC' and e.settled_block > acct.last_synced_block
       and (o.direction <> 'SHIELD' or o.l2_confirmed_block is null)
  ),
  confirmed as (
    select coalesce(sum(o.amount_units), 0) as units
      from starknet.strk20_operations o join acct on acct.id = o.account_id
     where o.direction = 'SHIELD' and o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED', 'RECONCILED')
       and o.l2_confirmed_block > acct.last_synced_block
  ),
  held as (
    select greatest(acct.public_balance_units + u.units - c.units, 0) as chain
      from acct cross join unsynced u cross join confirmed c
  ),
  waiting as (
    select coalesce(sum(b.posted), 0) as units
      from ledger.accounts la join ledger.balances b on b.account_id = la.id
     where la.domain = 'REAL' and la.currency = 'USDC' and la.ref = 'starknet-savings:' || p_account::text
  ),
  outgoing as (
    select coalesce(sum(s.units), 0) as units from starknet.savings_returns s
     where s.account_id = p_account and s.state = 'QUEUED'
  )
  select h.chain, greatest(least(h.chain, w.units) - r.units, 0), h.chain - least(h.chain, w.units)
    from held h cross join waiting w cross join outgoing r
$$;

create function starknet.queue_savings_returns(p_account uuid, p_force boolean)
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
revoke all on function starknet.queue_savings_returns(uuid, boolean) from public;

create function starknet.queue_due_savings_returns()
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_account uuid;
begin
  update starknet.savings_returns set state = 'EXPIRED', call_payload = null, settled_at = now()
   where state = 'AUTHORIZED' and expires_at <= now();
  for v_account in select distinct account_id from starknet.savings_returns where state = 'AUTHORIZED' order by account_id loop
    perform starknet.queue_savings_returns(v_account, false);
  end loop;
end $$;
revoke all on function starknet.queue_due_savings_returns() from public;
grant execute on function starknet.queue_due_savings_returns() to obiba_worker;

create function starknet.cancel_savings_add()
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_account uuid;
begin
  for v_account in select a.id from starknet.accounts a
     where a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL' and a.business_id is null loop
    perform starknet.queue_savings_returns(v_account, true);
  end loop;
  return exists (select 1 from starknet.savings_returns where owner_uid = ops.current_uid() and state = 'QUEUED');
end $$;
revoke all on function starknet.cancel_savings_add() from public;
grant execute on function starknet.cancel_savings_add() to obiba_app;

create function starknet.settle_savings_returns()
returns table(owner_uid text, account_id uuid, deposit_id uuid, amount_units text, tx_hash text, outcome text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  r record;
  v_deposit starknet.deposit_tracking;
begin
  for r in
    select s.id, s.owner_uid, s.account_id, s.deposit_id, s.units, s.expires_at, s.operation_id, o.status, o.tx_hash, o.block_number, o.error_code
      from starknet.savings_returns s join starknet.operations o on o.id = s.operation_id
     where s.state = 'QUEUED' and o.status in ('CONFIRMED', 'REVERTED', 'RECOVERY_REQUIRED')
     order by s.created_at limit 50 for update of s skip locked
  loop
    if r.status = 'CONFIRMED' and r.tx_hash is not null then
      perform ledger.move_starknet_funds(r.account_id, 'starknet_deposit_return:' || r.id::text, 'STARKNET_DEPOSIT_RETURN',
        array['starknet-savings:' || r.account_id::text, 'starknet:' || r.account_id::text], 'external:starknet', r.units,
        jsonb_build_object('deposit_id', r.deposit_id::text, 'tx_hash', r.tx_hash, 'network', 'starknet-sepolia'));
      update starknet.accounts set public_balance_units = greatest(public_balance_units - r.units, 0), updated_at = now()
       where accounts.id = r.account_id and last_synced_block < coalesce(r.block_number, 0);
      update starknet.savings_returns set state = 'RETURNED', tx_hash = r.tx_hash, call_payload = null, settled_at = now() where savings_returns.id = r.id;
      return query select r.owner_uid, r.account_id, r.deposit_id, r.units::text, r.tx_hash, 'RETURNED'::text;
    elsif r.status = 'REVERTED' then
      update starknet.savings_returns set state = 'FAILED', tx_hash = r.tx_hash, call_payload = null, settled_at = now() where savings_returns.id = r.id;
    elsif r.status = 'RECOVERY_REQUIRED' and r.expires_at <= now() then
      update starknet.savings_returns set state = 'FAILED', call_payload = null, settled_at = now() where savings_returns.id = r.id;
    elsif r.status = 'RECOVERY_REQUIRED' and r.error_code in ('SUBMIT_EXHAUSTED', 'ACCOUNT_FROZEN') then
      update starknet.operations set status = 'FAILED_RETRYABLE', attempt_count = 0, error_code = 'RETURN_RETRY',
        next_retry_at = now() + interval '1 minute', claimed_by = null, claimed_at = null, updated_at = now()
       where operations.id = r.operation_id and operations.status = 'RECOVERY_REQUIRED' and operations.tx_hash is null;
    end if;
  end loop;
  for r in
    select s.id, s.owner_uid, s.account_id, s.units, s.wallet_address from starknet.savings_returns s
     where s.state = 'AUTHORIZED' and exists (
     select 1 from starknet.strk20_operations o where o.account_id = s.account_id and o.direction = 'SHIELD'
       and o.amount_units = s.units and o.created_at >= s.created_at and o.l2_confirmed_at is not null
       and o.state in ('SUBMITTED', 'RECONCILED'))
     and (select p.waiting_units from starknet.public_position(s.account_id) p) = 0
     order by s.created_at limit 50 for update of s skip locked
  loop
    update starknet.savings_returns s set state = 'UNUSED', call_payload = null, settled_at = now() where s.id = r.id;
    select d.* into v_deposit from starknet.deposit_tracking d
     where d.account_id = r.account_id and d.destination = 'SAVINGS' and d.status = 'COMPLETED'
       and d.sender = r.wallet_address and d.amount_units = r.units
       and not exists (select 1 from starknet.savings_returns q where q.deposit_id = d.id and q.state in ('QUEUED', 'RETURNED'))
     order by d.completed_at desc limit 1;
    if v_deposit.id is not null then
      return query select r.owner_uid, r.account_id, v_deposit.id, r.units::text, v_deposit.tx_hash, 'ADDED'::text;
    end if;
  end loop;
end $$;
revoke all on function starknet.settle_savings_returns() from public;
grant execute on function starknet.settle_savings_returns() to obiba_worker;
