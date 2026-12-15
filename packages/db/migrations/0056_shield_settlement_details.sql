drop function bridge.due_shield_deposits(integer);

create function bridge.due_shield_deposits(p_limit integer)
returns table(deposit_id uuid, uid text, settled_units text, settled_to text, settled_asset text, settlement_tx text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select d.id, d.uid, d.actual_settled_amount::text, d.destination_address, d.destination_usdc_contract, d.destination_tx_hash
    from ops.deposits d
   where d.status = 'SHIELDING_PENDING' and d.shielding_claimed_at is null and ops.shieldable_deposit(d)
     and coalesce(d.shielding_next_at, '-infinity'::timestamptz) <= now()
   order by d.shielding_next_at nulls first, d.updated_at
   limit greatest(least(coalesce(p_limit, 20), 100), 1);
$$;

revoke all on function bridge.due_shield_deposits(integer) from public;
grant execute on function bridge.due_shield_deposits(integer) to obiba_confidential_bridge;
