alter table ops.personal_account_transfers drop constraint if exists personal_account_transfers_execution_method_check;
alter table ops.personal_account_transfers add constraint personal_account_transfers_execution_method_check
  check (execution_method in ('INTERNAL_LEDGER', 'ON_CHAIN_BRIDGE_SHIELD', 'CONFIDENTIAL_WITHDRAWAL', 'CUSTODY_SHIELD_BATCH'));

alter table ops.personal_account_transfers
  add column shield_next_at timestamptz,
  add column shield_claimed_at timestamptz,
  add column shield_batch text check (shield_batch is null or shield_batch ~ '^[0-9a-f]{24}$');

create index personal_private_moves_due on ops.personal_account_transfers(shield_next_at)
  where execution_method = 'CUSTODY_SHIELD_BATCH' and status = 'PENDING' and shield_claimed_at is null;

create function ledger.hold_personal_private_move(p_transfer_id uuid, p_source_account_id uuid, p_amount numeric)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
  v_src identity.personal_accounts;
begin
  if p_amount is null or p_amount <= 0 or p_amount <> trunc(p_amount) then
    raise exception 'invalid_amount' using errcode = 'check_violation';
  end if;
  select * into v_src from identity.personal_accounts where id = p_source_account_id and uid = v_uid;
  if not found then
    raise exception 'source_not_found' using errcode = 'no_data_found';
  end if;
  if v_src.account_type <> 'PUBLIC' or v_src.ledger_ref is null or lower(v_src.status) <> 'active' then
    raise exception 'not_public_account' using errcode = 'check_violation';
  end if;
  perform ledger.place_hold('pat_shield:' || p_transfer_id::text, ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, v_src.asset), p_amount, 'infinity'::timestamptz);
exception when check_violation then
  if sqlerrm = 'insufficient available balance' then
    raise exception 'insufficient_funds' using errcode = 'check_violation';
  end if;
  raise;
end $$;

create function bridge.due_private_moves(p_limit integer)
returns table(transfer_id uuid, uid text, units text, created bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select t.id, t.uid, (t.amount * power(10::numeric, t.destination_decimals - t.source_decimals))::numeric(39, 0)::text, extract(epoch from t.created_at)::bigint
    from ops.personal_account_transfers t
   where t.execution_method = 'CUSTODY_SHIELD_BATCH' and t.status = 'PENDING' and t.shield_claimed_at is null
     and t.destination_decimals >= t.source_decimals
     and coalesce(t.shield_next_at, '-infinity'::timestamptz) <= now()
   order by t.shield_next_at nulls first, t.created_at
   limit greatest(least(coalesce(p_limit, 20), 100), 1);
$$;

create function bridge.custody_backing(p_asset text, p_decimals integer)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select (
    coalesce((select -b.posted from ledger.accounts a join ledger.balances b on b.account_id = a.id
               where a.domain = 'REAL' and a.kind = 'CLEARING' and a.ref = 'stellar_settlement' and a.currency = p_asset), 0)
      * power(10::numeric, p_decimals - 6)
    + coalesce((select sum(d.actual_settled_amount) from ops.deposits d
                 where d.status = 'SHIELDING_PENDING' and d.shielding_claimed_at is null and ops.shieldable_deposit(d)), 0)
  )::numeric(39, 0)::text;
$$;

create function bridge.claim_private_move(p_transfer_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_t ops.personal_account_transfers;
  v_src identity.personal_accounts;
  v_op_ref text := 'pat_shield:' || p_transfer_id::text;
  v_hold ledger.holds;
  v_journal bigint;
begin
  select * into v_t from ops.personal_account_transfers where id = p_transfer_id for update;
  if v_t.id is null or v_t.execution_method <> 'CUSTODY_SHIELD_BATCH' then return 'NOT_FOUND'; end if;
  if v_t.status = 'PROCESSING' and v_t.shield_claimed_at is not null then return 'OK'; end if;
  if v_t.status <> 'PENDING' then return v_t.status; end if;
  select * into v_src from identity.personal_accounts where id = v_t.source_account_id and uid = v_t.uid;
  if v_src.id is null or v_src.account_type <> 'PUBLIC' or v_src.ledger_ref is null then return 'SOURCE_INVALID'; end if;
  select * into v_hold from ledger.holds where op_ref = v_op_ref for update;
  if v_hold.op_ref is null or v_hold.status <> 'ACTIVE' or v_hold.amount <> v_t.amount then return 'HOLD_MISSING'; end if;
  perform ledger.close_hold(v_op_ref, 'CAPTURED');
  v_journal := ledger.post_journal_internal(
    'REAL',
    v_op_ref,
    'PERSONAL_MOVE_TO_PRIVATE',
    jsonb_build_array(
      jsonb_build_object('account_id', v_hold.account_id, 'amount', (-v_t.amount)::text, 'currency', v_t.asset),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', v_t.asset), 'amount', v_t.amount::text, 'currency', v_t.asset)
    ),
    jsonb_build_object('transfer_id', p_transfer_id::text, 'source_account_id', v_t.source_account_id::text, 'from_account', v_src.label)
  );
  update ops.personal_account_transfers
     set status = 'PROCESSING', shield_claimed_at = now(), shield_next_at = null, journal_id = v_journal, error_code = null, error_message = null, updated_at = now()
   where id = p_transfer_id;
  return 'OK';
end $$;

create function bridge.defer_private_move(p_transfer_id uuid, p_reason text, p_seconds integer)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_t ops.personal_account_transfers;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then return 'INVALID'; end if;
  select * into v_t from ops.personal_account_transfers where id = p_transfer_id for update;
  if v_t.id is null or v_t.execution_method <> 'CUSTODY_SHIELD_BATCH' then return 'NOT_FOUND'; end if;
  if v_t.status <> 'PENDING' or v_t.shield_claimed_at is not null then return 'BUSY'; end if;
  update ops.personal_account_transfers
     set error_code = p_reason,
         shield_next_at = now() + make_interval(secs => greatest(least(coalesce(p_seconds, 60), 86400), 1)),
         updated_at = now()
   where id = p_transfer_id;
  return 'OK';
end $$;

create function bridge.fail_private_move(p_transfer_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_t ops.personal_account_transfers;
  v_op_ref text := 'pat_shield:' || p_transfer_id::text;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then return 'INVALID'; end if;
  select * into v_t from ops.personal_account_transfers where id = p_transfer_id for update;
  if v_t.id is null or v_t.execution_method <> 'CUSTODY_SHIELD_BATCH' then return 'NOT_FOUND'; end if;
  if v_t.status <> 'PENDING' then return v_t.status; end if;
  if v_t.shield_claimed_at is not null then return 'BUSY'; end if;
  if exists (select 1 from ledger.holds where op_ref = v_op_ref and status = 'ACTIVE') then
    perform ledger.close_hold(v_op_ref, 'RELEASED');
  end if;
  update ops.personal_account_transfers
     set status = 'FAILED', error_code = p_reason, error_message = 'The move did not go through. Your money is back.',
         shield_next_at = null, updated_at = now()
   where id = p_transfer_id;
  return 'OK';
end $$;

create function bridge.complete_private_move(p_transfer_id uuid, p_batch text, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_t ops.personal_account_transfers;
begin
  if p_batch is null or p_batch !~ '^[0-9a-f]{24}$' or p_tx_hash is null or p_tx_hash !~ '^[0-9a-f]{64}$' then return 'INVALID'; end if;
  select * into v_t from ops.personal_account_transfers where id = p_transfer_id for update;
  if v_t.id is null or v_t.execution_method <> 'CUSTODY_SHIELD_BATCH' then return 'NOT_FOUND'; end if;
  if v_t.status = 'COMPLETED' then
    return case when v_t.shield_batch = p_batch and v_t.shielding_tx_hash = p_tx_hash then 'OK' else 'CONFLICT' end;
  end if;
  if v_t.status <> 'PROCESSING' or v_t.shield_claimed_at is null then return 'CONFLICT'; end if;
  update ops.personal_account_transfers
     set status = 'COMPLETED', shield_batch = p_batch, shielding_tx_hash = p_tx_hash,
         destination_amount = (v_t.amount * power(10::numeric, v_t.destination_decimals - v_t.source_decimals))::numeric(39, 0),
         completed_at = now(), updated_at = now()
   where id = p_transfer_id;
  return 'OK';
end $$;

revoke all on function ledger.hold_personal_private_move(uuid, uuid, numeric), bridge.due_private_moves(integer), bridge.custody_backing(text, integer),
  bridge.claim_private_move(uuid), bridge.defer_private_move(uuid, text, integer), bridge.fail_private_move(uuid, text),
  bridge.complete_private_move(uuid, text, text) from public;
grant execute on function ledger.hold_personal_private_move(uuid, uuid, numeric) to obiba_app;
grant execute on function bridge.due_private_moves(integer), bridge.custody_backing(text, integer), bridge.claim_private_move(uuid),
  bridge.defer_private_move(uuid, text, integer), bridge.fail_private_move(uuid, text), bridge.complete_private_move(uuid, text, text)
  to obiba_confidential_bridge;
