grant execute on function ops.is_valid_payout_network(text), ops.is_valid_payout_destination(text, text)
  to obiba_app, obiba_worker, obiba_ops, obiba_confidential_bridge;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'obiba_migrator') then
    execute 'grant execute on function ops.is_valid_payout_network(text), ops.is_valid_payout_destination(text, text),
      ops.starknet_withdrawal_room(), ops.record_starknet_funder_status(text, text, text, numeric, numeric),
      ops.network_liquidity_summary(), ops.attach_payroll_intents_quote(uuid, text, text, numeric, jsonb),
      ops.mark_starknet_withdrawal_submitted(uuid, text), ops.complete_starknet_withdrawal(uuid, text, bigint),
      ops.settle_route_withdrawal(uuid, text, text, text, numeric),
      bridge.open_payroll_payout(uuid, text, uuid, uuid, text, text, numeric, text, text, numeric),
      bridge.payroll_payout_states(uuid) to obiba_migrator';
  end if;
end $$;
