alter table ops.deposits
  add column checkout_id text references ops.checkouts(checkout_id),
  add column checkout_usdc numeric(39, 0) check (checkout_usdc is null or checkout_usdc > 0),
  add column checkout_fee numeric(39, 0) check (checkout_fee is null or checkout_fee >= 0),
  add constraint deposits_checkout_terms check ((checkout_id is null) = (checkout_usdc is null) and (checkout_id is null) = (checkout_fee is null));

create unique index deposits_checkout_live on ops.deposits(checkout_id)
  where checkout_id is not null and status in ('AWAITING_DEPOSIT', 'DETECTED', 'CONVERTING', 'INCOMPLETE', 'REFUND_PENDING', 'VERIFYING_SETTLEMENT');

alter table ops.checkout_payments drop constraint checkout_payments_method_check;
alter table ops.checkout_payments add constraint checkout_payments_method_check check (method in ('OBIBA', 'NEAR_WALLET', 'INTENTS'));
alter table ops.checkout_payments drop constraint checkout_payments_ledger_pair;
alter table ops.checkout_payments
  add column deposit_id uuid unique references ops.deposits(id),
  add constraint checkout_payments_ledger_pair check (
    (method = 'OBIBA' and (source_account_id is null) = (journal_id is null) and deposit_id is null)
    or (method = 'INTENTS' and deposit_id is not null and journal_id is not null and source_account_id is null)
    or (method = 'NEAR_WALLET' and source_account_id is null and journal_id is null and deposit_id is null));

create or replace function ops.requote_checkout(p_checkout_id text, p_rate numeric, p_usdc numeric)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update ops.checkouts set rate = p_rate, usdc = p_usdc, quoted_at = now()
   where checkout_id = p_checkout_id and status = 'OPEN' and expires_at > now()
     and not exists (select 1 from ops.deposits d
                      where d.checkout_id = p_checkout_id
                        and d.status in ('AWAITING_DEPOSIT', 'DETECTED', 'CONVERTING', 'INCOMPLETE', 'REFUND_PENDING', 'VERIFYING_SETTLEMENT'));
  return found;
end;
$$;

create function ops.checkout_wallet_terms(p_checkout_id text, p_quote_seconds integer)
returns table(status text, business_id text, owner_uid text, usdc text, deposit_id uuid)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_c ops.checkouts;
  v_owner text;
  v_live uuid;
begin
  select * into v_c from ops.checkouts c where c.checkout_id = p_checkout_id;
  if v_c.checkout_id is null then return query select 'NOT_FOUND'::text, null::text, null::text, null::text, null::uuid; return; end if;
  select d.id into v_live from ops.deposits d
   where d.checkout_id = p_checkout_id and d.status in ('AWAITING_DEPOSIT', 'DETECTED', 'CONVERTING', 'INCOMPLETE', 'REFUND_PENDING', 'VERIFYING_SETTLEMENT');
  select b.owner_uid into v_owner from ops.businesses b where b.business_id = v_c.business_id;
  return query select
    case
      when v_live is not null then 'IN_PROGRESS'
      when v_c.status <> 'OPEN' then v_c.status
      when v_c.expires_at <= now() then 'EXPIRED'
      when v_c.requested_uid is not null then 'NOT_FOR_YOU'
      when v_c.quoted_at < now() - make_interval(secs => p_quote_seconds) then 'QUOTE_EXPIRED'
      else 'OK'
    end,
    v_c.business_id, v_owner, v_c.usdc::text, v_live;
end $$;

create function ops.create_checkout_deposit(p_checkout_id text, p_fee_bps integer, p_quote_seconds integer, p jsonb)
returns table(status text, deposit_id uuid)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_c ops.checkouts;
  v_owner text;
  v_id uuid;
begin
  if p_fee_bps < 0 or p_fee_bps > 1000 then raise exception 'COMMERCE_FEE_INVALID'; end if;
  select * into v_c from ops.checkouts c where c.checkout_id = p_checkout_id for update;
  if v_c.checkout_id is null then return query select 'NOT_FOUND'::text, null::uuid; return; end if;
  if v_c.status <> 'OPEN' or v_c.expires_at <= now() or v_c.requested_uid is not null
     or v_c.quoted_at < now() - make_interval(secs => p_quote_seconds) or v_c.usdc::text <> p->>'checkout_usdc' then
    return query select 'CLOSED'::text, null::uuid; return;
  end if;
  select d.id into v_id from ops.deposits d
   where d.checkout_id = p_checkout_id and d.status in ('AWAITING_DEPOSIT', 'DETECTED', 'CONVERTING', 'INCOMPLETE', 'REFUND_PENDING', 'VERIFYING_SETTLEMENT');
  if v_id is not null then return query select 'IN_PROGRESS'::text, v_id; return; end if;
  select b.owner_uid into v_owner from ops.businesses b where b.business_id = v_c.business_id;
  insert into ops.deposits(uid, account_id, origin_asset, deposit_address, deposit_memo, amount_in, min_amount_out, correlation_id, quote, status,
    provider, privacy_mode, source_network, source_chain_id, source_token, source_asset, token_decimals, refund_address,
    destination_network, destination_asset, destination_address, destination_id, destination_chain, destination_adapter, destination_usdc_contract,
    route_id, requires_shielding, shielding_status, min_amount_in, expected_amount_out, fees, quote_verified_at, deadline,
    checkout_id, checkout_usdc, checkout_fee)
  values (v_owner, null, p->>'origin_asset', p->>'deposit_address', nullif(p->>'deposit_memo', ''), (p->>'amount_in')::numeric, (p->>'min_amount_out')::numeric,
    nullif(p->>'correlation_id', ''), p->'quote', 'AWAITING_DEPOSIT',
    p->>'provider', 'public', p->>'source_network', nullif(p->>'source_chain_id', '')::bigint, nullif(p->>'source_token', ''), p->>'source_asset',
    (p->>'token_decimals')::integer, p->>'refund_address',
    p->>'destination_network', p->>'destination_asset', p->>'destination_address', p->>'destination_id', p->>'destination_chain', p->>'destination_adapter',
    nullif(p->>'destination_usdc_contract', ''), nullif(p->>'correlation_id', ''), false, 'NOT_REQUIRED', (p->>'min_amount_in')::numeric,
    nullif(p->>'expected_amount_out', '')::numeric, coalesce(p->'fees', '{}'::jsonb), now(), (p->>'deadline')::timestamptz,
    v_c.checkout_id, v_c.usdc, trunc((v_c.usdc * p_fee_bps) / 10000))
  returning id into v_id;
  insert into ops.deposit_events(deposit_id, uid, to_status, source, reference, details)
  values (v_id, v_owner, 'AWAITING_DEPOSIT', 'api', nullif(p->>'correlation_id', ''), jsonb_build_object('checkout_id', v_c.checkout_id));
  return query select 'OK'::text, v_id;
end $$;

create function ops.checkout_wallet_payment(p_checkout_id text, p_deposit_id uuid)
returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object(
    'depositId', d.id, 'status', d.status, 'originAsset', d.origin_asset, 'depositAddress', d.deposit_address, 'depositMemo', d.deposit_memo,
    'amountIn', d.amount_in::text, 'tokenDecimals', d.token_decimals, 'usdc', d.checkout_usdc::text, 'deadline', d.deadline,
    'receipt', (select p.receipt from ops.checkout_payments p where p.deposit_id = d.id),
    'paymentId', (select p.payment_id from ops.checkout_payments p where p.deposit_id = d.id))
    from ops.deposits d
   where d.id = p_deposit_id and d.checkout_id = p_checkout_id;
$$;

create function ops.credit_verified_stellar_checkout_deposit(
  p_deposit_id uuid, p_tx_hash text, p_settled_amount numeric, p_ledger bigint, p_recipient text, p_token text
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_dep ops.deposits;
  v_c ops.checkouts;
  v_units numeric;
  v_excess numeric;
  v_op_ref text;
  v_entries jsonb;
  v_journal bigint;
  v_payment_id text;
  v_reason text;
begin
  if p_tx_hash is null or p_tx_hash !~ '^[0-9a-f]{64}$' then raise exception 'invalid_tx_hash' using errcode = 'check_violation'; end if;
  if p_settled_amount is null or p_settled_amount <= 0 or p_settled_amount <> trunc(p_settled_amount) then
    raise exception 'invalid_settled_amount' using errcode = 'check_violation';
  end if;
  select * into v_dep from ops.deposits d where d.id = p_deposit_id for update;
  if v_dep.id is null or v_dep.checkout_id is null then raise exception 'deposit_not_found' using errcode = 'no_data_found'; end if;
  if v_dep.status = 'CREDITED' then return 'DUPLICATE'; end if;
  if v_dep.status not in ('AWAITING_DEPOSIT', 'DETECTED', 'CONVERTING', 'VERIFYING_SETTLEMENT') then return v_dep.status; end if;
  if v_dep.destination_chain <> 'stellar' or p_recipient is distinct from v_dep.destination_address then
    raise exception 'destination_mismatch' using errcode = 'check_violation';
  end if;
  if exists (select 1 from ops.deposit_settlements s where s.destination_network = v_dep.destination_network and s.receipt_id = p_tx_hash and s.log_index = 0) then
    raise exception 'settlement_evidence_already_used' using errcode = 'unique_violation';
  end if;
  v_units := trunc(p_settled_amount / 10);
  select * into v_c from ops.checkouts c where c.checkout_id = v_dep.checkout_id for update;
  v_reason := case
    when v_units < v_dep.checkout_usdc then 'short_delivery'
    when v_c.status <> 'OPEN' then 'checkout_closed'
  end;
  if v_reason is not null then
    update ops.deposits set status = 'REVIEW_REQUIRED', destination_tx_hash = p_tx_hash, actual_settled_amount = p_settled_amount, updated_at = now() where id = v_dep.id;
    insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
    values (v_dep.id, v_dep.uid, v_dep.status, 'REVIEW_REQUIRED', 'destination_adapter', p_tx_hash, jsonb_build_object('reason', v_reason, 'checkout_id', v_dep.checkout_id));
    return 'REVIEW';
  end if;
  v_excess := v_units - v_dep.checkout_usdc;
  v_op_ref := 'stellar_checkout:' || p_tx_hash || ':0';
  v_entries := jsonb_build_array(
    jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', (-v_units)::text, 'currency', 'USDC'),
    jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', 'commerce:' || v_c.business_id, 'USDC'), 'amount', (v_dep.checkout_usdc - v_dep.checkout_fee)::text, 'currency', 'USDC'));
  if v_dep.checkout_fee > 0 then
    v_entries := v_entries || jsonb_build_array(jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'treasury:commerce_fees', 'USDC'), 'amount', v_dep.checkout_fee::text, 'currency', 'USDC'));
  end if;
  if v_excess > 0 then
    v_entries := v_entries || jsonb_build_array(jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'checkout_overpaid', 'USDC'), 'amount', v_excess::text, 'currency', 'USDC'));
  end if;
  v_journal := ledger.post_journal_internal('REAL', v_op_ref, 'CHECKOUT_PAYMENT', v_entries,
    jsonb_build_object('checkout_id', v_c.checkout_id, 'deposit_id', v_dep.id::text, 'tx_hash', p_tx_hash, 'settled_stroops', p_settled_amount::text));
  insert into ops.deposit_settlements(deposit_id, uid, provider_ref, destination_network, destination_asset, destination_token, recipient, amount, tx_hash, receipt_id, log_index, block_height, journal_op_ref)
  values (v_dep.id, v_dep.uid, v_dep.correlation_id, v_dep.destination_network, coalesce(v_dep.destination_asset, 'USDC:' || p_token), p_token, p_recipient, p_settled_amount,
          p_tx_hash, p_tx_hash, 0, coalesce(p_ledger, 0), v_op_ref);
  v_payment_id := encode(substr(sha256(convert_to('checkout_deposit:' || v_dep.id::text, 'UTF8')), 1, 12), 'hex');
  insert into ops.checkout_payments(payment_id, receipt, checkout_id, business_id, amount, rate, usdc, fee, method, wallet, payer_uid, payer_name, payer_account,
                                    tx_ref, settles_at, journal_id, deposit_id)
  values (v_payment_id, 'OB-' || upper(substr(v_payment_id, 1, 4)) || '-' || upper(substr(v_payment_id, 5, 4)), v_c.checkout_id, v_c.business_id, v_c.amount, v_c.rate,
          v_dep.checkout_usdc, v_dep.checkout_fee, 'INTENTS', null, null, 'Outside wallet', null, p_tx_hash, now(), v_journal, v_dep.id);
  update ops.checkouts set status = 'PAID', payment_id = v_payment_id where checkout_id = v_c.checkout_id;
  update ops.deposits
     set status = 'CREDITED', orchestration_state = 'LEDGER_CREDITED', destination_tx_hash = p_tx_hash, actual_settled_amount = p_settled_amount,
         actual_credited_amount = v_units, updated_at = now()
   where id = v_dep.id;
  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
  values (v_dep.id, v_dep.uid, v_dep.status, 'CREDITED', 'destination_adapter', p_tx_hash, jsonb_build_object('checkout_id', v_c.checkout_id, 'payment_id', v_payment_id));
  return 'CREDITED';
end $$;

revoke all on function ops.checkout_wallet_terms(text, integer), ops.create_checkout_deposit(text, integer, integer, jsonb),
  ops.checkout_wallet_payment(text, uuid), ops.credit_verified_stellar_checkout_deposit(uuid, text, numeric, bigint, text, text) from public;
grant execute on function ops.checkout_wallet_terms(text, integer), ops.create_checkout_deposit(text, integer, integer, jsonb), ops.checkout_wallet_payment(text, uuid) to obiba_app;
grant execute on function ops.credit_verified_stellar_checkout_deposit(uuid, text, numeric, bigint, text, text) to obiba_worker;
