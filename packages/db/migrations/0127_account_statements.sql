create function ledger.public_account_statement(p_account uuid, p_from timestamptz, p_to timestamptz, p_limit integer)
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

create function starknet.savings_statement(p_account uuid, p_from timestamptz, p_to timestamptz, p_limit integer)
returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with me as (
    select a.id from starknet.accounts a
     where a.id = p_account and a.owner_uid = ops.current_uid() and a.account_class = 'PERSONAL'
       and a.status = 'ACTIVE' and not a.frozen
  ),
  moves as (
    select o.id, coalesce(o.l2_confirmed_at, o.updated_at) as at,
           case when o.account_id = me.id then o.direction else 'RECEIVED' end as direction,
           case when o.account_id <> me.id or o.direction = 'SHIELD' then o.amount_units else -o.amount_units end as amount,
           case when o.direction = 'TRANSFER' then case when o.account_id = me.id then o.recipient_id else o.account_id end end as other
      from me join starknet.strk20_operations o on o.account_id = me.id or o.recipient_id = me.id
     where o.state = 'RECONCILED' or (o.state in ('SUBMITTED', 'SUBMISSION_UNKNOWN') and o.l2_confirmed_at is not null)
  ),
  shown as (
    select m.* from moves m where m.at >= p_from and m.at < p_to order by m.at, m.id limit p_limit + 1
  )
  select jsonb_build_object(
    'opening', (select coalesce(sum(amount) filter (where at < p_from), 0)::text from moves),
    'closing', (select coalesce(sum(amount) filter (where at < p_to), 0)::text from moves),
    'complete', coalesce((select b.available_units::numeric + b.pending_units::numeric = (select coalesce(sum(amount), 0) from moves)
                            from starknet.strk20_savings_balance_split(me.id) b), false),
    'rows', (select coalesce(jsonb_agg(jsonb_build_object(
               'id', s.id::text, 'units', s.amount::text, 'at', s.at,
               'verb', case when s.direction = 'SHIELD' then 'ADD' when s.direction = 'RECEIVED' then 'RECEIVE' when s.direction = 'TRANSFER' then 'SEND'
                            when exists (select 1 from ops.withdrawal_orders w where w.savings_operation_id = s.id) then 'PAYOUT' else 'WITHDRAW' end,
               'label', (select coalesce(u.display_name, '@' || u.handle) from starknet.accounts x join identity.users u on u.uid = x.owner_uid where x.id = s.other))
             order by s.at, s.id), '[]'::jsonb) from shown s))
    from me;
$$;

revoke all on function ledger.public_account_statement(uuid, timestamptz, timestamptz, integer),
  starknet.savings_statement(uuid, timestamptz, timestamptz, integer) from public;
grant execute on function ledger.public_account_statement(uuid, timestamptz, timestamptz, integer),
  starknet.savings_statement(uuid, timestamptz, timestamptz, integer) to obiba_app;
