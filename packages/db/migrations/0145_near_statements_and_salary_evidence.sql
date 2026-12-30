alter table ops.savings_earn_operations
  add column settled_units text check (settled_units ~ '^[0-9]{1,39}$'),
  add column settled_at timestamptz;
update ops.savings_earn_operations set settled_at = updated_at where state = 'CONFIRMED';

create function ops.stamp_confidential_settlement()
returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if new.state = 'CONFIRMED' and new.settled_at is null then new.settled_at := now(); end if;
  return new;
end $$;
create trigger savings_earn_operations_settled before insert or update of state on ops.savings_earn_operations
  for each row execute function ops.stamp_confidential_settlement();

create function ops.my_confidential_moves()
returns table(id text, kind text, from_asset text, to_asset text, amount_units text, out_units text, decimals integer, label text, at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.id::text, case when o.uid = ops.current_uid() then o.verb else 'RECEIVE' end, o.origin_asset_id, o.destination_asset_id,
         o.amount_units, coalesce(o.settled_units, o.quoted_out_units), o.decimals,
         case when o.verb = 'SEND' then coalesce(u.display_name, '@' || u.handle) end, coalesce(o.settled_at, o.updated_at)
    from ops.savings_earn_operations o
    left join identity.users u on u.uid = case when o.uid = ops.current_uid() then o.counterparty_uid else o.uid end
   where o.state = 'CONFIRMED' and o.verb <> 'MOVE' and (o.uid = ops.current_uid() or (o.verb = 'SEND' and o.counterparty_uid = ops.current_uid()))
  union all
  select p.payout_id::text, 'SALARY', null, null, m.amount_out::text, m.amount_out::text, 6, b.name, p.completed_at
    from ops.payroll_payouts p
    join ops.treasury_order_lines l on l.payout_id = p.payout_id and l.state = 'PAID'
    join ops.treasury_moves m on m.order_id = l.order_id and m.kind = 'line' and m.line_index = l.line_index and m.state = 'SETTLED'
    join ops.businesses b on b.business_id = p.business_id
   where p.recipient_uid = ops.current_uid() and p.provider_id = 'near-confidential' and p.status = 'COMPLETED'
   order by 9, 1;
$$;

create function bridge.treasury_books(p_business_id text)
returns table(available_units text, fees jsonb)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select sum(greatest(b.posted - b.held, 0)) from ledger.accounts a join ledger.balances b on b.account_id = a.id
                    where a.domain = 'REAL' and a.kind = 'TREASURY' and a.currency = 'USDC'
                      and a.ref in ('business_treasury_personal:' || t.business_id, 'business_treasury:' || t.business_id)), 0)::text,
         coalesce((select jsonb_agg(jsonb_build_object('runId', o.run_id, 'units', f.units::text))
                     from ops.treasury_orders o join ledger.journals j on j.op_ref = 'near_treasury_fee:' || o.order_id
                     cross join lateral (select sum(e.amount) as units from ledger.entries e where e.journal_id = j.id and e.amount > 0) f
                    where o.business_id = t.business_id and o.state = 'DONE'), '[]'::jsonb)
    from ops.treasury_businesses t where t.business_id = p_business_id;
$$;

create or replace function ops.payroll_settlement_problem(p ops.payroll_payouts)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case
    when p.status in ('FAILED', 'CANCELLED') or p.refund_journal_id is not null
      or exists (select 1 from ledger.journals j where j.op_ref = 'payroll_refund:' || p.payout_id) then 'returned'
    when p.status <> 'COMPLETED' or p.completed_at is null or p.settle_journal_id is null then 'unsettled'
    when p.rail = 'PUBLIC_ACCOUNT' and not exists (
      select 1 from ledger.journals j join ledger.entries e on e.journal_id = j.id join ledger.accounts a on a.id = e.account_id
       where j.id = p.settle_journal_id and j.op_ref = 'payroll_payout:' || p.payout_id and j.domain = 'REAL'
         and a.kind = 'WALLET' and e.currency = 'USDC'
         and (a.ref = 'stellar_pub:' || p.recipient_uid
              or exists (select 1 from identity.personal_accounts pa where pa.uid = p.recipient_uid and pa.ledger_ref = a.ref)
              or exists (select 1 from chain.accounts ca where ca.uid = p.recipient_uid and ca.account_id = a.ref))
      having sum(e.amount) = p.units) then 'ledger'
    when p.rail <> 'PUBLIC_ACCOUNT' and ((p.tx_hash is null and p.provider_id is distinct from 'near-confidential') or not exists (
      select 1 from ledger.entries e join ledger.accounts a on a.id = e.account_id
       where e.journal_id = p.settle_journal_id and a.ref = 'payroll_escrow' and e.currency = 'USDC'
      having sum(e.amount) <= -p.units)) then 'ledger'
    when p.rail = 'CONFIDENTIAL' and p.provider_id = 'near-confidential' then
      case when not exists (
        select 1 from ops.treasury_order_lines l
          join ops.treasury_orders o on o.order_id = l.order_id
          join ops.treasury_businesses t on t.business_id = o.business_id
          join ops.treasury_order_approvals a on a.order_id = o.order_id and a.key = t.founder_key
          join ops.treasury_moves m on m.order_id = l.order_id and m.kind = 'line' and m.line_index = l.line_index and m.state = 'SETTLED'
         where l.payout_id = p.payout_id and l.state = 'PAID' and o.funded and o.business_id = p.business_id and o.run_id = p.run_id
           and l.recipient_uid = p.recipient_uid and l.units = p.units and m.amount_out >= p.units) then 'ledger' end
    when p.rail = 'CONFIDENTIAL' and p.shield_batch is null then 'ledger'
    when p.rail = 'EXTERNAL_WALLET' and not exists (
      select 1 from ops.personal_withdrawals w
       where w.payroll_payout_id = p.payout_id and w.state = 'COMPLETED' and w.refund_journal_id is null) then 'ledger'
  end;
$$;

create function ops.self_funded_treasury(p_business_id text, p_uid text, p_paid_at timestamptz)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.treasury_businesses t join ops.withdrawals w on w.quote->'quoteRequest'->>'customRecipientMsg' = 'business:' || t.chain_id
                  where t.business_id = p_business_id and w.uid = p_uid and w.destination = 'TREASURY' and w.status not in ('PREPARED', 'REFUNDED', 'FAILED')
                    and w.created_at between p_paid_at - interval '180 days' and p_paid_at)
      or exists (select 1 from ops.deposits d
                  where d.business_id = p_business_id and d.uid = p_uid and d.destination_chain = 'near'
                    and d.status not in ('AWAITING_DEPOSIT', 'EXPIRED', 'REFUNDED', 'FAILED')
                    and d.created_at between p_paid_at - interval '180 days' and p_paid_at);
$$;

do $$
declare
  v_def text := pg_get_functiondef('ops.salary_evidence_for(text,text[])'::regprocedure);
  v_from text := 'f.created_at between m.completed_at - interval ''180 days'' and m.completed_at)';
  v_new text := replace(v_def, v_from, v_from || ' or ops.self_funded_treasury(m.business_id, p_uid, m.completed_at)');
begin
  if v_new = v_def then raise exception 'salary_evidence_for changed'; end if;
  execute v_new;
end $$;

revoke all on function ops.stamp_confidential_settlement(), ops.my_confidential_moves(), bridge.treasury_books(text), ops.self_funded_treasury(text, text, timestamptz) from public;
grant execute on function ops.my_confidential_moves() to obiba_app;
grant execute on function bridge.treasury_books(text) to obiba_confidential_bridge;

do $$
declare
  v_table text;
begin
  if not exists (select 1 from pg_roles where rolname = 'obiba_migrator') then return; end if;
  grant execute on function ops.self_funded_treasury(text, text, timestamptz) to obiba_migrator;
  foreach v_table in array array['treasury_businesses', 'treasury_orders', 'treasury_order_approvals', 'treasury_order_lines', 'treasury_moves'] loop
    if (select tableowner from pg_tables where schemaname = 'ops' and tablename = v_table) <> 'obiba_migrator' then
      execute format('grant select on ops.%I to obiba_migrator', v_table);
      execute format('create policy evidence_read on ops.%I for select to obiba_migrator using (true)', v_table);
    end if;
  end loop;
end $$;
