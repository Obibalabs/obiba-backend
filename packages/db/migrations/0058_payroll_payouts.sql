create table ops.payroll_payouts (
  payout_id uuid primary key,
  business_id text not null references ops.businesses(business_id),
  run_id uuid not null,
  employee_id uuid not null,
  recipient_uid text references identity.users(uid),
  rail text not null check (rail in ('CONFIDENTIAL', 'PUBLIC_ACCOUNT', 'EXTERNAL_WALLET')),
  units numeric(39, 0) not null check (units > 0 and units <= 1000000000000000),
  destination text,
  network text check (network is null or network in ('stellar-testnet', 'stellar-mainnet')),
  status text not null check (status in ('PENDING', 'SHIELDING', 'SENDING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  wait_reason text check (wait_reason is null or wait_reason ~ '^[a-z_]{2,48}$'),
  failure text check (failure is null or failure ~ '^[a-z_]{2,48}$'),
  escrow_journal_id bigint not null references ledger.journals(id),
  settle_journal_id bigint references ledger.journals(id),
  refund_journal_id bigint references ledger.journals(id),
  withdrawal_id uuid,
  shield_next_at timestamptz,
  shield_claimed_at timestamptz,
  shield_batch text check (shield_batch is null or shield_batch ~ '^[0-9a-f]{24}$'),
  tx_hash text check (tx_hash is null or tx_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (run_id, employee_id),
  check ((rail = 'EXTERNAL_WALLET') = (recipient_uid is null)),
  check ((rail = 'EXTERNAL_WALLET') = (destination is not null and destination ~ '^G[A-Z2-7]{55}$' and network is not null)),
  check ((rail = 'EXTERNAL_WALLET') = (withdrawal_id is not null)),
  check (status <> 'COMPLETED' or settle_journal_id is not null),
  check (status not in ('FAILED', 'CANCELLED') or (refund_journal_id is not null and settle_journal_id is null)),
  check (status <> 'SHIELDING' or (rail = 'CONFIDENTIAL' and shield_claimed_at is not null))
);
create index payroll_payouts_by_run on ops.payroll_payouts(run_id);
create index payroll_payouts_by_business on ops.payroll_payouts(business_id, created_at desc);
create index payroll_payouts_due_shield on ops.payroll_payouts(shield_next_at)
  where rail = 'CONFIDENTIAL' and status = 'PENDING' and shield_claimed_at is null;
alter table ops.payroll_payouts enable row level security;
create policy ops_read on ops.payroll_payouts for select to obiba_ops using (true);
grant select on ops.payroll_payouts to obiba_ops;

alter table ops.personal_withdrawals
  alter column uid drop not null,
  alter column source_account_id drop not null,
  add column payroll_payout_id uuid unique references ops.payroll_payouts(payout_id) deferrable initially deferred,
  add constraint personal_withdrawals_owner check ((payroll_payout_id is null) = (uid is not null and source_account_id is not null)),
  add constraint personal_withdrawals_payroll_direct check (payroll_payout_id is null or route = 'direct');

create function ops.payroll_refund(p_payout ops.payroll_payouts, p_status text, p_reason text)
returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_journal bigint;
begin
  v_journal := ledger.post_journal_internal(
    'REAL',
    'payroll_refund:' || p_payout.payout_id,
    'PAYROLL_REFUND',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-p_payout.units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || p_payout.business_id, 'USDC'), 'amount', p_payout.units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', p_payout.business_id, 'payout_id', p_payout.payout_id::text, 'run_id', p_payout.run_id::text, 'reason', p_reason)
  );
  update ops.payroll_payouts
     set status = p_status, failure = p_reason, refund_journal_id = v_journal, shield_next_at = null, updated_at = now()
   where payout_id = p_payout.payout_id;
  return v_journal;
end $$;

create function bridge.open_payroll_payout(p_payout_id uuid, p_business_id text, p_run_id uuid, p_employee_id uuid,
  p_recipient_uid text, p_rail text, p_units numeric, p_destination text, p_network text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_biz ops.businesses;
  v_prior ops.payroll_payouts;
  v_funded bigint;
  v_sales bigint;
  v_funded_bal numeric;
  v_sales_bal numeric;
  v_from_funded numeric;
  v_from_sales numeric;
  v_target bigint;
  v_lines jsonb;
  v_journal bigint;
  v_room record;
  v_status text;
  v_withdrawal uuid;
begin
  if p_payout_id is null or p_run_id is null or p_employee_id is null or p_units is null or p_units <= 0 or p_units <> trunc(p_units) or p_units > 1000000000000000
     or p_rail is null or p_rail not in ('CONFIDENTIAL', 'PUBLIC_ACCOUNT', 'EXTERNAL_WALLET')
     or (p_rail = 'EXTERNAL_WALLET') <> (p_recipient_uid is null)
     or (p_rail = 'EXTERNAL_WALLET' and (p_destination is null or p_destination !~ '^G[A-Z2-7]{55}$' or p_network is null or p_network not in ('stellar-testnet', 'stellar-mainnet')))
     or (p_rail <> 'EXTERNAL_WALLET' and (p_destination is not null or p_network is not null)) then
    return 'INVALID';
  end if;
  select * into v_biz from ops.businesses b where b.business_id = p_business_id;
  if v_biz.business_id is null then return 'BUSINESS_NOT_FOUND'; end if;

  perform pg_advisory_xact_lock(hashtextextended('treasury_payout:' || p_business_id, 0));
  select * into v_prior from ops.payroll_payouts x where x.payout_id = p_payout_id;
  if v_prior.payout_id is not null then
    if v_prior.business_id = p_business_id and v_prior.run_id = p_run_id and v_prior.employee_id = p_employee_id and v_prior.rail = p_rail
       and v_prior.units = p_units and v_prior.recipient_uid is not distinct from p_recipient_uid and v_prior.destination is not distinct from p_destination then
      return 'OK';
    end if;
    return 'CONFLICT';
  end if;
  if exists (select 1 from ops.payroll_payouts x where x.run_id = p_run_id and x.employee_id = p_employee_id) then return 'CONFLICT'; end if;

  if p_recipient_uid is not null and not exists (select 1 from identity.users u where u.uid = p_recipient_uid and u.status = 'active') then
    return 'RECIPIENT_UNAVAILABLE';
  end if;

  if p_rail = 'EXTERNAL_WALLET' then
    select * into v_room from ops.stellar_withdrawal_room('direct');
    if not v_room.enabled or p_units > v_room.daily_left::numeric or p_units > v_room.liquidity_left::numeric then
      return 'RAIL_BUSY';
    end if;
  end if;

  v_funded := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || p_business_id, 'USDC');
  v_sales := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury:' || p_business_id, 'USDC');
  select b.posted - b.held into v_funded_bal from ledger.balances b where b.account_id = v_funded for update;
  select b.posted - b.held into v_sales_bal from ledger.balances b where b.account_id = v_sales for update;
  v_funded_bal := greatest(coalesce(v_funded_bal, 0), 0);
  v_sales_bal := greatest(coalesce(v_sales_bal, 0), 0);
  if v_funded_bal + v_sales_bal < p_units then return 'INSUFFICIENT_BACKING'; end if;
  v_from_funded := least(v_funded_bal, p_units);
  v_from_sales := p_units - v_from_funded;

  v_target := case when p_rail = 'PUBLIC_ACCOUNT'
                   then ledger.ensure_account('REAL', 'WALLET', ops.personal_public_credit_ref(p_recipient_uid), 'USDC')
                   else ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC') end;
  v_lines := jsonb_build_array(jsonb_build_object('account_id', v_target, 'amount', p_units::text, 'currency', 'USDC'));
  if v_from_funded > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_funded, 'amount', (-v_from_funded)::text, 'currency', 'USDC'));
  end if;
  if v_from_sales > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_sales, 'amount', (-v_from_sales)::text, 'currency', 'USDC'));
  end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'payroll_payout:' || p_payout_id,
    case when p_rail = 'PUBLIC_ACCOUNT' then 'TREASURY_PAYOUT' else 'PAYROLL_ESCROW' end,
    v_lines,
    jsonb_build_object('business_id', p_business_id, 'payout_id', p_payout_id::text, 'run_id', p_run_id::text,
                       'counterparty_label', left(v_biz.name, 48) || ' Payroll', 'source', 'BUSINESS_PAYROLL')
  );

  v_status := case p_rail when 'PUBLIC_ACCOUNT' then 'COMPLETED' when 'EXTERNAL_WALLET' then 'SENDING' else 'PENDING' end;
  v_withdrawal := case when p_rail = 'EXTERNAL_WALLET' then p_payout_id end;
  insert into ops.payroll_payouts(payout_id, business_id, run_id, employee_id, recipient_uid, rail, units, destination, network, status,
                                  escrow_journal_id, settle_journal_id, withdrawal_id, completed_at)
  values (p_payout_id, p_business_id, p_run_id, p_employee_id, p_recipient_uid, p_rail, p_units, p_destination, p_network, v_status,
          v_journal, case when p_rail = 'PUBLIC_ACCOUNT' then v_journal end, v_withdrawal, case when p_rail = 'PUBLIC_ACCOUNT' then now() end);
  if p_rail = 'EXTERNAL_WALLET' then
    insert into ops.personal_withdrawals(withdrawal_id, client_ref, uid, source_account_id, destination, route, amount, network, state, hold_ref, payroll_payout_id)
    values (v_withdrawal, 'payroll-' || replace(p_payout_id::text, '-', ''), null, null, p_destination, 'direct', p_units, p_network, 'QUEUED',
            'payroll_payout:' || p_payout_id, p_payout_id);
  end if;
  return 'OK';
end $$;

create function bridge.payroll_payout_states(p_run_id uuid)
returns table(payout_id uuid, employee_id uuid, rail text, status text, wait_reason text, failure text, tx_hash text, withdrawal_state text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.payout_id, p.employee_id, p.rail, p.status, p.wait_reason, p.failure, coalesce(p.tx_hash, w.tx_hash), w.state
    from ops.payroll_payouts p left join ops.personal_withdrawals w on w.withdrawal_id = p.withdrawal_id
   where p.run_id = p_run_id
   order by p.employee_id;
$$;

create function bridge.due_payroll_shields(p_limit integer)
returns table(payout_id uuid, uid text, units text, created bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.payout_id, p.recipient_uid, (p.units * 10)::numeric(39, 0)::text, extract(epoch from p.created_at)::bigint
    from ops.payroll_payouts p
   where p.rail = 'CONFIDENTIAL' and p.status = 'PENDING' and p.shield_claimed_at is null
     and coalesce(p.shield_next_at, '-infinity'::timestamptz) <= now()
   order by p.shield_next_at nulls first, p.created_at
   limit greatest(least(coalesce(p_limit, 20), 100), 1);
$$;

create function bridge.claim_payroll_shield(p_payout_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p ops.payroll_payouts;
  v_journal bigint;
begin
  select * into v_p from ops.payroll_payouts where payout_id = p_payout_id for update;
  if v_p.payout_id is null or v_p.rail <> 'CONFIDENTIAL' then return 'NOT_FOUND'; end if;
  if v_p.status = 'SHIELDING' then return 'OK'; end if;
  if v_p.status <> 'PENDING' then return v_p.status; end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'payroll_shield:' || p_payout_id,
    'PAYROLL_TO_PRIVATE',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_p.units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_settlement', 'USDC'), 'amount', v_p.units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', v_p.business_id, 'payout_id', p_payout_id::text, 'run_id', v_p.run_id::text)
  );
  update ops.payroll_payouts
     set status = 'SHIELDING', shield_claimed_at = now(), shield_next_at = null, wait_reason = null, settle_journal_id = v_journal, updated_at = now()
   where payout_id = p_payout_id;
  return 'OK';
end $$;

create function bridge.defer_payroll_shield(p_payout_id uuid, p_reason text, p_seconds integer)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p ops.payroll_payouts;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then return 'INVALID'; end if;
  select * into v_p from ops.payroll_payouts where payout_id = p_payout_id for update;
  if v_p.payout_id is null or v_p.rail <> 'CONFIDENTIAL' then return 'NOT_FOUND'; end if;
  if v_p.status <> 'PENDING' then return 'BUSY'; end if;
  update ops.payroll_payouts
     set wait_reason = p_reason, shield_next_at = now() + make_interval(secs => greatest(least(coalesce(p_seconds, 60), 86400), 1)), updated_at = now()
   where payout_id = p_payout_id;
  return 'OK';
end $$;

create function bridge.fail_payroll_shield(p_payout_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p ops.payroll_payouts;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then return 'INVALID'; end if;
  select * into v_p from ops.payroll_payouts where payout_id = p_payout_id for update;
  if v_p.payout_id is null or v_p.rail <> 'CONFIDENTIAL' then return 'NOT_FOUND'; end if;
  if v_p.status = 'FAILED' then return 'OK'; end if;
  if v_p.status <> 'PENDING' then return 'BUSY'; end if;
  perform ops.payroll_refund(v_p, 'FAILED', p_reason);
  return 'OK';
end $$;

create function bridge.complete_payroll_shield(p_payout_id uuid, p_batch text, p_tx_hash text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p ops.payroll_payouts;
begin
  if p_batch is null or p_batch !~ '^[0-9a-f]{24}$' or p_tx_hash is null or p_tx_hash !~ '^[0-9a-f]{64}$' then return 'INVALID'; end if;
  select * into v_p from ops.payroll_payouts where payout_id = p_payout_id for update;
  if v_p.payout_id is null or v_p.rail <> 'CONFIDENTIAL' then return 'NOT_FOUND'; end if;
  if v_p.status = 'COMPLETED' then
    return case when v_p.shield_batch = p_batch and v_p.tx_hash = p_tx_hash then 'OK' else 'CONFLICT' end;
  end if;
  if v_p.status <> 'SHIELDING' then return 'CONFLICT'; end if;
  update ops.payroll_payouts
     set status = 'COMPLETED', shield_batch = p_batch, tx_hash = p_tx_hash, completed_at = now(), updated_at = now()
   where payout_id = p_payout_id;
  return 'OK';
end $$;

create function bridge.cancel_payroll_payout(p_payout_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p ops.payroll_payouts;
  v_w ops.personal_withdrawals;
begin
  select * into v_p from ops.payroll_payouts where payout_id = p_payout_id for update;
  if v_p.payout_id is null then return 'NOT_FOUND'; end if;
  if v_p.status = 'CANCELLED' then return 'OK'; end if;
  if v_p.rail = 'CONFIDENTIAL' and v_p.status = 'PENDING' then
    perform ops.payroll_refund(v_p, 'CANCELLED', 'cancelled');
    return 'OK';
  end if;
  if v_p.rail = 'EXTERNAL_WALLET' and v_p.status = 'SENDING' then
    select * into v_w from ops.personal_withdrawals where withdrawal_id = v_p.withdrawal_id for update;
    if v_w.state <> 'QUEUED' then return 'BUSY'; end if;
    update ops.personal_withdrawals set state = 'FAILED', failure = 'cancelled', updated_at = now() where withdrawal_id = v_w.withdrawal_id;
    perform ops.payroll_refund(v_p, 'CANCELLED', 'cancelled');
    return 'OK';
  end if;
  return 'BUSY';
end $$;

create or replace function ops.complete_stellar_withdrawal(p_withdrawal_id uuid, p_tx_hash text, p_ledger bigint, p_fee_stroops numeric)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_src identity.personal_accounts;
  v_journal bigint;
begin
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state in ('COMPLETED', 'ROUTING') or (v_row.state = 'REVIEW' and v_row.journal_id is not null) then
    return case when v_row.tx_hash = p_tx_hash then 'OK' else 'MISMATCH' end;
  end if;
  if v_row.state not in ('SIGNED', 'SUBMITTED', 'REVIEW') or v_row.tx_hash is distinct from p_tx_hash then return 'MISMATCH'; end if;
  if v_row.payroll_payout_id is not null then
    v_journal := ledger.post_journal_internal(
      'REAL', 'stellar_wd:' || p_withdrawal_id, 'STELLAR_WITHDRAWAL',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
      ),
      jsonb_build_object('transfer_id', p_withdrawal_id::text, 'payout_id', v_row.payroll_payout_id::text, 'tx_hash', p_tx_hash,
        'network', v_row.network, 'fee_stroops', coalesce(p_fee_stroops, 0)::text)
    );
    update ops.personal_withdrawals
       set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, completed_at = now(), updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    update ops.payroll_payouts
       set status = 'COMPLETED', settle_journal_id = v_journal, tx_hash = p_tx_hash, completed_at = now(), updated_at = now()
     where payout_id = v_row.payroll_payout_id and status = 'SENDING';
    return 'OK';
  end if;
  select * into v_src from identity.personal_accounts pa where pa.id = v_row.source_account_id;
  perform ledger.close_hold(v_row.hold_ref, 'CAPTURED');
  v_journal := ledger.post_journal_internal(
    'REAL', 'stellar_wd:' || p_withdrawal_id, 'STELLAR_WITHDRAWAL',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
    ),
    jsonb_build_object('transfer_id', p_withdrawal_id::text, 'tx_hash', p_tx_hash,
      'counterparty_label', 'Stellar ' || left(v_row.destination, 4) || '…' || right(v_row.destination, 4),
      'network', v_row.network, 'fee_stroops', coalesce(p_fee_stroops, 0)::text)
  );
  if v_row.route = 'intents' then
    update ops.personal_withdrawals
       set state = 'ROUTING', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    return 'OK';
  end if;
  update ops.personal_withdrawals
     set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, completed_at = now(), updated_at = now(), failure = null
   where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_COMPLETED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':COMPLETED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', 'Stellar', 'recipient', v_row.destination, 'received', trim_scale(v_row.amount / 1000000)::text,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

create or replace function ops.fail_stellar_withdrawal(p_withdrawal_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_p ops.payroll_payouts;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then raise exception 'invalid reason' using errcode = 'check_violation'; end if;
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'FAILED' then return 'OK'; end if;
  if v_row.state not in ('QUEUED', 'SIGNED', 'SUBMITTED', 'REVIEW') or v_row.journal_id is not null then return v_row.state; end if;
  if v_row.payroll_payout_id is not null then
    update ops.personal_withdrawals set state = 'FAILED', failure = p_reason, envelope = null, updated_at = now() where withdrawal_id = p_withdrawal_id;
    select * into v_p from ops.payroll_payouts where payout_id = v_row.payroll_payout_id for update;
    if v_p.status = 'SENDING' then perform ops.payroll_refund(v_p, 'FAILED', p_reason); end if;
    return 'OK';
  end if;
  perform ledger.close_hold(v_row.hold_ref, 'RELEASED');
  update ops.personal_withdrawals set state = 'FAILED', failure = p_reason, envelope = null, updated_at = now() where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_FAILED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':FAILED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', 'Stellar', 'recipient', v_row.destination, 'received', null, 'refunded', true,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

revoke all on function ops.payroll_refund(ops.payroll_payouts, text, text),
  bridge.open_payroll_payout(uuid, text, uuid, uuid, text, text, numeric, text, text), bridge.payroll_payout_states(uuid),
  bridge.due_payroll_shields(integer), bridge.claim_payroll_shield(uuid), bridge.defer_payroll_shield(uuid, text, integer),
  bridge.fail_payroll_shield(uuid, text), bridge.complete_payroll_shield(uuid, text, text), bridge.cancel_payroll_payout(uuid) from public;
grant execute on function bridge.open_payroll_payout(uuid, text, uuid, uuid, text, text, numeric, text, text), bridge.payroll_payout_states(uuid),
  bridge.due_payroll_shields(integer), bridge.claim_payroll_shield(uuid), bridge.defer_payroll_shield(uuid, text, integer),
  bridge.fail_payroll_shield(uuid, text), bridge.complete_payroll_shield(uuid, text, text), bridge.cancel_payroll_payout(uuid)
  to obiba_confidential_bridge;
