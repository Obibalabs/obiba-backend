create or replace function ops.settle_route_withdrawal(
  p_withdrawal_id uuid,
  p_outcome text,
  p_destination_tx text,
  p_received text,
  p_refunded_units numeric
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_src identity.personal_accounts;
  v_p ops.payroll_payouts;
  v_refund bigint;
  v_credit numeric;
begin
  if p_outcome not in ('SUCCESS', 'COMPLETED', 'REFUNDED') then return 'INVALID'; end if;
  select * into v_row from ops.personal_withdrawals where withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null or v_row.route <> 'intents' then return 'NOT_FOUND'; end if;
  if v_row.state in ('COMPLETED', 'FAILED') then return 'OK'; end if;
  if v_row.state not in ('ROUTING', 'REVIEW') or v_row.journal_id is null then return 'CONFLICT'; end if;

  if v_row.payroll_payout_id is not null then
    select * into v_p from ops.payroll_payouts where payout_id = v_row.payroll_payout_id for update;
    if p_outcome in ('SUCCESS', 'COMPLETED') then
      update ops.personal_withdrawals
         set state = 'COMPLETED', destination_tx = left(coalesce(p_destination_tx, destination_tx), 200), received = left(p_received, 40), completed_at = now(), updated_at = now(), failure = null
       where withdrawal_id = p_withdrawal_id;
      update ops.payroll_payouts
         set status = 'COMPLETED', tx_hash = left(coalesce(p_destination_tx, tx_hash), 200), completed_at = now(), updated_at = now()
       where payout_id = v_row.payroll_payout_id and status = 'SENDING';
      return 'OK';
    end if;
    v_credit := least(coalesce(p_refunded_units, v_row.amount), v_row.amount);
    if v_credit > 0 then
      v_refund := ledger.post_journal_internal(
        'REAL', 'stellar_wd_refund:' || p_withdrawal_id, 'PAYROLL_REFUND',
        jsonb_build_array(
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', (-v_credit)::text, 'currency', 'USDC'),
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || v_p.business_id, 'USDC'), 'amount', v_credit::text, 'currency', 'USDC')
        ),
        jsonb_build_object('business_id', v_p.business_id, 'payout_id', v_p.payout_id::text, 'reason', 'route_refunded')
      );
    end if;
    update ops.personal_withdrawals
       set state = 'FAILED', failure = 'refunded', refund_journal_id = v_refund, updated_at = now()
     where withdrawal_id = p_withdrawal_id;
    update ops.payroll_payouts
       set status = 'FAILED', failure = 'route_refunded', refund_journal_id = v_refund, updated_at = now()
     where payout_id = v_p.payout_id and status = 'SENDING';
    return 'OK';
  end if;

  if p_outcome in ('SUCCESS', 'COMPLETED') then
    update ops.personal_withdrawals
       set state = 'COMPLETED', destination_tx = left(coalesce(p_destination_tx, destination_tx), 200), received = left(p_received, 40), completed_at = now(), updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    insert into infra.outbox(topic, payload)
    values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_COMPLETED', 'ref', null,
      'dedupe', 'withdrawal:' || p_withdrawal_id || ':COMPLETED',
      'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
        'destination', coalesce(left(v_row.target->>'symbol' || ' on ' || (v_row.target->>'networkName'), 60), 'External wallet'),
        'recipient', coalesce(v_row.target->>'recipient', v_row.destination), 'received', p_received,
        'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
    return 'OK';
  end if;

  select * into v_src from identity.personal_accounts pa where pa.id = v_row.source_account_id;
  v_credit := least(coalesce(p_refunded_units, v_row.amount), v_row.amount);
  v_refund := ledger.post_journal_internal(
    'REAL', 'stellar_wd_refund:' || p_withdrawal_id, 'STELLAR_WITHDRAWAL_REFUND',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', (-v_credit)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC'), 'amount', v_credit::text, 'currency', 'USDC')
    ),
    jsonb_build_object('transfer_id', p_withdrawal_id::text, 'reason', 'refunded')
  );
  update ops.personal_withdrawals
     set state = 'FAILED', failure = 'refunded', refund_journal_id = v_refund, updated_at = now()
   where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_FAILED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':FAILED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', coalesce(left(v_row.target->>'symbol' || ' on ' || (v_row.target->>'networkName'), 60), 'External wallet'),
      'recipient', coalesce(v_row.target->>'recipient', v_row.destination), 'received', null, 'refunded', true,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

drop function if exists bridge.payroll_payout_states(uuid);

create function bridge.payroll_payout_states(p_run_id uuid)
returns table(
  payout_id uuid,
  employee_id uuid,
  rail text,
  status text,
  wait_reason text,
  failure text,
  tx_hash text,
  withdrawal_state text,
  max_fee_units text,
  actual_fee_units text
)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select
    p.payout_id,
    p.employee_id,
    p.rail,
    p.status,
    p.wait_reason,
    p.failure,
    coalesce(p.tx_hash, w.destination_tx, w.tx_hash),
    w.state,
    coalesce(p.max_fee_units, 0)::text,
    p.actual_fee_units::text
  from ops.payroll_payouts p
  left join ops.personal_withdrawals w on w.withdrawal_id = p.withdrawal_id
  where p.run_id = p_run_id
  order by p.employee_id;
$$;

revoke all on function ops.settle_route_withdrawal(uuid, text, text, text, numeric),
  bridge.payroll_payout_states(uuid) from public;
grant execute on function ops.settle_route_withdrawal(uuid, text, text, text, numeric) to obiba_worker, obiba_ops;
grant execute on function bridge.payroll_payout_states(uuid) to obiba_confidential_bridge, obiba_app, obiba_worker;
