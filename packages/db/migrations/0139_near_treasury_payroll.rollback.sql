do $$
begin
  if exists (select 1 from ops.payroll_payouts where provider_id = 'near-confidential') then raise exception 'NEAR payroll payouts exist'; end if;
  execute replace(pg_get_functiondef('bridge.claim_payroll_shield(uuid)'::regprocedure), 'v_p.provider_id in (''starknet-strk20'', ''near-confidential'')', 'v_p.provider_id = ''starknet-strk20''');
end $$;
drop function bridge.near_order_approved(uuid, text), ops.near_treasury_view(text, text);
drop function ops.credit_near_treasury(text, numeric, numeric), ops.finish_treasury_order(text), ops.settle_treasury_line(text, integer), ops.start_treasury_order(text),
  bridge.open_near_payout(uuid, text, uuid, uuid, text, numeric), ops.approve_treasury_order(uuid, text, text, text, jsonb), ops.treasury_order_challenge(uuid, text),
  bridge.draft_treasury_order(uuid, text, text, jsonb, text, text, jsonb), ops.register_near_treasury(text, text, text, text, text), bridge.near_treasury(text),
  bridge.near_payout_recipients(text[]), ops.near_payout_account(text);
drop table ops.treasury_moves, ops.treasury_order_lines, ops.treasury_order_approvals, ops.treasury_orders, ops.treasury_businesses;
