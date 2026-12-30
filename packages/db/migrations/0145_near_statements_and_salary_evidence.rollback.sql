do $$
declare
  v_def text := pg_get_functiondef('ops.salary_evidence_for(text,text[])'::regprocedure);
  v_new text := replace(v_def, ' or ops.self_funded_treasury(m.business_id, p_uid, m.completed_at)', '');
begin
  if v_new = v_def then raise exception 'salary_evidence_for changed'; end if;
  execute v_new;
end $$;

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
    when p.rail <> 'PUBLIC_ACCOUNT' and (p.tx_hash is null or not exists (
      select 1 from ledger.entries e join ledger.accounts a on a.id = e.account_id
       where e.journal_id = p.settle_journal_id and a.ref = 'payroll_escrow' and e.currency = 'USDC'
      having sum(e.amount) <= -p.units)) then 'ledger'
    when p.rail = 'CONFIDENTIAL' and p.shield_batch is null then 'ledger'
    when p.rail = 'EXTERNAL_WALLET' and not exists (
      select 1 from ops.personal_withdrawals w
       where w.payroll_payout_id = p.payout_id and w.state = 'COMPLETED' and w.refund_journal_id is null) then 'ledger'
  end;
$$;

do $$
declare
  v_table text;
begin
  foreach v_table in array array['treasury_businesses', 'treasury_orders', 'treasury_order_approvals', 'treasury_order_lines', 'treasury_moves'] loop
    if exists (select 1 from pg_policies where schemaname = 'ops' and tablename = v_table and policyname = 'evidence_read') then
      execute format('drop policy evidence_read on ops.%I', v_table);
      execute format('revoke select on ops.%I from obiba_migrator', v_table);
    end if;
  end loop;
end $$;

drop function ops.self_funded_treasury(text, text, timestamptz);
drop function bridge.treasury_books(text);
drop function ops.my_confidential_moves();
drop trigger savings_earn_operations_settled on ops.savings_earn_operations;
drop function ops.stamp_confidential_settlement();
alter table ops.savings_earn_operations drop column settled_at, drop column settled_units;
