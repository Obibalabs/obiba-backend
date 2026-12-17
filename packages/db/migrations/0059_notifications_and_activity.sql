alter table ops.notifications
  add column if not exists title text check (title is null or length(title) <= 120),
  add column if not exists body text check (body is null or length(body) <= 280),
  add column if not exists href text check (href is null or length(href) <= 160),
  add column if not exists category text not null default 'security' check (category in ('payment', 'deposit', 'withdrawal', 'payroll', 'business', 'request', 'security')),
  add column if not exists scope text not null default 'personal' check (scope in ('personal', 'business'));

create index if not exists notifications_unread_by_uid on ops.notifications(uid, id desc) where read_at is null;

create or replace function ops.record_notification(
  p_uid text,
  p_kind text,
  p_ref text default null,
  p_title text default null,
  p_body text default null,
  p_href text default null,
  p_category text default 'security',
  p_scope text default 'personal'
)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_cat text := case when p_category in ('payment', 'deposit', 'withdrawal', 'payroll', 'business', 'request', 'security') then p_category else 'security' end;
  v_scope text := case when p_scope in ('personal', 'business') then p_scope else 'personal' end;
  v_inserted integer := 0;
begin
  if p_uid is null or p_kind is null or p_kind !~ '^[A-Z_]{3,40}$' then
    return false;
  end if;
  if not exists (select 1 from identity.users u where u.uid = p_uid) then
    return false;
  end if;
  insert into ops.notifications(uid, kind, ref, title, body, href, category, scope)
  values (
    p_uid,
    p_kind,
    case when p_ref is null then null else left(p_ref, 80) end,
    case when p_title is null then null else left(p_title, 120) end,
    case when p_body is null then null else left(p_body, 280) end,
    case when p_href is null then null else left(p_href, 160) end,
    v_cat,
    v_scope
  )
  on conflict do nothing;
  get diagnostics v_inserted = row_count;
  return v_inserted > 0;
end $$;

grant execute on function ops.record_notification(text, text, text, text, text, text, text, text) to obiba_app, obiba_worker, obiba_ops;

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
