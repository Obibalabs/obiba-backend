create or replace function starknet.public_position(p_account uuid)
returns table(chain_units numeric, waiting_units numeric, public_units numeric)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with acct as (
    select a.id, a.public_balance_units, a.last_synced_block from starknet.accounts a where a.id = p_account
  ),
  unsynced as (
    select coalesce(sum(e.units), 0) as units
      from starknet.strk20_ledger_entries e join acct on acct.id = e.account_id
      join starknet.strk20_operations o on o.id = e.operation_id
     where e.entry_kind = 'PUBLIC_USDC' and e.settled_block > acct.last_synced_block
       and (o.direction <> 'SHIELD' or o.l2_confirmed_block is null)
  ),
  confirmed as (
    select coalesce(sum(case when o.direction = 'SHIELD' then o.amount_units else -o.amount_units end), 0) as units
      from starknet.strk20_operations o join acct on acct.id = o.account_id
     where o.l2_confirmed_block > acct.last_synced_block
       and (o.direction = 'SHIELD' and o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED', 'RECONCILED')
         or o.direction = 'WITHDRAW' and o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED'))
  ),
  held as (
    select greatest(acct.public_balance_units + u.units - c.units, 0) as chain
      from acct cross join unsynced u cross join confirmed c
  ),
  waiting as (
    select coalesce(sum(b.posted), 0) as units
      from ledger.accounts la join ledger.balances b on b.account_id = la.id
     where la.domain = 'REAL' and la.currency = 'USDC' and la.ref = 'starknet-savings:' || p_account::text
  ),
  outgoing as (
    select coalesce(sum(s.units), 0) as units from starknet.savings_returns s
     where s.account_id = p_account and s.state = 'QUEUED'
  )
  select h.chain, greatest(least(h.chain, w.units) - r.units, 0), h.chain - least(h.chain, w.units)
    from held h cross join waiting w cross join outgoing r
$$;
