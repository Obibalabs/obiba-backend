drop table ops.security_actions;
drop table ops.chain_state;
drop function ops.security_alerts_due(integer);
drop function ops.observe_account_event(text, text, text);
drop function ops.raise_security_alert(text, text, text, text, text, text[]);
drop table ops.security_alerts;
drop function ops.holds_treasury_key(text, text);
drop function ops.settle_treasury_recovery(uuid, integer);
drop table ops.treasury_recoveries;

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

create or replace function bridge.near_order_approved(p_run_id uuid, p_instruction_hash text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.treasury_orders o join ops.treasury_order_approvals a on a.order_id = o.order_id
                  join ops.treasury_businesses t on t.business_id = o.business_id and t.founder_key = a.key
                 where o.run_id = p_run_id and o.instruction_hash = p_instruction_hash and o.state = 'DRAFT');
$$;

drop function ops.cosign_treasury_order(uuid, text, text, text);
revoke execute on function ops.recovery_open(text) from obiba_guardian_ro;
revoke select on ops.treasury_businesses, ops.treasury_orders, ops.treasury_order_approvals from obiba_guardian_ro;
drop policy guardian_read on ops.treasury_order_approvals;
drop policy guardian_read on ops.treasury_orders;
drop policy guardian_read on ops.treasury_businesses;
revoke select (business_id, state, created_at) on ops.treasury_businesses from obiba_ops;
alter table ops.treasury_businesses drop column past_keys;
alter table ops.treasury_orders drop column guardian_sig;
alter table ops.recoveries drop column approval_expires_ns;
