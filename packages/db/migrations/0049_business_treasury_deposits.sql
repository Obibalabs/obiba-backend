alter table ops.deposits
  add column business_id text references ops.businesses(business_id),
  add constraint deposits_business_target check (
    business_id is null
    or (checkout_id is null and destination_chain = 'stellar' and coalesce(privacy_mode, 'public') = 'public' and not coalesce(requires_shielding, false)));

create index deposits_by_business on ops.deposits(business_id, created_at desc) where business_id is not null;

create function ops.guard_business_deposit()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if new.business_id is distinct from old.business_id then
      raise exception 'business_deposit_binding_immutable' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if new.business_id is not null and not ops.business_can(new.business_id, new.uid, 'treasury.manage') then
    raise exception 'business_deposit_forbidden' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

create trigger deposits_business_guard before insert or update of business_id on ops.deposits
  for each row execute function ops.guard_business_deposit();

create table ops.treasury_deposits (
  deposit_id uuid primary key references ops.deposits(id),
  business_id text not null references ops.businesses(business_id),
  uid text not null references identity.users(uid),
  units numeric(39, 0) not null check (units > 0),
  tx_hash text not null,
  state text not null check (state in ('PENDING', 'COMPLETED')),
  credit_journal_id bigint not null references ledger.journals(id),
  settle_journal_id bigint references ledger.journals(id),
  treasury_transfer_id uuid,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  check ((state = 'COMPLETED') = (settle_journal_id is not null and treasury_transfer_id is not null))
);
create index treasury_deposits_pending on ops.treasury_deposits(created_at) where state = 'PENDING';
create index treasury_deposits_by_business on ops.treasury_deposits(business_id, created_at desc);
alter table ops.treasury_deposits enable row level security;
create policy app_own on ops.treasury_deposits for select to obiba_app using (uid = ops.current_uid());
create policy ops_read on ops.treasury_deposits for select to obiba_ops using (true);
grant select on ops.treasury_deposits to obiba_app, obiba_ops;

create function ops.credit_verified_stellar_business_deposit(
  p_deposit_id uuid, p_tx_hash text, p_settled_amount numeric, p_ledger bigint, p_recipient text, p_token text
)
returns table (credited boolean, duplicate boolean, credited_amount numeric, journal_op_ref text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_dep ops.deposits;
  v_units numeric;
  v_op_ref text;
  v_net text;
  v_journal bigint;
begin
  if p_tx_hash is null or length(p_tx_hash) < 32 or length(p_tx_hash) > 90 then
    raise exception 'invalid_tx_hash' using errcode = 'check_violation';
  end if;
  if p_settled_amount is null or p_settled_amount <= 0 or p_settled_amount <> trunc(p_settled_amount) then
    raise exception 'invalid_settled_amount' using errcode = 'check_violation';
  end if;
  select * into v_dep from ops.deposits d where d.id = p_deposit_id for update;
  if v_dep.id is null or v_dep.business_id is null then
    raise exception 'deposit_not_found' using errcode = 'no_data_found';
  end if;
  if v_dep.status = 'CREDITED' then
    return query select false, true, coalesce(v_dep.actual_credited_amount, 0::numeric),
      (select s.journal_op_ref from ops.deposit_settlements s where s.deposit_id = p_deposit_id);
    return;
  end if;
  if v_dep.status not in ('AWAITING_DEPOSIT', 'DETECTED', 'CONVERTING', 'VERIFYING_SETTLEMENT', 'DESTINATION_SETTLEMENT_CONFIRMED') then
    raise exception 'deposit_not_creditable' using errcode = 'check_violation';
  end if;
  if v_dep.destination_chain <> 'stellar' or p_recipient is distinct from v_dep.destination_address then
    raise exception 'destination_mismatch' using errcode = 'check_violation';
  end if;
  if p_settled_amount < v_dep.min_amount_out then
    raise exception 'settled_below_minimum' using errcode = 'check_violation';
  end if;
  v_net := coalesce(v_dep.destination_network, 'stellar-testnet');
  if exists (select 1 from ops.deposit_settlements s where s.destination_network = v_net and s.receipt_id = p_tx_hash and s.log_index = 0) then
    raise exception 'settlement_evidence_already_used' using errcode = 'unique_violation';
  end if;
  v_units := trunc(p_settled_amount / 10);
  if v_units <= 0 then
    raise exception 'credited_amount_zero' using errcode = 'check_violation';
  end if;

  v_op_ref := 'stellar_treasury_dep:' || p_tx_hash || ':0';
  v_journal := ledger.post_journal_internal(
    'REAL',
    v_op_ref,
    'TREASURY_DEPOSIT',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', (-v_units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'treasury_deposit:' || v_dep.business_id, 'USDC'), 'amount', v_units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('deposit_id', p_deposit_id::text, 'business_id', v_dep.business_id, 'tx_hash', p_tx_hash,
                       'destination_network', v_net, 'recipient', p_recipient, 'settled_stroops', p_settled_amount::text)
  );
  insert into ops.treasury_deposits(deposit_id, business_id, uid, units, tx_hash, state, credit_journal_id)
  values (p_deposit_id, v_dep.business_id, v_dep.uid, v_units, p_tx_hash, 'PENDING', v_journal);
  insert into ops.deposit_settlements(deposit_id, uid, provider_ref, destination_network, destination_asset, destination_token,
    recipient, amount, tx_hash, receipt_id, log_index, block_height, journal_op_ref)
  values (p_deposit_id, v_dep.uid, v_dep.correlation_id, v_net, coalesce(v_dep.destination_asset, 'USDC:' || p_token), p_token,
    p_recipient, p_settled_amount, p_tx_hash, p_tx_hash, 0, coalesce(p_ledger, 0), v_op_ref);
  update ops.deposits
     set status = 'CREDITED', orchestration_state = 'LEDGER_CREDITED', destination_tx_hash = p_tx_hash,
         actual_settled_amount = p_settled_amount, actual_credited_amount = v_units,
         credited_event = jsonb_build_object('receipt_id', p_tx_hash, 'log_index', 0, 'token', p_token, 'amount', p_settled_amount::text,
                                             'ledger_amount', v_units::text, 'network', v_net, 'business_id', v_dep.business_id),
         updated_at = now()
   where id = p_deposit_id;
  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
  values (p_deposit_id, v_dep.uid, v_dep.status, 'CREDITED', 'destination_adapter', p_tx_hash,
          jsonb_build_object('destination_network', v_net, 'business_id', v_dep.business_id, 'credited_units', v_units::text));
  return query select true, false, v_units, v_op_ref;
end $$;

alter function ops.credit_verified_stellar_public_deposit(uuid, text, numeric, bigint, text, text)
  rename to credit_verified_stellar_personal_deposit;
revoke all on function ops.credit_verified_stellar_personal_deposit(uuid, text, numeric, bigint, text, text) from public, obiba_app, obiba_worker;

create function ops.credit_verified_stellar_public_deposit(
  p_deposit_id uuid, p_tx_hash text, p_settled_amount numeric, p_ledger bigint, p_recipient text, p_token text
)
returns table (credited boolean, duplicate boolean, credited_amount numeric, journal_op_ref text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_business text;
  v_checkout text;
  v_outcome text;
begin
  select d.business_id, d.checkout_id into v_business, v_checkout from ops.deposits d where d.id = p_deposit_id;
  if v_business is not null then
    return query select * from ops.credit_verified_stellar_business_deposit(p_deposit_id, p_tx_hash, p_settled_amount, p_ledger, p_recipient, p_token);
    return;
  end if;
  if v_checkout is not null then
    v_outcome := ops.credit_verified_stellar_checkout_deposit(p_deposit_id, p_tx_hash, p_settled_amount, p_ledger, p_recipient, p_token);
    return query select v_outcome = 'CREDITED', v_outcome = 'DUPLICATE',
      coalesce((select d.actual_credited_amount from ops.deposits d where d.id = p_deposit_id), 0::numeric),
      (select s.journal_op_ref from ops.deposit_settlements s where s.deposit_id = p_deposit_id);
    return;
  end if;
  return query select * from ops.credit_verified_stellar_personal_deposit(p_deposit_id, p_tx_hash, p_settled_amount, p_ledger, p_recipient, p_token);
end $$;

create function bridge.pending_treasury_deposits(p_limit integer)
returns table(deposit_id uuid, business_id text, business_name text, units text, tx_hash text, created_by text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.deposit_id, x.business_id, b.name, x.units::text, x.tx_hash, x.uid
    from ops.treasury_deposits x join ops.businesses b on b.business_id = x.business_id
   where x.state = 'PENDING'
   order by x.created_at limit least(greatest(p_limit, 1), 100);
$$;

create function bridge.complete_treasury_deposit(p_deposit_id uuid, p_transfer_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.treasury_deposits;
  v_journal bigint;
begin
  select * into v_row from ops.treasury_deposits x where x.deposit_id = p_deposit_id for update;
  if v_row.deposit_id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'COMPLETED' then return case when v_row.treasury_transfer_id = p_transfer_id then 'OK' else 'CONFLICT' end; end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'treasury_deposit_settle:' || p_deposit_id,
    'TREASURY_DEPOSIT_SETTLED',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'treasury_deposit:' || v_row.business_id, 'USDC'), 'amount', (-v_row.units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury:' || v_row.business_id, 'USDC'), 'amount', v_row.units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', v_row.business_id, 'deposit_id', p_deposit_id::text, 'treasury_transfer_id', p_transfer_id::text)
  );
  update ops.treasury_deposits
     set state = 'COMPLETED', settle_journal_id = v_journal, treasury_transfer_id = p_transfer_id, completed_at = now()
   where treasury_deposits.deposit_id = p_deposit_id;
  return 'OK';
end $$;

revoke all on function ops.guard_business_deposit(), ops.credit_verified_stellar_business_deposit(uuid, text, numeric, bigint, text, text),
  ops.credit_verified_stellar_public_deposit(uuid, text, numeric, bigint, text, text),
  bridge.pending_treasury_deposits(integer), bridge.complete_treasury_deposit(uuid, uuid) from public;
grant execute on function ops.credit_verified_stellar_public_deposit(uuid, text, numeric, bigint, text, text) to obiba_app, obiba_worker;
grant execute on function bridge.pending_treasury_deposits(integer), bridge.complete_treasury_deposit(uuid, uuid) to obiba_confidential_bridge;
