-- Support Stellar as the default USDC settlement network across Public and Confidential modes,
-- with verified, idempotent settlement crediting and destination-adapter audit events.

alter table ops.deposit_events
  drop constraint if exists deposit_events_source_check;

alter table ops.deposit_events
  add constraint deposit_events_source_check
  check (source in ('api', 'provider', 'source_chain', 'expiry', 'indexer', 'reconciler', 'destination_adapter'));

create or replace function ops.credit_verified_stellar_public_deposit(
  p_deposit_id uuid,
  p_tx_hash text,
  p_settled_amount numeric,
  p_ledger bigint,
  p_recipient text,
  p_token text
)
returns table (credited boolean, duplicate boolean, credited_amount numeric, journal_op_ref text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_dep record;
  v_dest_net text;
  v_op_ref text;
  v_credit_units numeric;
  v_wallet_ref text;
  v_wallet_acct bigint;
  v_clearing_acct bigint;
  v_existing_ref text;
begin
  if p_tx_hash is null or length(p_tx_hash) < 32 or length(p_tx_hash) > 90 then
    raise exception 'invalid_tx_hash' using errcode = 'check_violation';
  end if;
  if p_settled_amount is null or p_settled_amount <= 0 or p_settled_amount <> trunc(p_settled_amount) then
    raise exception 'invalid_settled_amount' using errcode = 'check_violation';
  end if;

  select * into v_dep from ops.deposits where id = p_deposit_id for update;
  if not found then
    raise exception 'deposit_not_found' using errcode = 'no_data_found';
  end if;

  if v_dep.destination_chain <> 'stellar' then
    raise exception 'destination_chain_mismatch' using errcode = 'check_violation';
  end if;
  if coalesce(v_dep.privacy_mode, 'public') <> 'public' or v_dep.requires_shielding then
    raise exception 'privacy_mode_mismatch' using errcode = 'check_violation';
  end if;

  if v_dep.status = 'CREDITED' then
    select s.journal_op_ref into v_existing_ref from ops.deposit_settlements s where s.deposit_id = p_deposit_id;
    return query select false, true, coalesce(v_dep.actual_credited_amount, 0::numeric), v_existing_ref;
    return;
  end if;

  if v_dep.status not in ('AWAITING_DEPOSIT', 'DETECTED', 'CONVERTING', 'VERIFYING_SETTLEMENT', 'DESTINATION_SETTLEMENT_CONFIRMED') then
    raise exception 'deposit_not_creditable' using errcode = 'check_violation';
  end if;

  if p_settled_amount < v_dep.min_amount_out then
    raise exception 'settled_below_minimum' using errcode = 'check_violation';
  end if;

  v_dest_net := coalesce(v_dep.destination_network, 'stellar-testnet');
  v_op_ref := 'stellar_dep:' || p_tx_hash || ':0';

  if exists (
    select 1 from ops.deposit_settlements
     where destination_network = v_dest_net and receipt_id = p_tx_hash and log_index = 0
  ) then
    raise exception 'settlement_evidence_already_used' using errcode = 'unique_violation';
  end if;

  -- Stellar USDC uses 7 decimal places (stroops); ledger REAL USDC balances use 6 decimal places.
  v_credit_units := trunc(p_settled_amount / 10);
  if v_credit_units <= 0 then
    raise exception 'credited_amount_zero' using errcode = 'check_violation';
  end if;

  select pa.ledger_ref into v_wallet_ref
    from identity.personal_accounts pa
   where pa.uid = v_dep.uid
     and pa.account_type = 'PUBLIC'
     and pa.status = 'ACTIVE'
     and pa.ledger_ref is not null
   order by pa.slot asc
   limit 1;

  if v_wallet_ref is null and v_dep.account_id is not null then
    v_wallet_ref := case when left(v_dep.account_id, 7) = 'wallet:' then v_dep.account_id else 'wallet:' || v_dep.account_id end;
  end if;
  if v_wallet_ref is null then
    select 'wallet:' || ca.account_id into v_wallet_ref from chain.accounts ca where ca.uid = v_dep.uid limit 1;
  end if;
  if v_wallet_ref is null then
    v_wallet_ref := 'wallet:stellar_pub:' || v_dep.uid;
  end if;

  v_wallet_acct := ledger.ensure_account('REAL', 'WALLET', v_wallet_ref, 'USDC');
  v_clearing_acct := ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC');

  if not exists (select 1 from ledger.journals where op_ref = v_op_ref) then
    perform ledger.post_journal_internal(
      'REAL',
      v_op_ref,
      'DEPOSIT',
      jsonb_build_array(
        jsonb_build_object('account_id', v_clearing_acct, 'amount', (-v_credit_units)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', v_wallet_acct, 'amount', v_credit_units::text, 'currency', 'USDC')
      ),
      jsonb_build_object(
        'deposit_id', p_deposit_id::text,
        'tx_hash', p_tx_hash,
        'destination_chain', 'stellar',
        'destination_network', v_dest_net,
        'recipient', p_recipient,
        'settled_stroops', p_settled_amount::text
      )
    );
  end if;

  insert into ops.deposit_settlements(
    deposit_id, uid, provider_ref, destination_network, destination_asset, destination_token,
    recipient, amount, tx_hash, receipt_id, log_index, block_height, journal_op_ref
  ) values (
    p_deposit_id,
    v_dep.uid,
    v_dep.correlation_id,
    v_dest_net,
    coalesce(v_dep.destination_asset, 'USDC:' || p_token),
    p_token,
    p_recipient,
    p_settled_amount,
    p_tx_hash,
    p_tx_hash,
    0,
    coalesce(p_ledger, 0),
    v_op_ref
  );

  update ops.deposits
     set status = 'CREDITED',
         orchestration_state = 'LEDGER_CREDITED',
         destination_tx_hash = p_tx_hash,
         actual_settled_amount = p_settled_amount,
         actual_credited_amount = v_credit_units,
         credited_event = jsonb_build_object(
           'receipt_id', p_tx_hash,
           'log_index', 0,
           'token', p_token,
           'amount', p_settled_amount::text,
           'ledger_amount', v_credit_units::text,
           'network', v_dest_net
         ),
         updated_at = now()
   where id = p_deposit_id;

  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
  values (
    p_deposit_id,
    v_dep.uid,
    v_dep.status,
    'CREDITED',
    'destination_adapter',
    p_tx_hash,
    jsonb_build_object('destination_network', v_dest_net, 'settled_stroops', p_settled_amount::text, 'credited_units', v_credit_units::text)
  );

  insert into infra.outbox(topic, payload)
  values (
    'notify.email',
    jsonb_build_object(
      'uid', v_dep.uid,
      'kind', 'DEPOSIT_CONFIRMED',
      'ref', null,
      'dedupe', 'deposit:' || p_deposit_id::text || ':CONFIRMED',
      'data', jsonb_build_object(
        'units', v_credit_units::text,
        'decimals', 6,
        'currency', 'USDC',
        'reference', p_tx_hash,
        'method', 'USDC on Stellar',
        'from', null,
        'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
    )
  );

  return query select true, false, v_credit_units, v_op_ref;
end $$;

create or replace function ops.record_verified_stellar_confidential_deposit(
  p_deposit_id uuid,
  p_tx_hash text,
  p_settled_amount numeric,
  p_shielding_tx_hash text,
  p_confidential_ref text,
  p_shielded_amount numeric
)
returns table (credited boolean, duplicate boolean)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_dep record;
begin
  if p_tx_hash is null or length(p_tx_hash) < 16 or length(p_tx_hash) > 128 then
    raise exception 'invalid_tx_hash' using errcode = 'check_violation';
  end if;
  if p_shielding_tx_hash is null or length(p_shielding_tx_hash) < 16 or length(p_shielding_tx_hash) > 128 then
    raise exception 'invalid_shielding_tx_hash' using errcode = 'check_violation';
  end if;
  if p_confidential_ref is null or length(p_confidential_ref) < 2 or length(p_confidential_ref) > 160 then
    raise exception 'invalid_confidential_ref' using errcode = 'check_violation';
  end if;

  select * into v_dep from ops.deposits where id = p_deposit_id for update;
  if not found then
    raise exception 'deposit_not_found' using errcode = 'no_data_found';
  end if;

  if v_dep.destination_chain <> 'stellar' or coalesce(v_dep.privacy_mode, 'public') <> 'confidential' or not v_dep.requires_shielding then
    raise exception 'confidential_destination_mismatch' using errcode = 'check_violation';
  end if;

  if v_dep.status = 'CREDITED' or v_dep.status = 'CONFIDENTIAL_VERIFIED' then
    return query select false, true;
    return;
  end if;

  if p_settled_amount is null or p_settled_amount < v_dep.min_amount_out then
    raise exception 'settled_below_minimum' using errcode = 'check_violation';
  end if;

  update ops.deposits
     set status = 'CREDITED',
         orchestration_state = 'CONFIDENTIAL_VERIFIED',
         destination_tx_hash = p_tx_hash,
         shielding_status = 'CONFIRMED',
         shielding_tx_hash = p_shielding_tx_hash,
         confidential_settlement_ref = p_confidential_ref,
         shielding_error = null,
         actual_settled_amount = p_settled_amount,
         actual_credited_amount = coalesce(p_shielded_amount, p_settled_amount),
         updated_at = now()
   where id = p_deposit_id;

  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
  values (
    p_deposit_id,
    v_dep.uid,
    v_dep.status,
    'CREDITED',
    'destination_adapter',
    p_shielding_tx_hash,
    jsonb_build_object(
      'destination_network', coalesce(v_dep.destination_network, 'stellar-testnet'),
      'confidential_ref', p_confidential_ref,
      'shielding_tx_hash', p_shielding_tx_hash
    )
  );

  return query select true, false;
end $$;

grant execute on function
  ops.credit_verified_stellar_public_deposit(uuid, text, numeric, bigint, text, text),
  ops.record_verified_stellar_confidential_deposit(uuid, text, numeric, text, text, numeric)
  to obiba_app, obiba_worker;
