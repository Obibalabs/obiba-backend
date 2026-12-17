create index if not exists payroll_payouts_by_recipient
  on ops.payroll_payouts(recipient_uid, created_at desc)
  where recipient_uid is not null;

create or replace function bridge.ensure_confidential_personal_account(p_uid text)
returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id uuid;
  v_net text;
  v_net_name text;
begin
  if p_uid is null then
    return null;
  end if;

  select pa.id
    into v_id
    from identity.personal_accounts pa
   where pa.uid = p_uid
     and pa.account_type = 'CONFIDENTIAL'
     and pa.status <> 'ARCHIVED'
   order by (pa.status = 'ACTIVE') desc, pa.slot asc
   limit 1;
  if v_id is not null then
    return v_id;
  end if;

  if not exists (select 1 from identity.users u where u.uid = p_uid and u.status = 'active') then
    return null;
  end if;

  select pa.network, pa.network_name
    into v_net, v_net_name
    from identity.personal_accounts pa
   where pa.uid = p_uid
     and pa.status <> 'ARCHIVED'
     and pa.network like 'stellar%'
   order by pa.created_at asc
   limit 1;

  v_net := coalesce(v_net, 'stellar-testnet');
  v_net_name := coalesce(
    v_net_name,
    case
      when v_net = 'stellar' then 'Stellar'
      when v_net = 'stellar-local' then 'Stellar Local'
      else 'Stellar Testnet'
    end
  );

  insert into identity.personal_accounts(
    uid, account_type, slot, label, status, network, network_name, asset, asset_decimals, wallet_address, ledger_ref
  )
  values (
    p_uid, 'CONFIDENTIAL', 1, 'Confidential Personal', 'ACTIVE', v_net, v_net_name, 'USDC', 7, null, null
  )
  on conflict (uid, account_type, slot) where status <> 'ARCHIVED' do nothing
  returning id into v_id;

  if v_id is null then
    select pa.id
      into v_id
      from identity.personal_accounts pa
     where pa.uid = p_uid
       and pa.account_type = 'CONFIDENTIAL'
       and pa.status <> 'ARCHIVED'
     limit 1;
  end if;

  return v_id;
end $$;

create or replace function bridge.open_payroll_payout(
  p_payout_id uuid,
  p_business_id text,
  p_run_id uuid,
  p_employee_id uuid,
  p_recipient_uid text,
  p_rail text,
  p_units numeric,
  p_destination text,
  p_network text
)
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
      if p_rail = 'CONFIDENTIAL' and p_recipient_uid is not null then
        perform bridge.ensure_confidential_personal_account(p_recipient_uid);
      end if;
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

  if p_rail = 'CONFIDENTIAL' and p_recipient_uid is not null then
    perform bridge.ensure_confidential_personal_account(p_recipient_uid);
  end if;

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

create or replace function bridge.wake_user_shields(p_uid text)
returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_payroll integer := 0;
  v_moves integer := 0;
  v_deposits integer := 0;
begin
  if p_uid is null then
    return 0;
  end if;

  perform bridge.ensure_confidential_personal_account(p_uid);

  update ops.payroll_payouts
     set shield_next_at = now(),
         updated_at = now()
   where recipient_uid = p_uid
     and rail = 'CONFIDENTIAL'
     and status = 'PENDING'
     and shield_claimed_at is null;
  get diagnostics v_payroll = row_count;

  update ops.personal_account_transfers
     set shield_next_at = now(),
         updated_at = now()
   where uid = p_uid
     and execution_method = 'CUSTODY_SHIELD_BATCH'
     and status = 'PENDING'
     and shield_claimed_at is null;
  get diagnostics v_moves = row_count;

  update ops.deposits
     set shielding_next_at = now(),
         updated_at = now()
   where uid = p_uid
     and status = 'SHIELDING_PENDING'
     and shielding_claimed_at is null;
  get diagnostics v_deposits = row_count;

  return v_payroll + v_moves + v_deposits;
end $$;

revoke all on function
  bridge.ensure_confidential_personal_account(text),
  bridge.wake_user_shields(text)
  from public;

grant execute on function
  bridge.ensure_confidential_personal_account(text),
  bridge.wake_user_shields(text)
  to obiba_confidential_bridge;

create or replace function ledger.personal_unified_activity(
  p_limit integer default 25,
  p_before_at timestamptz default null,
  p_before_id text default null
)
returns table (
  item_id text,
  account_id uuid,
  account_label text,
  account_type text,
  counterparty_account_id uuid,
  counterparty_account_label text,
  counterparty_label text,
  kind text,
  direction text,
  status text,
  amount text,
  fee_amount text,
  asset text,
  decimals smallint,
  network text,
  tx_hash text,
  transfer_id text,
  error_message text,
  created_at timestamptz,
  completed_at timestamptz
)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
  v_lim integer := greatest(1, least(coalesce(p_limit, 25), 100));
  v_primary_pub uuid;
  v_primary_label text;
  v_primary_net text;
  v_conf_id uuid;
  v_conf_label text;
  v_conf_net text;
begin
  if v_uid is null then
    return;
  end if;

  select pa.id, pa.label, pa.network
    into v_primary_pub, v_primary_label, v_primary_net
    from identity.personal_accounts pa
   where pa.uid = v_uid and pa.account_type = 'PUBLIC' and pa.status <> 'ARCHIVED'
   order by (pa.status = 'ACTIVE') desc, pa.slot asc limit 1;

  select pa.id, pa.label, pa.network
    into v_conf_id, v_conf_label, v_conf_net
    from identity.personal_accounts pa
   where pa.uid = v_uid and pa.account_type = 'CONFIDENTIAL' and pa.status <> 'ARCHIVED'
   order by (pa.status = 'ACTIVE') desc, pa.slot asc limit 1;

  return query
  with ledger_rows as (
    select
      ('j:' || e.id::text) as item_id,
      pa.id as account_id,
      pa.label as account_label,
      pa.account_type as account_type,
      null::uuid as counterparty_account_id,
      null::text as counterparty_account_label,
      nullif(j.source ->> 'counterparty_label', '') as counterparty_label,
      j.kind as kind,
      case when e.amount > 0 then 'IN' else 'OUT' end as direction,
      'COMPLETED'::text as status,
      abs(e.amount)::text as amount,
      '0'::text as fee_amount,
      e.currency as asset,
      pa.asset_decimals as decimals,
      pa.network as network,
      nullif(j.source ->> 'tx_hash', '') as tx_hash,
      nullif(j.source ->> 'transfer_id', '') as transfer_id,
      null::text as error_message,
      j.created_at as created_at,
      j.created_at as completed_at
    from identity.personal_accounts pa
    join ledger.accounts a
      on a.domain = 'REAL'
     and a.kind = 'WALLET'
     and a.ref = pa.ledger_ref
     and a.currency = pa.asset
    join ledger.entries e
      on e.account_id = a.id
    join ledger.journals j
      on j.id = e.journal_id
    where pa.uid = v_uid
      and pa.account_type = 'PUBLIC'
      and pa.ledger_ref is not null
      and not exists (
        select 1
          from ops.personal_account_transfers pat
         where pat.uid = v_uid
           and pat.journal_id = j.id
      )
      and not exists (
        select 1
          from ops.personal_withdrawals pw
         where pw.uid = v_uid
           and (pw.journal_id = j.id or pw.refund_journal_id = j.id)
      )
      and not exists (
        select 1
          from ops.payroll_payouts pp
         where pp.recipient_uid = v_uid
           and pp.rail = 'PUBLIC_ACCOUNT'
           and pp.settle_journal_id = j.id
      )
  ),
  payroll_rows as (
    select
      ('pay:' || p.payout_id::text) as item_id,
      case when p.rail = 'CONFIDENTIAL' then coalesce(v_conf_id, v_primary_pub) else v_primary_pub end as account_id,
      case when p.rail = 'CONFIDENTIAL' then coalesce(v_conf_label, 'Confidential Personal') else coalesce(v_primary_label, 'Public') end as account_label,
      case when p.rail = 'CONFIDENTIAL' then 'CONFIDENTIAL'::text else 'PUBLIC'::text end as account_type,
      null::uuid as counterparty_account_id,
      null::text as counterparty_account_label,
      b.name as counterparty_label,
      'PAYROLL'::text as kind,
      'IN'::text as direction,
      case
        when p.status = 'COMPLETED' then 'COMPLETED'
        when p.status = 'FAILED' then 'FAILED'
        when p.status in ('SHIELDING', 'SENDING') then 'PROCESSING'
        when p.status = 'PENDING' and p.wait_reason = 'account_setup' then 'PROCESSING'
        else 'PENDING'
      end as status,
      p.units::text as amount,
      '0'::text as fee_amount,
      'USDC'::text as asset,
      6::smallint as decimals,
      case when p.rail = 'CONFIDENTIAL' then coalesce(v_conf_net, 'stellar-testnet') else coalesce(v_primary_net, 'stellar-testnet') end as network,
      case when p.rail = 'CONFIDENTIAL' then null::text else p.tx_hash end as tx_hash,
      p.payout_id::text as transfer_id,
      case
        when p.status = 'FAILED' and p.failure = 'account_not_ready' then 'Confidential receiving setup was not completed in time.'
        when p.status = 'FAILED' then 'Payroll payment could not be completed.'
        when p.status = 'PENDING' and p.wait_reason = 'account_missing' then 'Setting up your Confidential account to receive this payroll.'
        when p.status = 'PENDING' and p.wait_reason = 'account_setup' then 'Finishing Confidential account setup to deliver this payroll.'
        else null
      end as error_message,
      p.created_at as created_at,
      p.completed_at as completed_at
    from ops.payroll_payouts p
    join ops.businesses b on b.business_id = p.business_id
    where p.recipient_uid = v_uid
      and p.rail in ('CONFIDENTIAL', 'PUBLIC_ACCOUNT')
      and p.status <> 'CANCELLED'
      and (case when p.rail = 'CONFIDENTIAL' then coalesce(v_conf_id, v_primary_pub) else v_primary_pub end) is not null
  ),
  transfer_rows as (
    select
      ('tr:' || t.id::text) as item_id,
      t.source_account_id as account_id,
      src.label as account_label,
      src.account_type as account_type,
      t.destination_account_id as counterparty_account_id,
      dst.label as counterparty_account_label,
      dst.label as counterparty_label,
      'INTERNAL_TRANSFER'::text as kind,
      'SELF'::text as direction,
      t.status as status,
      t.amount::text as amount,
      t.fee_amount::text as fee_amount,
      t.asset as asset,
      t.source_decimals as decimals,
      t.source_network as network,
      coalesce(t.shielding_tx_hash, t.destination_tx_hash, t.source_tx_hash) as tx_hash,
      t.id::text as transfer_id,
      t.error_message as error_message,
      t.created_at as created_at,
      t.completed_at as completed_at
    from ops.personal_account_transfers t
    join identity.personal_accounts src on src.id = t.source_account_id
    join identity.personal_accounts dst on dst.id = t.destination_account_id
    where t.uid = v_uid
  ),
  withdrawal_rows as (
    select
      ('wd:' || w.withdrawal_id::text) as item_id,
      w.source_account_id as account_id,
      pa.label as account_label,
      pa.account_type as account_type,
      null::uuid as counterparty_account_id,
      null::text as counterparty_account_label,
      coalesce(nullif(w.target ->> 'recipient', ''), w.destination) as counterparty_label,
      'STELLAR_WITHDRAWAL'::text as kind,
      'OUT'::text as direction,
      case
        when w.state = 'FAILED' and w.failure = 'refunded' then 'REFUNDED'
        when w.state = 'REVIEW' then 'REVIEW_REQUIRED'
        else w.state
      end as status,
      w.amount::text as amount,
      '0'::text as fee_amount,
      'USDC'::text as asset,
      pa.asset_decimals as decimals,
      w.network as network,
      coalesce(w.destination_tx, w.tx_hash) as tx_hash,
      w.withdrawal_id::text as transfer_id,
      case
        when w.state = 'FAILED' and w.failure = 'refunded' then 'Refunded back to your balance.'
        when w.state = 'FAILED' then 'Could not be completed. Funds were returned to your balance.'
        when w.state = 'REVIEW' then 'Under review by Obiba.'
        else null
      end as error_message,
      w.created_at as created_at,
      w.completed_at as completed_at
    from ops.personal_withdrawals w
    join identity.personal_accounts pa on pa.id = w.source_account_id
    where w.uid = v_uid
  ),
  deposit_rows as (
    select
      ('dep:' || d.id::text) as item_id,
      coalesce(d.personal_account_id, case when d.privacy_mode = 'confidential' then v_conf_id else v_primary_pub end) as account_id,
      coalesce(pa.label, case when d.privacy_mode = 'confidential' then coalesce(v_conf_label, 'Confidential') else coalesce(v_primary_label, 'Public') end) as account_label,
      coalesce(pa.account_type, case when d.privacy_mode = 'confidential' then 'CONFIDENTIAL' else 'PUBLIC' end) as account_type,
      null::uuid as counterparty_account_id,
      null::text as counterparty_account_label,
      coalesce(nullif(d.source_network, ''), nullif(d.origin_asset, '')) as counterparty_label,
      'DEPOSIT'::text as kind,
      'IN'::text as direction,
      d.status as status,
      coalesce(d.actual_credited_amount, d.min_amount_out)::text as amount,
      '0'::text as fee_amount,
      'USDC'::text as asset,
      coalesce(pa.asset_decimals, 6)::smallint as decimals,
      coalesce(d.destination_network, pa.network, case when d.privacy_mode = 'confidential' then coalesce(v_conf_net, 'stellar') else coalesce(v_primary_net, 'stellar') end) as network,
      nullif(d.credited_event ->> 'tx_hash', '') as tx_hash,
      d.id::text as transfer_id,
      case
        when d.status = 'AUTHORIZATION_REJECTED' then 'Wallet approval was declined.'
        when d.status = 'SOURCE_FAILED' then 'The source transaction failed.'
        when d.status = 'SHIELDING_FAILED' then 'Finalizing your deposit is delayed. Your funds are safe.'
        when d.status = 'REFUNDED' then 'Deposit was refunded.'
        when d.status = 'FAILED' then 'Deposit could not be completed.'
        when d.status = 'REVIEW_REQUIRED' then 'Under review by Obiba.'
        else null
      end as error_message,
      d.created_at as created_at,
      case when d.status in ('CREDITED', 'REFUNDED', 'FAILED', 'AUTHORIZATION_REJECTED', 'SOURCE_FAILED') then d.updated_at else null end as completed_at
    from ops.deposits d
    left join identity.personal_accounts pa on pa.id = d.personal_account_id
    where d.uid = v_uid
      and d.business_id is null
      and d.checkout_id is null
      and coalesce(d.personal_account_id, case when d.privacy_mode = 'confidential' then v_conf_id else v_primary_pub end) is not null
      and d.status <> 'EXPIRED'
      and not (d.status = 'AWAITING_DEPOSIT' and (d.created_at < now() - interval '30 minutes' or (d.deadline is not null and d.deadline < now())))
      and not (
        d.status = 'CREDITED'
        and exists (
          select 1
            from ledger.journals j2
           where j2.source ->> 'deposit_id' = d.id::text
        )
      )
  ),
  failed_op_rows as (
    select
      ('op:' || p.op_id) as item_id,
      v_primary_pub as account_id,
      coalesce(v_primary_label, 'Public') as account_label,
      'PUBLIC'::text as account_type,
      null::uuid as counterparty_account_id,
      null::text as counterparty_account_label,
      p.receiver as counterparty_label,
      case when p.kind = 'PayInvoice' then 'INVOICE_PAYMENT' else 'TRANSFER' end as kind,
      'OUT'::text as direction,
      p.status as status,
      p.amount::text as amount,
      '0'::text as fee_amount,
      'USDC'::text as asset,
      6::smallint as decimals,
      coalesce(v_primary_net, 'near') as network,
      null::text as tx_hash,
      p.op_id as transfer_id,
      case
        when p.status = 'REJECTED' then 'Payment was declined.'
        else 'Payment could not be completed.'
      end as error_message,
      p.created_at as created_at,
      p.updated_at as completed_at
    from ops.prepared_ops p
    where p.uid = v_uid
      and v_primary_pub is not null
      and p.status in ('FAILED', 'REJECTED')
      and not exists (select 1 from ops.withdrawals w where w.op_id = p.op_id)
  ),
  combined as (
    select * from ledger_rows
    union all
    select * from payroll_rows
    union all
    select * from transfer_rows
    union all
    select * from withdrawal_rows
    union all
    select * from deposit_rows
    union all
    select * from failed_op_rows
  )
  select *
    from combined c
   where (
     p_before_at is null
     or c.created_at < p_before_at
     or (c.created_at = p_before_at and (p_before_id is null or c.item_id < p_before_id))
   )
   order by c.created_at desc, c.item_id desc
   limit v_lim;
end $$;

grant execute on function ledger.personal_unified_activity(integer, timestamptz, text) to obiba_app, obiba_worker;
