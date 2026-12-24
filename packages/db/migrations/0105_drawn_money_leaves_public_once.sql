create or replace function ops.settle_network_draws(p_limit integer)
returns table(draw_id uuid, uid text, state text, credit_units text, business_id text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_draw ops.network_draws;
  v_op starknet.operations;
  v_journal bigint;
  v_state text;
  v_failure text;
begin
  for v_draw in
    select * from ops.network_draws d
     where d.state in ('AUTHORIZED', 'SUBMITTED')
     order by d.created_at
     limit least(greatest(p_limit, 1), 100)
     for update skip locked
  loop
    select * into v_op from starknet.operations o where o.id = v_draw.operation_id;
    if v_op.id is null then
      continue;
    end if;
    v_state := null;
    v_failure := null;
    if v_op.status = 'CONFIRMED' then
      if v_op.tx_hash is null then
        continue;
      end if;
      v_journal := ops.credit_network_draw(v_draw, v_op.tx_hash);
      update ops.network_draws
         set state = 'CONFIRMED', tx_hash = v_op.tx_hash, credit_journal_id = v_journal, settled_at = now()
       where network_draws.draw_id = v_draw.draw_id;
      update starknet.accounts
         set public_balance_units = greatest(public_balance_units - v_draw.units, 0), updated_at = now()
       where id = v_draw.starknet_account_id and last_synced_block < coalesce(v_op.block_number, last_synced_block + 1);
      v_state := 'CONFIRMED';
    elsif v_op.status = 'REVERTED' then
      v_failure := coalesce(v_op.error_code, 'REVERTED');
      update ops.network_draws set state = 'FAILED', failure_code = v_failure, tx_hash = v_op.tx_hash, settled_at = now()
       where network_draws.draw_id = v_draw.draw_id;
      v_state := 'FAILED';
    elsif v_op.status = 'RECOVERY_REQUIRED' then
      update ops.network_draws set state = 'REVIEW', failure_code = coalesce(v_op.error_code, 'RECOVERY_REQUIRED'), tx_hash = v_op.tx_hash
       where network_draws.draw_id = v_draw.draw_id;
      v_state := 'REVIEW';
    elsif v_op.status = 'SUBMITTED' and v_draw.state = 'AUTHORIZED' then
      update ops.network_draws set state = 'SUBMITTED', tx_hash = v_op.tx_hash
       where network_draws.draw_id = v_draw.draw_id;
    end if;
    if v_state is not null then
      return query select v_draw.draw_id, v_draw.uid, v_state, v_draw.credit_units::text, v_draw.business_id;
    end if;
  end loop;
end $$;
