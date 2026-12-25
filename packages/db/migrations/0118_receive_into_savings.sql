create table starknet.receive_choices (
  account_id uuid primary key references starknet.accounts(id),
  owner_uid text not null,
  destination text not null check (destination in ('PUBLIC', 'SAVINGS')),
  chosen_at timestamptz not null default now()
);
alter table starknet.receive_choices enable row level security;
create policy app_own on starknet.receive_choices to obiba_app using (owner_uid = ops.current_uid()) with check (
  owner_uid = ops.current_uid()
  and exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()
    and a.account_class = 'PERSONAL' and a.business_id is null));
grant select, insert, update on starknet.receive_choices to obiba_app;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'obiba_migrator') then
    grant select on starknet.receive_choices to obiba_migrator;
    create policy migrator_read on starknet.receive_choices for select to obiba_migrator using (true);
  end if;
end $$;

alter table starknet.deposit_tracking add column by_address boolean not null default false;

create function starknet.receives_into_savings(p_account uuid)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from starknet.receive_choices c join starknet.accounts a on a.id = c.account_id
      join identity.personal_accounts p on p.uid = a.owner_uid and p.account_type = 'CONFIDENTIAL' and p.status = 'ACTIVE'
     where c.account_id = p_account and c.destination = 'SAVINGS' and a.account_class = 'PERSONAL' and a.business_id is null)
$$;
revoke all on function starknet.receives_into_savings(uuid) from public;
grant execute on function starknet.receives_into_savings(uuid) to obiba_app, obiba_worker;

create function starknet.apply_receive_choice()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.destination is null and new.mode = 'PUBLIC_ONLY' and new.business_id is null and new.submitted_at is null
     and not exists (select 1 from starknet.deposit_tracking d where d.account_id = new.account_id and d.tx_hash = new.tx_hash
       and d.sender = new.sender and d.mode = new.mode and d.amount_units = new.amount_units)
     and not starknet.deposit_is_own_savings(new.account_id, new.tx_hash)
     and starknet.receives_into_savings(new.account_id) then
    new.destination := 'SAVINGS';
    new.by_address := true;
  end if;
  return new;
end $$;
revoke all on function starknet.apply_receive_choice() from public;
create trigger starknet_deposit_receive_choice before insert on starknet.deposit_tracking
  for each row execute function starknet.apply_receive_choice();

create or replace function starknet.guard_deposit_destination()
returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if old.destination is not null and new.destination is distinct from old.destination
     and not (old.by_address and not new.by_address and new.destination is not null) then
    raise exception 'deposit_destination_immutable' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create or replace function starknet.post_deposit_journal()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_public text := 'starknet:' || new.account_id::text;
  v_waiting text := 'starknet-savings:' || new.account_id::text;
  v_was boolean := tg_op = 'UPDATE' and old.status = 'COMPLETED';
  v_is boolean := new.status = 'COMPLETED';
  v_ref text := 'starknet_deposit:' || new.id::text || ':' || coalesce(new.block_hash, '0x0');
  v_source jsonb := jsonb_build_object('deposit_id', new.id::text, 'tx_hash', new.tx_hash, 'network', 'starknet-sepolia');
begin
  if new.mode <> 'PUBLIC_ONLY' or starknet.deposit_is_own_savings(new.account_id, new.tx_hash) then return null; end if;
  if v_was and (not v_is or old.block_hash is distinct from new.block_hash) then
    perform ledger.move_starknet_funds(new.account_id,
      'starknet_deposit_reversal:' || new.id::text || ':' || coalesce(old.block_hash, '0x0'), 'STARKNET_DEPOSIT_REVERSAL',
      case when old.destination = 'SAVINGS' then array[v_waiting, v_public] else array[v_public, v_waiting] end,
      'external:starknet', old.amount_units, v_source);
    v_was := false;
  end if;
  if v_is and not v_was then
    perform ledger.move_starknet_funds(new.account_id, v_ref, 'STARKNET_DEPOSIT', array['external:starknet'],
      case when new.destination = 'SAVINGS' then v_waiting else v_public end, new.amount_units, v_source);
  elsif v_is and old.destination is null and new.destination = 'SAVINGS' then
    perform ledger.move_starknet_funds(new.account_id, 'starknet_deposit_destination:' || new.id::text,
      'STARKNET_DEPOSIT_DESTINATION', array[v_public], v_waiting, new.amount_units, v_source);
  elsif v_is and old.destination = 'SAVINGS' and new.destination = 'PUBLIC' then
    perform ledger.move_starknet_funds(new.account_id, 'starknet_deposit_destination:' || new.id::text,
      'STARKNET_DEPOSIT_DESTINATION', array[v_waiting], v_public, new.amount_units, v_source);
  end if;
  return null;
end $$;

create or replace function starknet.savings_return_fits(p_deposit uuid, p_account uuid, p_wallet text, p_units numeric)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from starknet.deposit_tracking d join starknet.accounts a on a.id = d.account_id
     where d.id = p_deposit and d.account_id = p_account and a.owner_uid = ops.current_uid()
       and d.destination = 'SAVINGS' and not d.by_address and d.status = 'COMPLETED' and d.mode = 'PUBLIC_ONLY'
       and d.sender = p_wallet and d.amount_units = p_units)
$$;

create or replace function starknet.unfinished_savings_adds(p_account uuid)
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
   where d.destination = 'SAVINGS' and not d.by_address and d.status = 'COMPLETED' and d.mode = 'PUBLIC_ONLY'
     and d.amount_units <= (select p.waiting_units from starknet.public_position(p_account) p)
     and not exists (select 1 from starknet.savings_returns r where r.deposit_id = d.id and r.state in ('QUEUED', 'RETURNED'))
     and not exists (
       select 1 from starknet.strk20_operations o
        where o.account_id = d.account_id and o.direction = 'SHIELD' and o.amount_units = d.amount_units
          and o.l2_confirmed_at is not null and o.state in ('SUBMITTED', 'RECONCILED') and o.created_at >= d.completed_at
          and not exists (select 1 from starknet.deposit_tracking n where n.account_id = d.account_id and n.destination = 'SAVINGS'
            and n.status = 'COMPLETED' and n.amount_units = d.amount_units and n.completed_at > d.completed_at and n.completed_at <= o.created_at))
$$;

create or replace function starknet.incoming_deposits(p_account uuid, p_limit integer)
returns table (id uuid, status text, failure_code text, amount_units text, tx_hash text, destination text,
               savings_state text, detected_at timestamptz, completed_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select d.id, d.status, d.failure_code, d.amount_units::text, d.tx_hash, coalesce(d.destination, 'PUBLIC'),
         case when d.destination = 'SAVINGS' then
           case when exists (select 1 from starknet.savings_returns r where r.deposit_id = d.id and r.state = 'RETURNED') then 'RETURNED'
                when (select p.waiting_units from starknet.public_position(d.account_id) p) = 0
                 and not exists (select 1 from starknet.savings_returns r where r.deposit_id = d.id and r.state = 'QUEUED') then 'ADDED'
                when exists (select 1 from starknet.strk20_operations o where o.account_id = d.account_id and o.direction = 'SHIELD'
                  and o.state in ('SUBMITTED', 'SUBMISSION_UNKNOWN') and o.l2_confirmed_at is null) then 'ADDING'
                else 'WAITING' end end,
         d.detected_at, d.completed_at
    from starknet.deposit_tracking d join starknet.accounts a on a.id = d.account_id
   where d.account_id = p_account and a.owner_uid = ops.current_uid() and d.mode = 'PUBLIC_ONLY'
     and (d.submitted_at is null or d.finality_status is not null)
     and not starknet.deposit_is_own_savings(d.account_id, d.tx_hash)
   order by d.detected_at desc, d.id desc
   limit least(greatest(coalesce(p_limit, 10), 1), 50);
$$;

create function bridge.release_private_move(p_transfer_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_t ops.personal_account_transfers;
  v_src identity.personal_accounts;
  v_ref text := 'pat_shield_release:' || p_transfer_id::text;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then return 'INVALID'; end if;
  select * into v_t from ops.personal_account_transfers where id = p_transfer_id for update;
  if v_t.id is null or v_t.execution_method <> 'CUSTODY_SHIELD_BATCH' then return 'NOT_FOUND'; end if;
  if v_t.status = 'FAILED' and exists (select 1 from ledger.journals j where j.op_ref = v_ref) then return 'OK'; end if;
  if v_t.status <> 'PROCESSING' or v_t.shield_claimed_at is null then return 'CONFLICT'; end if;
  select * into v_src from identity.personal_accounts where id = v_t.source_account_id and uid = v_t.uid;
  if v_src.id is null or v_src.ledger_ref is null then return 'SOURCE_INVALID'; end if;
  perform ledger.post_journal_internal('REAL', v_ref, 'PERSONAL_MOVE_TO_PRIVATE_REVERSAL',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', v_t.asset), 'amount', (-v_t.amount)::text, 'currency', v_t.asset),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, v_t.asset), 'amount', v_t.amount::text, 'currency', v_t.asset)
    ),
    jsonb_build_object('transfer_id', p_transfer_id::text, 'source_account_id', v_t.source_account_id::text));
  update ops.personal_account_transfers
     set status = 'FAILED', error_code = p_reason, error_message = 'The move did not go through. Your money is back.', updated_at = now()
   where id = p_transfer_id;
  return 'OK';
end $$;
revoke all on function bridge.release_private_move(uuid, text) from public;
grant execute on function bridge.release_private_move(uuid, text) to obiba_confidential_bridge;
