alter table ops.personal_account_transfers
  add column if not exists relay_operation_id text check (relay_operation_id is null or relay_operation_id ~ '^[A-Za-z0-9_-]{8,128}$'),
  add column if not exists withdraw_destination text check (withdraw_destination is null or withdraw_destination ~ '^G[A-Z2-7]{55}$');

create unique index if not exists personal_account_transfers_relay_op_uniq
  on ops.personal_account_transfers(relay_operation_id)
  where relay_operation_id is not null;

create unique index if not exists personal_account_transfers_withdraw_tx_uniq
  on ops.personal_account_transfers(source_tx_hash)
  where execution_method = 'CONFIDENTIAL_WITHDRAWAL' and source_tx_hash is not null;

create index if not exists personal_confidential_withdrawals_open
  on ops.personal_account_transfers(updated_at)
  where execution_method = 'CONFIDENTIAL_WITHDRAWAL' and status in ('PENDING', 'PROCESSING');

create function bridge.open_confidential_withdrawals(p_limit integer)
returns table(transfer_id uuid, uid text, relay_operation_id text, status text, updated_at bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select t.id, t.uid, t.relay_operation_id, t.status, extract(epoch from t.updated_at)::bigint
    from ops.personal_account_transfers t
   where t.execution_method = 'CONFIDENTIAL_WITHDRAWAL'
     and t.direction = 'CONFIDENTIAL_TO_PUBLIC'
     and t.status in ('PENDING', 'PROCESSING')
     and t.relay_operation_id is not null
   order by t.updated_at asc, t.created_at asc
   limit greatest(least(coalesce(p_limit, 20), 100), 1);
$$;

create function bridge.complete_confidential_withdrawal(p_transfer_id uuid, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_t ops.personal_account_transfers;
  v_src identity.personal_accounts;
  v_dst identity.personal_accounts;
  v_op_ref text := 'pat_withdraw:' || p_transfer_id::text;
  v_scale numeric;
  v_dest_units numeric;
  v_journal bigint;
begin
  if p_tx_hash is null or p_tx_hash !~ '^[0-9a-f]{64}$' then
    return 'INVALID';
  end if;
  select * into v_t from ops.personal_account_transfers where id = p_transfer_id for update;
  if v_t.id is null or v_t.execution_method <> 'CONFIDENTIAL_WITHDRAWAL' or v_t.direction <> 'CONFIDENTIAL_TO_PUBLIC' then
    return 'NOT_FOUND';
  end if;
  if v_t.status = 'COMPLETED' then
    return case when v_t.source_tx_hash = p_tx_hash and v_t.journal_id is not null then 'OK' else 'CONFLICT' end;
  end if;
  if v_t.status not in ('PENDING', 'PROCESSING', 'RECOVERY_REQUIRED') then
    return v_t.status;
  end if;
  if exists (
    select 1 from ops.personal_account_transfers
     where execution_method = 'CONFIDENTIAL_WITHDRAWAL'
       and source_tx_hash = p_tx_hash
       and id <> p_transfer_id
  ) then
    return 'CONFLICT';
  end if;
  if v_t.source_decimals < v_t.destination_decimals then
    return 'INVALID';
  end if;
  v_scale := power(10::numeric, v_t.source_decimals - v_t.destination_decimals);
  if v_t.amount is null or v_t.amount < v_scale or mod(v_t.amount, v_scale) <> 0 then
    return 'INVALID';
  end if;
  v_dest_units := trunc(v_t.amount / v_scale);
  if v_dest_units <= 0 then
    return 'INVALID';
  end if;

  select * into v_src
    from identity.personal_accounts
   where id = v_t.source_account_id
     and uid = v_t.uid
     and account_type = 'CONFIDENTIAL';
  select * into v_dst
    from identity.personal_accounts
   where id = v_t.destination_account_id
     and uid = v_t.uid
     and account_type = 'PUBLIC'
     and ledger_ref is not null
     and lower(status) <> 'archived';

  if v_src.id is null or v_dst.id is null then
    update ops.personal_account_transfers
       set status = 'RECOVERY_REQUIRED',
           source_tx_hash = p_tx_hash,
           error_code = 'destination_invalid',
           error_message = 'Your withdrawal confirmed on-chain, but the public account could not be credited automatically.',
           updated_at = now()
     where id = p_transfer_id;
    return 'RECOVERY_REQUIRED';
  end if;

  select id into v_journal from ledger.journals where op_ref = v_op_ref;
  if v_journal is null then
    v_journal := ledger.post_journal_internal(
      'REAL',
      v_op_ref,
      'PERSONAL_MOVE_FROM_PRIVATE',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', v_t.asset), 'amount', (-v_dest_units)::text, 'currency', v_t.asset),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_dst.ledger_ref, v_t.asset), 'amount', v_dest_units::text, 'currency', v_t.asset)
      ),
      jsonb_build_object(
        'transfer_id', p_transfer_id::text,
        'source_account_id', v_t.source_account_id::text,
        'destination_account_id', v_t.destination_account_id::text,
        'from_account', v_src.label,
        'to_account', v_dst.label,
        'tx_hash', p_tx_hash,
        'withdraw_destination', v_t.withdraw_destination,
        'source_units', v_t.amount::text
      )
    );
  end if;

  update ops.personal_account_transfers
     set status = 'COMPLETED',
         destination_amount = v_dest_units,
         fee_amount = 0,
         source_tx_hash = p_tx_hash,
         destination_tx_hash = p_tx_hash,
         provider_ref = 'journal:' || v_journal::text,
         journal_id = v_journal,
         error_code = null,
         error_message = null,
         completed_at = now(),
         updated_at = now()
   where id = p_transfer_id;

  return 'OK';
end $$;

create function bridge.fail_confidential_withdrawal(p_transfer_id uuid, p_reason text, p_message text default null)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_t ops.personal_account_transfers;
  v_msg text;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then
    return 'INVALID';
  end if;
  select * into v_t from ops.personal_account_transfers where id = p_transfer_id for update;
  if v_t.id is null or v_t.execution_method <> 'CONFIDENTIAL_WITHDRAWAL' or v_t.direction <> 'CONFIDENTIAL_TO_PUBLIC' then
    return 'NOT_FOUND';
  end if;
  if v_t.status in ('COMPLETED', 'FAILED') then
    return v_t.status;
  end if;
  if v_t.status not in ('PENDING', 'PROCESSING') then
    return v_t.status;
  end if;
  v_msg := left(coalesce(nullif(trim(p_message), ''), 'The transfer did not go through. Your confidential balance was not changed.'), 240);
  update ops.personal_account_transfers
     set status = 'FAILED',
         error_code = p_reason,
         error_message = v_msg,
         updated_at = now()
   where id = p_transfer_id;
  return 'OK';
end $$;

revoke all on function
  bridge.open_confidential_withdrawals(integer),
  bridge.complete_confidential_withdrawal(uuid, text),
  bridge.fail_confidential_withdrawal(uuid, text, text)
  from public;

grant execute on function
  bridge.open_confidential_withdrawals(integer),
  bridge.complete_confidential_withdrawal(uuid, text),
  bridge.fail_confidential_withdrawal(uuid, text, text)
  to obiba_confidential_bridge;
