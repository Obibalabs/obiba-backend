drop function if exists ops.receive_context(text, text);
drop function if exists ops.route_inbound_owner(bigint);
drop function if exists ops.deposit_route_reconciliation();
drop function if exists ops.settle_route_inbound(bigint, numeric, text, text, text, text, bigint, text);
drop function if exists ops.reject_route_inbound(bigint, text, text, boolean);
drop function if exists ops.route_inbound_due(text, integer);
drop function if exists ops.record_route_inbound(text, text, text, text, integer, text);
drop function if exists ops.touch_scan_cursor(text, text, text);
drop function if exists ops.scan_cursor(text);
drop function if exists ops.deposit_route_live(text, integer);
drop function if exists ops.deposit_route_activity(uuid, integer);
drop function if exists ops.ensure_deposit_route(text, text, text, text, text, text, text, text, text, integer, text, text, text, numeric, integer);

create or replace function ops.credit_verified_stellar_public_deposit(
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

drop function if exists ops.credit_verified_stellar_account_deposit(uuid, text, numeric, bigint, text, text);
drop trigger if exists deposits_personal_guard on ops.deposits;
drop function if exists ops.guard_personal_deposit();

drop index if exists ops.deposits_by_personal_account;
drop index if exists ops.deposits_route_tx;
drop index if exists ops.deposits_address_no_memo;
drop index if exists ops.deposits_address_memo;
create unique index deposits_address_memo on ops.deposits(deposit_address, deposit_memo) where quote->>'route_id' is null;
create unique index deposits_address_no_memo on ops.deposits(deposit_address) where deposit_memo is null and quote->>'route_id' is null;
alter table ops.deposits drop constraint if exists deposits_single_owner;
alter table ops.deposits drop column if exists deposit_route_id;
alter table ops.deposits drop column if exists personal_account_id;

drop table if exists ops.chain_scan_cursors;
drop table if exists ops.chain_inbound_transfers;
drop table if exists ops.deposit_routes;
