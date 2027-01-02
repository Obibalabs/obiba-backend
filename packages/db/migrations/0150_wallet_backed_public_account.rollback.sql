drop trigger one_savings_funding on ops.prepared_ops;
drop function ops.one_savings_funding();
drop function ops.savings_funding_due(uuid);
drop function ops.my_public_arrival(text[], numeric);
drop table ops.reconciliation_state;
drop trigger wallet_entries_follow_chain on ledger.entries;
drop function ledger.guard_wallet_entries();
drop trigger bind_wallet_on_chain_account on chain.accounts;
drop trigger bind_wallet_on_personal_account on identity.personal_accounts;
drop function ops.bind_public_wallet_trigger();
drop function ops.bind_public_wallet(text);
create or replace function ops.receive_context(p_kind text, p_account text)
returns table (account_label text, privacy text, handle text, credits_account_id uuid, credits_account_label text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
  v_pa identity.personal_accounts;
  v_ref text;
begin
  if v_uid is null then return; end if;
  if p_kind = 'PERSONAL' then
    select * into v_pa from identity.personal_accounts pa where pa.id::text = p_account and pa.uid = v_uid and pa.status = 'ACTIVE';
    if v_pa.id is null then return; end if;
    if v_pa.account_type = 'CONFIDENTIAL' then
      return query select v_pa.label, 'confidential'::text, u.handle, v_pa.id, v_pa.label from identity.users u where u.uid = v_uid;
      return;
    end if;
    v_ref := ops.personal_public_credit_ref(v_uid);
    return query
      select v_pa.label, 'public'::text, u.handle, c.id, c.label
        from identity.users u
        left join identity.personal_accounts c on c.uid = v_uid and c.ledger_ref = v_ref
       where u.uid = v_uid;
    return;
  end if;
  if p_kind = 'BUSINESS' and ops.business_can(p_account, v_uid, 'treasury.manage') then
    return query select b.name, 'public'::text, null::text, null::uuid, null::text from ops.businesses b where b.business_id = p_account;
  end if;
end $$;
update identity.personal_accounts set ledger_ref = substr(ledger_ref, 8) where account_type = 'PUBLIC' and left(ledger_ref, 7) = 'wallet:';
drop function ops.wallet_backed();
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
create or replace function ledger.public_account_statement(p_account uuid, p_from timestamptz, p_to timestamptz, p_limit integer)
returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with me as (
    select pa.id, pa.uid, pa.ledger_ref, pa.asset,
           pa.id = (select x.id from identity.personal_accounts x
                     where x.uid = pa.uid and x.account_type = 'PUBLIC' and x.status <> 'ARCHIVED'
                     order by (x.status = 'ACTIVE') desc, x.slot limit 1) as main
      from identity.personal_accounts pa
     where pa.id = p_account and pa.uid = ops.current_uid() and pa.account_type = 'PUBLIC' and pa.ledger_ref is not null
  ),
  held as (
    select s.id, 'starknet:' || s.id::text as ref
      from starknet.accounts s join me on me.uid = s.owner_uid and me.main
     where s.account_class = 'PERSONAL' and s.business_id is null
  ),
  books as (
    select a.id, a.ref from ledger.accounts a join me on a.currency = me.asset
     where a.domain = 'REAL' and a.kind = 'WALLET' and (a.ref = me.ledger_ref or a.ref in (select h.ref from held h))
  ),
  moves as (
    select e.id, e.amount, j.id as journal_id, j.kind, j.created_at as at, j.source
      from ledger.entries e join books b on b.id = e.account_id join ledger.journals j on j.id = e.journal_id
     where j.created_at < greatest(p_to, now())
  ),
  shown as (
    select m.* from moves m
     where m.at >= p_from and m.at < p_to and m.kind not in ('STARKNET_DRAW', 'NETWORK_FUNDING')
     order by m.at, m.id limit p_limit + 1
  ),
  named as (
    select s.id, s.amount, s.at,
           case when pay.name is not null then 'PAYROLL' else s.kind end as kind,
           coalesce(pay.name, own.label, wd.label, nullif(s.source ->> 'counterparty_label', '')) as label
      from shown s
      left join lateral (
        select b.name from ops.payroll_payouts p join ops.businesses b on b.business_id = p.business_id
         where p.settle_journal_id = s.journal_id and p.recipient_uid = ops.current_uid() limit 1) pay on true
      left join lateral (
        select o.label from ops.personal_account_transfers t
          join identity.personal_accounts o on o.id = case when s.amount < 0 then t.destination_account_id else t.source_account_id end
         where t.journal_id = s.journal_id and t.uid = ops.current_uid() limit 1) own on true
      left join lateral (
        select coalesce(nullif(w.target ->> 'recipient', ''), w.destination) as label from ops.personal_withdrawals w
         where w.uid = ops.current_uid() and (w.journal_id = s.journal_id or w.refund_journal_id = s.journal_id) limit 1) wd on true
  )
  select jsonb_build_object(
    'opening', (select coalesce(sum(amount) filter (where at < p_from), 0)::text from moves),
    'closing', (select coalesce(sum(amount) filter (where at < p_to), 0)::text from moves),
    'internal', (select coalesce(sum(amount), 0)::text from moves
                  where at >= p_from and at < p_to and kind in ('STARKNET_DRAW', 'NETWORK_FUNDING')),
    'complete', not exists (
      select 1 from held h cross join lateral starknet.public_position(h.id) p
       where p.public_units <> coalesce((select b.posted from ledger.balances b join books k on k.id = b.account_id where k.ref = h.ref), 0)),
    'rows', (select coalesce(jsonb_agg(jsonb_build_object('id', n.id::text, 'kind', n.kind, 'units', n.amount::text, 'label', n.label, 'at', n.at)
                                       order by n.at, n.id), '[]'::jsonb) from named n))
    from me;
$$;
create or replace function ledger.personal_account_activity(p_personal_account_id uuid, p_limit integer default 20, p_before bigint default null)
returns table (
  journal_id bigint,
  kind text,
  amount text,
  currency text,
  created_at timestamptz,
  tx_hash text,
  counterparty text,
  transfer_id text
)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_ref text;
  v_asset text;
  v_type text;
begin
  select ledger_ref, asset, account_type
    into v_ref, v_asset, v_type
    from identity.personal_accounts
   where id = p_personal_account_id
     and uid = ops.current_uid();
  if not found or v_type <> 'PUBLIC' or v_ref is null then
    return;
  end if;
  return query
    select j.id,
           j.kind,
           e.amount::text,
           e.currency,
           j.created_at,
           j.source->>'tx_hash',
           coalesce(j.source->>'counterparty_label', j.source->>'counterparty', j.source->>'to_account', j.source->>'from_account'),
           j.source->>'transfer_id'
      from ledger.accounts a
      join ledger.entries e on e.account_id = a.id
      join ledger.journals j on j.id = e.journal_id
     where a.domain = 'REAL'
       and a.kind = 'WALLET'
       and a.ref = v_ref
       and a.currency = v_asset
       and (p_before is null or j.id < p_before)
     order by j.id desc
     limit least(greatest(coalesce(p_limit, 20), 1), 100);
end $$;
drop function ledger.chain_move(bigint, numeric);
