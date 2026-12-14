create function ops.personal_public_credit_ref(p_uid text)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(
    (select pa.ledger_ref from identity.personal_accounts pa
      where pa.uid = p_uid and pa.account_type = 'PUBLIC' and pa.status <> 'ARCHIVED'
        and pa.ledger_ref is not null and left(pa.ledger_ref, 7) <> 'wallet:'
      order by (pa.status = 'ACTIVE') desc, pa.slot asc limit 1),
    (select ca.account_id from chain.accounts ca where ca.uid = p_uid limit 1),
    'stellar_pub:' || p_uid);
$$;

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

  v_wallet_ref := ops.personal_public_credit_ref(v_dep.uid);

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

create function ops.repair_misposted_stellar_credits()
returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  r record;
  v_target text;
  v_dst bigint;
  v_bal ledger.balances;
  v_n integer := 0;
begin
  for r in
    select j.op_ref, e.account_id, e.amount, a.ref, s.uid
      from ledger.journals j
      join ledger.entries e on e.journal_id = j.id
      join ledger.accounts a on a.id = e.account_id
      join ops.deposit_settlements s on s.journal_op_ref = j.op_ref
     where j.op_ref like 'stellar\_dep:%' and a.kind = 'WALLET' and left(a.ref, 7) = 'wallet:' and e.amount > 0
       and not exists (select 1 from ledger.journals x where x.op_ref = 'stellar_dep_repair:' || j.op_ref)
     order by j.id
  loop
    v_target := ops.personal_public_credit_ref(r.uid);
    select * into v_bal from ledger.balances b where b.account_id = r.account_id for update;
    if v_bal.posted - v_bal.held < r.amount then
      insert into audit.log(actor, action, target, outcome, details)
      values ('migration', 'ledger.stellar_repair_skipped', r.op_ref, 'FAILED',
              jsonb_build_object('from_ref', r.ref, 'to_ref', v_target, 'reason', 'available_below_credit'));
      continue;
    end if;
    v_dst := ledger.ensure_account('REAL', 'WALLET', v_target, 'USDC');
    perform ledger.post_journal_internal(
      'REAL',
      'stellar_dep_repair:' || r.op_ref,
      'DEPOSIT_REPAIR',
      jsonb_build_array(
        jsonb_build_object('account_id', r.account_id, 'amount', (-r.amount)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', v_dst, 'amount', r.amount::text, 'currency', 'USDC')
      ),
      jsonb_build_object('repairs', r.op_ref, 'from_ref', r.ref, 'to_ref', v_target)
    );
    insert into audit.log(actor, action, target, outcome, details)
    values ('migration', 'ledger.stellar_repair', r.op_ref, 'ALLOWED', jsonb_build_object('from_ref', r.ref, 'to_ref', v_target));
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

create function ops.misposted_stellar_credits()
returns table(op_ref text, from_ref text, to_ref text, amount text, available text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select j.op_ref, a.ref, ops.personal_public_credit_ref(s.uid), e.amount::text, (b.posted - b.held)::text
    from ledger.journals j
    join ledger.entries e on e.journal_id = j.id
    join ledger.accounts a on a.id = e.account_id
    join ledger.balances b on b.account_id = a.id
    join ops.deposit_settlements s on s.journal_op_ref = j.op_ref
   where j.op_ref like 'stellar\_dep:%' and a.kind = 'WALLET' and left(a.ref, 7) = 'wallet:' and e.amount > 0
     and not exists (select 1 from ledger.journals x where x.op_ref = 'stellar_dep_repair:' || j.op_ref)
   order by j.id;
$$;

create function ledger.stranded_public_ref()
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.ref
    from (select ca.account_id as ref, 1 as rank from chain.accounts ca where ca.uid = ops.current_uid()
          union all select 'stellar_pub:' || ops.current_uid(), 2) c
    join ledger.accounts a on a.domain = 'REAL' and a.kind = 'WALLET' and a.ref = c.ref and a.currency = 'USDC'
    join ledger.balances b on b.account_id = a.id
   where ops.current_uid() is not null and b.posted > 0
     and not exists (select 1 from identity.personal_accounts pa where pa.ledger_ref = c.ref)
   order by c.rank
   limit 1;
$$;

create table ops.commerce_payouts (
  payout_id text primary key check (payout_id ~ '^[0-9a-f]{24}$'),
  business_id text not null references ops.businesses(business_id),
  client_id text not null check (client_id ~ '^[A-Za-z0-9_-]{16,64}$'),
  units numeric(39, 0) not null check (units > 0),
  state text not null check (state in ('PENDING', 'COMPLETED', 'FAILED')),
  debit_journal_id bigint not null references ledger.journals(id),
  settle_journal_id bigint references ledger.journals(id),
  treasury_transfer_id uuid,
  failure text check (failure is null or failure ~ '^[a-z_]{2,48}$'),
  created_by text not null references identity.users(uid),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (business_id, client_id),
  check ((state = 'COMPLETED') = (settle_journal_id is not null and treasury_transfer_id is not null)),
  check ((state = 'FAILED') = (failure is not null))
);
create index commerce_payouts_by_business on ops.commerce_payouts(business_id, created_at desc);
create index commerce_payouts_pending on ops.commerce_payouts(created_at) where state = 'PENDING';
alter table ops.commerce_payouts enable row level security;
create policy ops_read on ops.commerce_payouts for select to obiba_ops using (true);
grant select on ops.commerce_payouts to obiba_ops;

create function ops.commerce_ledger_units(p_ref text)
returns numeric
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(max(b.posted - b.held), 0)
    from ledger.accounts a join ledger.balances b on b.account_id = a.id
   where a.domain = 'REAL' and a.ref = p_ref and a.currency = 'USDC';
$$;

create function ops.commerce_balance(p_business_id text)
returns table(available text, in_transit text, transferred text, payouts jsonb)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if ops.current_uid() is null or not ops.business_can(p_business_id, ops.current_uid(), 'payments.view') then
    raise exception 'BUSINESS_FORBIDDEN';
  end if;
  return query
    select ops.commerce_ledger_units('commerce:' || p_business_id)::text,
           ops.commerce_ledger_units('treasury_inbound:' || p_business_id)::text,
           ops.commerce_ledger_units('business_treasury:' || p_business_id)::text,
           coalesce((select jsonb_agg(jsonb_build_object('payoutId', x.payout_id, 'units', x.units::text, 'state', x.state, 'failure', x.failure,
                                                        'createdAt', x.created_at, 'completedAt', x.completed_at) order by x.created_at desc)
                       from (select * from ops.commerce_payouts y where y.business_id = p_business_id order by y.created_at desc limit 20) x), '[]'::jsonb);
end $$;

create function ops.payout_commerce(p_payout_id text, p_business_id text, p_client_id text, p_units numeric)
returns table(status text, payout_id text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_prior ops.commerce_payouts;
  v_biz_ledger bigint;
  v_inbound bigint;
  v_bal ledger.balances;
  v_journal bigint;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if not ops.business_can(p_business_id, v_me, 'treasury.manage') then return query select 'FORBIDDEN'::text, null::text; return; end if;
  if p_units is null or p_units <= 0 or p_units <> trunc(p_units) then return query select 'INVALID'::text, null::text; return; end if;
  perform pg_advisory_xact_lock(hashtextextended('commerce_payout:' || p_business_id, 0));
  select * into v_prior from ops.commerce_payouts x where x.business_id = p_business_id and x.client_id = p_client_id;
  if v_prior.payout_id is not null then
    return query select case when v_prior.units = p_units and v_prior.created_by = v_me then 'OK' else 'CONFLICT' end, v_prior.payout_id;
    return;
  end if;
  v_biz_ledger := ledger.ensure_account('REAL', 'WALLET', 'commerce:' || p_business_id, 'USDC');
  select * into v_bal from ledger.balances b where b.account_id = v_biz_ledger for update;
  if v_bal.posted - v_bal.held < p_units then return query select 'INSUFFICIENT_FUNDS'::text, null::text; return; end if;
  v_inbound := ledger.ensure_account('REAL', 'CLEARING', 'treasury_inbound:' || p_business_id, 'USDC');
  v_journal := ledger.post_journal_internal(
    'REAL',
    'commerce_payout:' || p_payout_id,
    'COMMERCE_PAYOUT',
    jsonb_build_array(
      jsonb_build_object('account_id', v_biz_ledger, 'amount', (-p_units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', v_inbound, 'amount', p_units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', p_business_id, 'payout_id', p_payout_id, 'destination', 'BUSINESS_TREASURY')
  );
  insert into ops.commerce_payouts(payout_id, business_id, client_id, units, state, debit_journal_id, created_by)
  values (p_payout_id, p_business_id, p_client_id, p_units, 'PENDING', v_journal, v_me);
  return query select 'OK'::text, p_payout_id;
end $$;

create function bridge.pending_commerce_payouts(p_limit integer)
returns table(payout_id text, business_id text, business_name text, units text, created_by text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.payout_id, x.business_id, b.name, x.units::text, x.created_by
    from ops.commerce_payouts x join ops.businesses b on b.business_id = x.business_id
   where x.state = 'PENDING'
   order by x.created_at limit p_limit;
$$;

create function bridge.complete_commerce_payout(p_payout_id text, p_transfer_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.commerce_payouts;
  v_inbound bigint;
  v_treasury bigint;
  v_journal bigint;
begin
  select * into v_row from ops.commerce_payouts x where x.payout_id = p_payout_id for update;
  if v_row.payout_id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'COMPLETED' then return case when v_row.treasury_transfer_id = p_transfer_id then 'OK' else 'CONFLICT' end; end if;
  if v_row.state <> 'PENDING' then return v_row.state; end if;
  v_inbound := ledger.ensure_account('REAL', 'CLEARING', 'treasury_inbound:' || v_row.business_id, 'USDC');
  v_treasury := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury:' || v_row.business_id, 'USDC');
  v_journal := ledger.post_journal_internal(
    'REAL',
    'commerce_payout_settle:' || p_payout_id,
    'COMMERCE_PAYOUT_SETTLED',
    jsonb_build_array(
      jsonb_build_object('account_id', v_inbound, 'amount', (-v_row.units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', v_treasury, 'amount', v_row.units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', v_row.business_id, 'payout_id', p_payout_id, 'treasury_transfer_id', p_transfer_id::text)
  );
  update ops.commerce_payouts
     set state = 'COMPLETED', settle_journal_id = v_journal, treasury_transfer_id = p_transfer_id, completed_at = now(), updated_at = now()
   where payout_id = p_payout_id;
  return 'OK';
end $$;

create function bridge.fail_commerce_payout(p_payout_id text, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.commerce_payouts;
  v_inbound bigint;
  v_biz bigint;
begin
  select * into v_row from ops.commerce_payouts x where x.payout_id = p_payout_id for update;
  if v_row.payout_id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'FAILED' then return 'OK'; end if;
  if v_row.state <> 'PENDING' then return v_row.state; end if;
  v_inbound := ledger.ensure_account('REAL', 'CLEARING', 'treasury_inbound:' || v_row.business_id, 'USDC');
  v_biz := ledger.ensure_account('REAL', 'WALLET', 'commerce:' || v_row.business_id, 'USDC');
  perform ledger.post_journal_internal(
    'REAL',
    'commerce_payout_return:' || p_payout_id,
    'COMMERCE_PAYOUT_RETURNED',
    jsonb_build_array(
      jsonb_build_object('account_id', v_inbound, 'amount', (-v_row.units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', v_biz, 'amount', v_row.units::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', v_row.business_id, 'payout_id', p_payout_id, 'reason', p_reason)
  );
  update ops.commerce_payouts set state = 'FAILED', failure = p_reason, updated_at = now() where payout_id = p_payout_id;
  return 'OK';
end $$;

create or replace function bridge.enqueue_email(p_job jsonb)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_kind text := p_job->>'kind';
begin
  if v_kind is null or v_kind not in ('EMPLOYEE_INVITED', 'EMPLOYEE_INVITATION_WITHDRAWN', 'EMPLOYEE_LINKED', 'EMPLOYEE_ONBOARDED',
                                      'EMPLOYEE_ACTION_REQUIRED', 'EMPLOYEE_UNLINKED', 'BUSINESS_ROLE_CHANGED', 'PAYROLL_APPROVAL_REQUIRED',
                                      'PAYROLL_DECIDED', 'PAYROLL_PAID', 'PAYROLL_SETTLED', 'PAYROLL_FAILED', 'ACCOUNT_SECURITY_CHANGED',
                                      'TREASURY_FUNDED', 'TREASURY_APPROVAL_REQUIRED', 'TREASURY_TRANSFER_DECIDED') then
    raise exception 'email kind not allowed' using errcode = 'check_violation';
  end if;
  if coalesce(p_job->>'dedupe', '') !~ '^confidential:[A-Za-z0-9:_-]{8,160}$' then
    raise exception 'dedupe key required' using errcode = 'check_violation';
  end if;
  if (p_job ? 'uid') = (p_job ? 'email') then
    raise exception 'exactly one recipient' using errcode = 'check_violation';
  end if;
  if p_job ? 'email' and v_kind not in ('EMPLOYEE_INVITED', 'EMPLOYEE_INVITATION_WITHDRAWN') then
    raise exception 'this email must be addressed to a user' using errcode = 'check_violation';
  end if;
  if p_job ? 'uid' and not exists (select 1 from identity.users u where u.uid = p_job->>'uid') then
    raise exception 'unknown user' using errcode = 'foreign_key_violation';
  end if;
  insert into infra.outbox(topic, payload) values ('notify.email', p_job);
end;
$$;

revoke all on function ops.personal_public_credit_ref(text), ops.repair_misposted_stellar_credits(), ops.misposted_stellar_credits(), ledger.stranded_public_ref(),
  ops.commerce_ledger_units(text), ops.commerce_balance(text), ops.payout_commerce(text, text, text, numeric),
  bridge.pending_commerce_payouts(integer), bridge.complete_commerce_payout(text, uuid), bridge.fail_commerce_payout(text, text) from public;
grant execute on function ledger.stranded_public_ref(), ops.commerce_balance(text), ops.payout_commerce(text, text, text, numeric) to obiba_app;
grant execute on function bridge.pending_commerce_payouts(integer), bridge.complete_commerce_payout(text, uuid), bridge.fail_commerce_payout(text, text) to obiba_confidential_bridge;
grant execute on function ops.misposted_stellar_credits() to obiba_ops;
