CREATE OR REPLACE FUNCTION starknet.post_savings_journal()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
declare
  v_public text := 'starknet:' || new.account_id::text;
  v_waiting text := 'starknet-savings:' || new.account_id::text;
  v_source jsonb := jsonb_build_object('operation_id', new.id::text, 'network', 'starknet-sepolia');
  v_moved numeric;
begin
  if new.direction = 'TRANSFER' then return null; end if;
  if new.direction = 'WITHDRAW' and new.destination_address is not null and exists (
    select 1 from starknet.accounts a where a.id = new.account_id
      and ltrim(substr(lower(a.smart_account_address), 3), '0') <> ltrim(substr(lower(new.destination_address), 3), '0')
      and not exists (select 1 from ledger.journals j where j.op_ref = 'starknet_savings:' || new.id::text)) then
    return null;
  end if;
  if new.state in ('REVERTED', 'SUPERSEDED') then
    select sum(e.amount) into v_moved from ledger.journals j join ledger.entries e on e.journal_id = j.id
     where j.op_ref = 'starknet_savings:' || new.id::text and e.amount > 0;
    if v_moved > 0 then
      perform ledger.move_starknet_funds(new.account_id, 'starknet_savings_reversal:' || new.id::text, 'STARKNET_SAVINGS_REVERSAL',
        case when new.direction = 'SHIELD' then array['external:starknet-savings'] else array[v_public] end,
        case when new.direction = 'SHIELD' then v_waiting else 'external:starknet-savings' end, v_moved, v_source);
    end if;
  elsif new.l2_confirmed_at is not null or new.state = 'RECONCILED' then
    perform ledger.move_starknet_funds(new.account_id, 'starknet_savings:' || new.id::text,
      case when new.direction = 'SHIELD' then 'STARKNET_SAVINGS_ADD' else 'STARKNET_SAVINGS_WITHDRAW' end,
      case when new.direction = 'SHIELD' then array[v_waiting, v_public] else array['external:starknet-savings'] end,
      case when new.direction = 'SHIELD' then 'external:starknet-savings' else v_public end, new.amount_units, v_source);
  end if;
  return null;
end $function$;
