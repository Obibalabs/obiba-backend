alter table starknet.deposit_tracking
  add column destination text check (destination in ('PUBLIC', 'SAVINGS')),
  add constraint deposit_tracking_savings_personal check (destination is distinct from 'SAVINGS' or business_id is null);

alter table starknet.strk20_operations
  add column l2_confirmed_block bigint check (l2_confirmed_block >= 0);

create function starknet.guard_deposit_destination()
returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if old.destination is not null and new.destination is distinct from old.destination then
    raise exception 'deposit_destination_immutable' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger starknet_deposit_destination_guard before update of destination on starknet.deposit_tracking
  for each row execute function starknet.guard_deposit_destination();

create function ledger.move_starknet_funds(
  p_account uuid, p_op_ref text, p_kind text, p_from text[], p_to text, p_units numeric, p_source jsonb)
returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_ref text;
  v_id bigint;
  v_free numeric;
  v_take numeric;
  v_left numeric := p_units;
  v_entries jsonb := '[]'::jsonb;
begin
  if p_units is null or p_units <= 0 then raise exception 'starknet movement needs a positive amount'; end if;
  perform pg_advisory_xact_lock(hashtextextended('starknet_ledger:' || p_account::text, 0));
  select j.id into v_id from ledger.journals j where j.op_ref = p_op_ref;
  if v_id is not null then return v_id; end if;
  foreach v_ref in array p_from loop
    exit when v_left = 0;
    if left(v_ref, 9) = 'external:' then
      v_id := ledger.ensure_account('REAL', 'EXTERNAL', v_ref, 'USDC');
      v_take := v_left;
    else
      v_id := ledger.ensure_account('REAL', 'WALLET', v_ref, 'USDC');
      select b.posted - b.held into v_free from ledger.balances b where b.account_id = v_id for update;
      v_take := least(v_left, greatest(v_free, 0));
    end if;
    if v_take > 0 then
      v_entries := v_entries || jsonb_build_object('account_id', v_id, 'amount', (-v_take)::text, 'currency', 'USDC');
      v_left := v_left - v_take;
    end if;
  end loop;
  if v_left = p_units then return null; end if;
  v_id := ledger.ensure_account('REAL', case when left(p_to, 9) = 'external:' then 'EXTERNAL' else 'WALLET' end, p_to, 'USDC');
  v_entries := v_entries || jsonb_build_object('account_id', v_id, 'amount', (p_units - v_left)::text, 'currency', 'USDC');
  return ledger.post_journal_internal('REAL', p_op_ref, p_kind, v_entries,
    p_source || case when v_left > 0 then jsonb_build_object('untracked_units', v_left::text) else '{}'::jsonb end);
end $$;
revoke all on function ledger.move_starknet_funds(uuid, text, text, text[], text, numeric, jsonb) from public;

create function starknet.post_deposit_journal()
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
  if new.mode <> 'PUBLIC_ONLY' then return null; end if;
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
  end if;
  return null;
end $$;

create function starknet.post_savings_journal()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_public text := 'starknet:' || new.account_id::text;
  v_waiting text := 'starknet-savings:' || new.account_id::text;
  v_source jsonb := jsonb_build_object('operation_id', new.id::text, 'network', 'starknet-sepolia');
  v_moved numeric;
begin
  if new.direction = 'TRANSFER' then return null; end if;
  if new.state in ('REVERTED', 'SUPERSEDED') then
    select sum(e.amount) into v_moved from ledger.journals j join ledger.entries e on e.journal_id = j.id
     where j.op_ref = 'starknet_savings:' || new.id::text and e.amount > 0;
    if v_moved > 0 then
      perform ledger.move_starknet_funds(new.account_id, 'starknet_savings_reversal:' || new.id::text, 'STARKNET_SAVINGS_REVERSAL',
        case when new.direction = 'SHIELD' then array['external:starknet-savings'] else array[v_public] end,
        case when new.direction = 'SHIELD' then v_waiting else 'external:starknet-savings' end, v_moved, v_source);
    end if;
  elsif new.l2_confirmed_at is not null or new.state = 'RECONCILED' then
    perform ledger.move_starknet_funds(new.account_id, 'starknet_savings:' || new.id::text,
      case when new.direction = 'SHIELD' then 'STARKNET_SAVINGS_ADD' else 'STARKNET_SAVINGS_WITHDRAW' end,
      case when new.direction = 'SHIELD' then array[v_waiting, v_public] else array['external:starknet-savings'] end,
      case when new.direction = 'SHIELD' then 'external:starknet-savings' else v_public end, new.amount_units, v_source);
  end if;
  return null;
end $$;

create function ops.post_network_draw_journal()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform ledger.move_starknet_funds(new.starknet_account_id, 'starknet_draw:' || new.draw_id::text, 'STARKNET_DRAW',
    array['starknet:' || new.starknet_account_id::text], 'external:starknet', new.units,
    jsonb_build_object('draw_id', new.draw_id::text, 'tx_hash', new.tx_hash, 'network', new.network));
  return null;
end $$;

update starknet.deposit_tracking d set destination = 'SAVINGS'
  from (
    select distinct on (o.id) o.id as operation_id, t.id as deposit_id
      from starknet.strk20_operations o
      join starknet.deposit_tracking t on t.account_id = o.account_id and t.mode = 'PUBLIC_ONLY'
        and t.business_id is null and t.amount_units = o.amount_units and t.detected_at <= o.created_at
     where o.direction = 'SHIELD'
     order by o.id, t.detected_at desc, t.id
  ) matched
 where d.id = matched.deposit_id;

create trigger starknet_deposit_journal after insert or update of status, block_hash, destination on starknet.deposit_tracking
  for each row execute function starknet.post_deposit_journal();
create trigger starknet_savings_journal after update of state, l2_confirmed_at on starknet.strk20_operations
  for each row execute function starknet.post_savings_journal();
create trigger network_draw_journal after update of state on ops.network_draws
  for each row when (new.state = 'CONFIRMED' and old.state <> 'CONFIRMED') execute function ops.post_network_draw_journal();

do $$
declare
  r record;
begin
  for r in
    select d.account_id, d.completed_at as at, 'starknet_deposit:' || d.id::text || ':' || coalesce(d.block_hash, '0x0') as op_ref,
           'STARKNET_DEPOSIT' as kind, array['external:starknet'] as source_refs,
           case when d.destination = 'SAVINGS' then 'starknet-savings:' else 'starknet:' end || d.account_id::text as target_ref,
           d.amount_units as units, jsonb_build_object('deposit_id', d.id::text, 'tx_hash', d.tx_hash, 'network', 'starknet-sepolia') as detail
      from starknet.deposit_tracking d where d.mode = 'PUBLIC_ONLY' and d.status = 'COMPLETED'
    union all
    select o.account_id, coalesce(o.l2_confirmed_at, o.updated_at), 'starknet_savings:' || o.id::text,
           case when o.direction = 'SHIELD' then 'STARKNET_SAVINGS_ADD' else 'STARKNET_SAVINGS_WITHDRAW' end,
           case when o.direction = 'SHIELD' then array['starknet-savings:' || o.account_id::text, 'starknet:' || o.account_id::text]
                else array['external:starknet-savings'] end,
           case when o.direction = 'SHIELD' then 'external:starknet-savings' else 'starknet:' || o.account_id::text end,
           o.amount_units, jsonb_build_object('operation_id', o.id::text, 'network', 'starknet-sepolia')
      from starknet.strk20_operations o
     where o.direction <> 'TRANSFER' and o.state not in ('REVERTED', 'SUPERSEDED')
       and (o.l2_confirmed_at is not null or o.state = 'RECONCILED')
    union all
    select n.starknet_account_id, n.settled_at, 'starknet_draw:' || n.draw_id::text, 'STARKNET_DRAW',
           array['starknet:' || n.starknet_account_id::text], 'external:starknet', n.units,
           jsonb_build_object('draw_id', n.draw_id::text, 'tx_hash', n.tx_hash, 'network', n.network)
      from ops.network_draws n where n.state = 'CONFIRMED'
     order by 2, 3
  loop
    perform ledger.move_starknet_funds(r.account_id, r.op_ref, r.kind, r.source_refs, r.target_ref, r.units, r.detail);
  end loop;
end $$;

create function starknet.public_position(p_account uuid)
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
  )
  select h.chain, least(h.chain, w.units), h.chain - least(h.chain, w.units) from held h cross join waiting w
$$;
revoke all on function starknet.public_position(uuid) from public;
grant execute on function starknet.public_position(uuid) to obiba_worker, obiba_savings_indexer;

create or replace function ops.drawable_starknet_accounts(p_uid text)
returns table(account_id uuid, balance_units numeric, open_units numeric, free_units numeric)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.id,
         p.public_units,
         coalesce(o.open_units, 0),
         greatest(p.public_units - coalesce(o.open_units, 0), 0)
    from starknet.accounts a
    cross join lateral starknet.public_position(a.id) p
    left join lateral (
      select sum(d.units) as open_units from ops.network_draws d
       where d.starknet_account_id = a.id and d.state in ('AUTHORIZED', 'SUBMITTED', 'REVIEW')
    ) o on true
   where a.owner_uid = p_uid
     and a.account_class = 'PERSONAL'
     and a.business_id is null
     and a.status = 'ACTIVE'
     and a.gateway_admitted
     and not a.frozen
     and a.passkey_enabled
     and a.passkey_x is not null
     and a.passkey_y is not null;
$$;

create or replace function starknet.strk20_savings_balance_split(p_account uuid)
returns table (available_units text, pending_units text, confirmed_units text,
               unshielded_units text, verified_at timestamptz)
language sql stable security definer set search_path = pg_catalog as $$
  with acct as (
    select a.id, a.updated_at
    from starknet.accounts a
    where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
      and a.status = 'ACTIVE' and not a.frozen
  ),
  inflight as (
    select coalesce(sum(o.amount_units), 0) as units
    from starknet.strk20_operations o join acct on acct.id = o.account_id
    where o.direction = 'SHIELD' and o.state in ('SUBMITTED', 'SUBMISSION_UNKNOWN')
      and o.l2_confirmed_at is not null
      and not exists (
        select 1 from starknet.strk20_notes n
        where n.account_id = o.account_id and n.created_tx_hash = o.transaction_hash)
  ),
  snap as (
    select s.account_id, s.block_number, s.block_hash, s.checked_at
    from starknet.strk20_note_snapshots s join acct on acct.id = s.account_id
  ),
  scanned as (
    select coalesce(sum(n.amount_units) filter (where n.created_block <= s.block_number - 10
             and r.note_id is null and o.id is null), 0) as available,
           coalesce(sum(n.amount_units) filter (where n.created_block > s.block_number - 10
             or r.note_id is not null or o.id is not null), 0) as pending,
           coalesce(sum(n.amount_units) filter (where n.created_block <= s.block_number - 10), 0) as confirmed,
           s.checked_at
    from snap s
    left join starknet.strk20_notes n on n.account_id = s.account_id and n.spent_block is null
        and n.verified_block = s.block_number and n.verified_block_hash = s.block_hash
    left join starknet.strk20_note_reservations r on r.note_id = n.note_id
    left join starknet.strk20_operations o on o.transaction_hash = n.created_tx_hash
        and o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED') and o.l2_confirmed_at is null
    group by s.account_id, s.checked_at, s.block_number
  ),
  observed as (
    select exists (select 1 from snap) as has_snapshot,
           exists (select 1 from starknet.strk20_notes n join acct on acct.id = n.account_id) as has_notes
  )
  select case when o.has_snapshot then coalesce(s.available, 0)::text else '0' end,
         (coalesce(case when o.has_snapshot then s.pending end, 0) + f.units)::text,
         case when o.has_snapshot then coalesce(s.confirmed, 0)::text else '0' end,
         p.waiting_units::text,
         case when o.has_snapshot then s.checked_at else a.updated_at end
  from acct a cross join observed o cross join inflight f cross join lateral starknet.public_position(a.id) p left join scanned s on true
$$;
create or replace function starknet.strk20_savings_history(p_account uuid)
returns table(id uuid, direction text, amount_units text, state text, tx_hash text, updated_at timestamptz)
language sql stable security definer set search_path = pg_catalog as $$
  select o.id, case when o.recipient_id = a.id then 'RECEIVED' else o.direction end,
    o.amount_units::text,
    case when o.state = 'SUBMITTED' and o.l2_confirmed_at is not null then 'L2_CONFIRMED'
         when o.state = 'PREPARED' and o.reservation_expires_at <= now() then 'EXPIRED' else o.state end,
    o.transaction_hash, o.created_at
  from starknet.accounts a join starknet.strk20_operations o on o.account_id = a.id
      or (o.recipient_id = a.id and o.state = 'RECONCILED')
  where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
    and a.status = 'ACTIVE' and not a.frozen
  order by o.created_at desc, o.id desc limit 50
$$;
