create function starknet.deposit_is_own_savings(p_account uuid, p_tx_hash text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from starknet.strk20_operations o
    where o.account_id = p_account and o.direction = 'WITHDRAW' and o.transaction_hash = p_tx_hash);
$$;

revoke all on function starknet.deposit_is_own_savings(uuid, text) from public;
grant execute on function starknet.deposit_is_own_savings(uuid, text) to obiba_app, obiba_worker;

create or replace function starknet.post_deposit_journal()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_public text := 'starknet:' || new.account_id::text;
  v_waiting text := 'starknet-savings:' || new.account_id::text;
  v_was boolean := tg_op = 'UPDATE' and old.status = 'COMPLETED';
  v_is boolean := new.status = 'COMPLETED';
  v_ref text := 'starknet_deposit:' || new.id::text || ':' || coalesce(new.block_hash, '0x0');
  v_source jsonb := jsonb_build_object('deposit_id', new.id::text, 'tx_hash', new.tx_hash, 'network', 'starknet-sepolia');
begin
  if new.mode <> 'PUBLIC_ONLY' or starknet.deposit_is_own_savings(new.account_id, new.tx_hash) then return null; end if;
  if v_was and (not v_is or old.block_hash is distinct from new.block_hash) then
    perform ledger.move_starknet_funds(new.account_id,
      'starknet_deposit_reversal:' || new.id::text || ':' || coalesce(old.block_hash, '0x0'), 'STARKNET_DEPOSIT_REVERSAL',
      case when old.destination = 'SAVINGS' then array[v_waiting, v_public] else array[v_public, v_waiting] end,
      'external:starknet', old.amount_units, v_source);
    v_was := false;
  end if;
  if v_is and not v_was then
    perform ledger.move_starknet_funds(new.account_id, v_ref, 'STARKNET_DEPOSIT', array['external:starknet'],
      case when new.destination = 'SAVINGS' then v_waiting else v_public end, new.amount_units, v_source);
  elsif v_is and old.destination is null and new.destination = 'SAVINGS' then
    perform ledger.move_starknet_funds(new.account_id, 'starknet_deposit_destination:' || new.id::text,
      'STARKNET_DEPOSIT_DESTINATION', array[v_public], v_waiting, new.amount_units, v_source);
  end if;
  return null;
end $$;

do $$
declare
  d record;
begin
  for d in
    select t.id, t.account_id, t.tx_hash, e.amount as units
      from starknet.deposit_tracking t
      join ledger.journals j on j.op_ref = 'starknet_deposit:' || t.id::text || ':' || coalesce(t.block_hash, '0x0')
      join ledger.entries e on e.journal_id = j.id and e.amount > 0
     where t.mode = 'PUBLIC_ONLY' and t.status = 'COMPLETED' and starknet.deposit_is_own_savings(t.account_id, t.tx_hash)
  loop
    perform ledger.move_starknet_funds(d.account_id, 'starknet_deposit_own_savings:' || d.id::text, 'STARKNET_DEPOSIT_REVERSAL',
      array['starknet:' || d.account_id::text, 'starknet-savings:' || d.account_id::text], 'external:starknet', d.units,
      jsonb_build_object('deposit_id', d.id::text, 'tx_hash', d.tx_hash, 'network', 'starknet-sepolia'));
  end loop;
end $$;
