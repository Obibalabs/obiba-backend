alter table ops.personal_account_transfers
  add column if not exists shielding_envelope text;

create or replace function ledger.hold_personal_public_for_bridge(
  p_transfer_id uuid,
  p_source_account_id uuid,
  p_amount numeric,
  p_ttl interval default '30 minutes'::interval
)
returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
  v_src record;
  v_src_ledger bigint;
begin
  if p_amount is null or p_amount <= 0 or p_amount <> trunc(p_amount) then
    raise exception 'invalid_amount' using errcode = 'check_violation';
  end if;
  select * into v_src from identity.personal_accounts where id = p_source_account_id and uid = v_uid;
  if not found then
    raise exception 'source_not_found' using errcode = 'no_data_found';
  end if;
  if v_src.account_type <> 'PUBLIC' or v_src.ledger_ref is null then
    raise exception 'not_public_account' using errcode = 'check_violation';
  end if;
  if v_src.status <> 'ACTIVE' then
    raise exception 'account_not_active' using errcode = 'check_violation';
  end if;
  v_src_ledger := ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, v_src.asset);
  perform ledger.place_hold('pat_bridge:' || p_transfer_id::text, v_src_ledger, p_amount, now() + p_ttl);
  return v_src_ledger;
end $$;

create or replace function ledger.settle_personal_public_to_bridge(
  p_transfer_id uuid,
  p_source_account_id uuid,
  p_amount numeric,
  p_source jsonb default '{}'::jsonb
)
returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
  v_src record;
  v_src_ledger bigint;
  v_clearing bigint;
  v_op_ref text := 'pat_bridge:' || p_transfer_id::text;
  v_hold_status text;
  v_journal bigint;
begin
  if p_amount is null or p_amount <= 0 or p_amount <> trunc(p_amount) then
    raise exception 'invalid_amount' using errcode = 'check_violation';
  end if;
  select * into v_src from identity.personal_accounts where id = p_source_account_id and uid = v_uid;
  if not found then
    raise exception 'source_not_found' using errcode = 'no_data_found';
  end if;
  if v_src.account_type <> 'PUBLIC' or v_src.ledger_ref is null then
    raise exception 'not_public_account' using errcode = 'check_violation';
  end if;

  select id into v_journal from ledger.journals where op_ref = v_op_ref;
  if found then
    return v_journal;
  end if;

  v_src_ledger := ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, v_src.asset);
  v_clearing := ledger.ensure_account('REAL', 'CLEARING', 'bridge:near_to_stellar_confidential', v_src.asset);

  select status into v_hold_status from ledger.holds where op_ref = v_op_ref for update;
  if found and v_hold_status = 'ACTIVE' then
    perform ledger.close_hold(v_op_ref, 'CAPTURED');
  end if;

  v_journal := ledger.post_journal_internal(
    'REAL',
    v_op_ref,
    'PERSONAL_BRIDGE_TO_CONFIDENTIAL',
    jsonb_build_array(
      jsonb_build_object('account_id', v_src_ledger, 'amount', (-p_amount)::text, 'currency', v_src.asset),
      jsonb_build_object('account_id', v_clearing, 'amount', p_amount::text, 'currency', v_src.asset)
    ),
    coalesce(p_source, '{}'::jsonb) || jsonb_build_object(
      'transfer_id', p_transfer_id::text,
      'source_account_id', p_source_account_id::text,
      'from_account', v_src.label
    )
  );
  return v_journal;
end $$;

create or replace function ledger.release_personal_public_bridge_hold(
  p_transfer_id uuid
)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_op_ref text := 'pat_bridge:' || p_transfer_id::text;
  v_status text;
begin
  select status into v_status from ledger.holds where op_ref = v_op_ref for update;
  if found and v_status = 'ACTIVE' then
    perform ledger.close_hold(v_op_ref, 'RELEASED');
  end if;
end $$;

grant execute on function
  ledger.hold_personal_public_for_bridge(uuid, uuid, numeric, interval),
  ledger.settle_personal_public_to_bridge(uuid, uuid, numeric, jsonb),
  ledger.release_personal_public_bridge_hold(uuid)
  to obiba_app, obiba_worker;
