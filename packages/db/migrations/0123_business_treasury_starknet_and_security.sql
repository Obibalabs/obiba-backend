alter table ops.deposits
  add column if not exists opened_block_height bigint check (opened_block_height is null or opened_block_height > 0),
  add column if not exists sender_claim_signature text[],
  add column if not exists claim_mode text not null default 'SIGNED' check (claim_mode in ('SIGNED', 'EXACT_AMOUNT')),
  drop constraint if exists deposits_business_target,
  drop constraint if exists deposits_starknet_direct_requirements,
  drop constraint if exists deposits_source_token_check,
  add constraint deposits_source_token_check check (
    source_token ~ '^0x[0-9a-f]{40}$'
    or (provider = 'starknet_direct' and source_network like 'starknet%' and source_token ~ '^0x[0-9a-f]{1,64}$')),
  add constraint deposits_business_target check (
    business_id is null
    or (checkout_id is null
        and destination_chain in ('stellar', 'starknet')
        and coalesce(privacy_mode, 'public') = 'public'
        and not coalesce(requires_shielding, false))),
  add constraint deposits_starknet_direct_requirements check (
    coalesce(provider, '') <> 'starknet_direct'
    or (business_id is not null
        and destination_chain = 'starknet'
        and ((claim_mode = 'EXACT_AMOUNT' and source_address is null)
          or (claim_mode = 'SIGNED'
            and source_address is not null
            and source_address ~ '^0x[0-9a-f]{1,64}$'
            and source_address <> '0x0'
            and lower(source_address) <> lower(coalesce(destination_address, deposit_address))))
        and opened_block_height is not null
        and opened_block_height > 0));

create or replace function ops.canonical_chain_tx_hash(p_chain text, p_tx_hash text)
returns text
language sql immutable strict set search_path = pg_catalog, pg_temp as $$
  select case
    when lower(trim(p_chain)) = 'starknet' and lower(trim(p_tx_hash)) ~ '^0x[0-9a-f]{1,64}$'
      then '0x' || coalesce(nullif(ltrim(substring(lower(trim(p_tx_hash)) from 3), '0'), ''), '0')
    else lower(trim(p_tx_hash))
  end;
$$;

create table if not exists ops.claimed_chain_txs (
  chain text not null,
  tx_hash text not null,
  claim_kind text not null check (claim_kind in ('deposit', 'network_draw')),
  claim_ref text not null,
  created_at timestamptz not null default now(),
  primary key (chain, tx_hash)
);

alter table ops.claimed_chain_txs enable row level security;
drop policy if exists worker_all on ops.claimed_chain_txs;
create policy worker_all on ops.claimed_chain_txs for all to obiba_worker using (true) with check (true);
drop policy if exists ops_read on ops.claimed_chain_txs;
create policy ops_read on ops.claimed_chain_txs for select to obiba_ops using (true);
grant select on ops.claimed_chain_txs to obiba_ops;

insert into ops.claimed_chain_txs(chain, tx_hash, claim_kind, claim_ref)
select 'starknet', ops.canonical_chain_tx_hash('starknet', s.tx_hash), 'deposit', s.deposit_id::text
  from ops.deposit_settlements s
 where s.destination_network like 'starknet%' and s.tx_hash is not null
on conflict (chain, tx_hash) do nothing;

insert into ops.claimed_chain_txs(chain, tx_hash, claim_kind, claim_ref)
select 'starknet', ops.canonical_chain_tx_hash('starknet', d.tx_hash), 'network_draw', d.draw_id::text
  from ops.network_draws d
 where d.tx_hash is not null and d.state in ('SUBMITTED', 'CONFIRMED')
on conflict (chain, tx_hash) do nothing;

create or replace function ops.claim_chain_tx(p_chain text, p_tx_hash text, p_kind text, p_ref text)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_chain text := lower(trim(p_chain));
  v_hash text := ops.canonical_chain_tx_hash(v_chain, p_tx_hash);
  v_existing ops.claimed_chain_txs;
begin
  if v_hash is null or v_hash = '' then
    raise exception 'invalid_tx_hash' using errcode = 'check_violation';
  end if;
  insert into ops.claimed_chain_txs(chain, tx_hash, claim_kind, claim_ref)
  values (v_chain, v_hash, p_kind, p_ref)
  on conflict (chain, tx_hash) do nothing;
  select * into v_existing from ops.claimed_chain_txs where chain = v_chain and tx_hash = v_hash;
  if v_existing.claim_kind is distinct from p_kind or v_existing.claim_ref is distinct from p_ref then
    raise exception 'chain_tx_already_claimed' using errcode = 'unique_violation';
  end if;
end $$;

create or replace function ops.trg_claim_deposit_settlement()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.destination_network like 'starknet%' and new.tx_hash is not null then
    perform ops.claim_chain_tx('starknet', new.tx_hash, 'deposit', new.deposit_id::text);
  end if;
  return new;
end $$;

drop trigger if exists deposit_settlements_claim_tx on ops.deposit_settlements;
create trigger deposit_settlements_claim_tx
  before insert on ops.deposit_settlements
  for each row execute function ops.trg_claim_deposit_settlement();

create or replace function ops.trg_claim_network_draw()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.tx_hash is not null and new.state in ('SUBMITTED', 'CONFIRMED') then
    perform ops.claim_chain_tx('starknet', new.tx_hash, 'network_draw', new.draw_id::text);
  end if;
  return new;
end $$;

drop trigger if exists network_draws_claim_tx on ops.network_draws;
create trigger network_draws_claim_tx
  before insert or update of tx_hash, state on ops.network_draws
  for each row execute function ops.trg_claim_network_draw();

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
      if exists (
        select 1 from ops.claimed_chain_txs t
         where t.chain = 'starknet' and t.tx_hash = ops.canonical_chain_tx_hash('starknet', v_op.tx_hash)
           and (t.claim_kind <> 'network_draw' or t.claim_ref <> v_draw.draw_id::text)
      ) then
        update ops.network_draws set state = 'REVIEW', failure_code = 'chain_tx_already_claimed', tx_hash = v_op.tx_hash
         where network_draws.draw_id = v_draw.draw_id;
        return query select v_draw.draw_id, v_draw.uid, 'REVIEW'::text, v_draw.credit_units::text, v_draw.business_id;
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
    elsif v_op.status = 'SUBMITTED' and v_draw.state = 'AUTHORIZED' and not exists (
      select 1 from ops.claimed_chain_txs t
       where t.chain = 'starknet' and t.tx_hash = ops.canonical_chain_tx_hash('starknet', v_op.tx_hash)
         and (t.claim_kind <> 'network_draw' or t.claim_ref <> v_draw.draw_id::text)
    ) then
      update ops.network_draws set state = 'SUBMITTED', tx_hash = v_op.tx_hash
       where network_draws.draw_id = v_draw.draw_id;
    end if;
    if v_state is not null then
      return query select v_draw.draw_id, v_draw.uid, v_state, v_draw.credit_units::text, v_draw.business_id;
    end if;
  end loop;
end $$;

drop index if exists ops.deposits_address_no_memo;
create unique index deposits_address_no_memo
  on ops.deposits(deposit_address)
  where deposit_memo is null and deposit_route_id is null and coalesce(provider, '') <> 'starknet_direct';

drop policy if exists app_business_read on ops.deposits;
create policy app_business_read on ops.deposits for select to obiba_app
  using (business_id is not null and ops.business_can(business_id, ops.current_uid(), 'business.view'));

drop policy if exists app_business_update on ops.deposits;
create policy app_business_update on ops.deposits for update to obiba_app
  using (business_id is not null and ops.business_can(business_id, ops.current_uid(), 'treasury.manage'))
  with check (business_id is not null and ops.business_can(business_id, ops.current_uid(), 'treasury.manage'));

drop policy if exists app_business_read on ops.treasury_deposits;
create policy app_business_read on ops.treasury_deposits for select to obiba_app
  using (ops.business_can(business_id, ops.current_uid(), 'business.view'));

drop policy if exists app_business_read on ops.network_treasury_deposits;
create policy app_business_read on ops.network_treasury_deposits for select to obiba_app
  using (ops.business_can(business_id, ops.current_uid(), 'business.view'));

drop policy if exists app_business_read on ops.network_draws;
create policy app_business_read on ops.network_draws for select to obiba_app
  using (business_id is not null and ops.business_can(business_id, ops.current_uid(), 'business.view'));

drop policy if exists app_add on starknet.savings_returns;
drop policy if exists app_own on starknet.savings_add_intents;
drop policy if exists app_own on starknet.receive_choices;
drop index if exists starknet.starknet_accounts_business_uniq;
alter table starknet.accounts
  alter column business_id type text using business_id::text,
  add constraint starknet_accounts_business_fk foreign key (business_id) references ops.businesses(business_id);
create unique index starknet_accounts_business_uniq
  on starknet.accounts(business_id, asset_contract)
  where account_class = 'BUSINESS' and status <> 'ARCHIVED';
create policy app_add on starknet.savings_returns for insert to obiba_app with check (
  owner_uid = ops.current_uid() and state = 'AUTHORIZED' and deposit_id is null and operation_id is null
  and (requested_for is null or starknet.savings_return_fits(requested_for, account_id, wallet_address, units))
  and exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()
    and a.account_class = 'PERSONAL' and a.business_id is null));
create policy app_own on starknet.savings_add_intents to obiba_app using (owner_uid = ops.current_uid()) with check (
  owner_uid = ops.current_uid()
  and exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()
    and a.account_class = 'PERSONAL' and a.business_id is null));
create policy app_own on starknet.receive_choices to obiba_app using (owner_uid = ops.current_uid()) with check (
  owner_uid = ops.current_uid()
  and exists (select 1 from starknet.accounts a where a.id = account_id and a.owner_uid = ops.current_uid()
    and a.account_class = 'PERSONAL' and a.business_id is null));

create or replace function ops.credit_verified_starknet_business_deposit(
  p_deposit_id uuid, p_tx_hash text, p_settled_amount numeric, p_block bigint, p_recipient text, p_token text, p_sender text
)
returns table (credited boolean, duplicate boolean, review_required boolean, credited_amount numeric, journal_op_ref text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_dep ops.deposits;
  v_hash text;
  v_recipient text;
  v_sender text;
  v_op_ref text;
  v_net text;
  v_journal bigint;
  v_expected numeric;
begin
  if p_tx_hash is null or lower(trim(p_tx_hash)) !~ '^0x[0-9a-f]{1,64}$' then
    raise exception 'invalid_tx_hash' using errcode = 'check_violation';
  end if;
  if p_sender is null or lower(trim(p_sender)) !~ '^0x[0-9a-f]{1,64}$' then
    raise exception 'invalid_sender' using errcode = 'check_violation';
  end if;
  if p_recipient is null or lower(trim(p_recipient)) !~ '^0x[0-9a-f]{1,64}$' then
    raise exception 'invalid_recipient' using errcode = 'check_violation';
  end if;
  if p_settled_amount is null or p_settled_amount <= 0 or p_settled_amount <> trunc(p_settled_amount) then
    raise exception 'invalid_settled_amount' using errcode = 'check_violation';
  end if;
  v_hash := ops.canonical_chain_tx_hash('starknet', p_tx_hash);
  v_recipient := ops.canonical_chain_tx_hash('starknet', p_recipient);
  v_sender := ops.canonical_chain_tx_hash('starknet', p_sender);

  select * into v_dep from ops.deposits d where d.id = p_deposit_id for update;
  if v_dep.id is null or v_dep.business_id is null or coalesce(v_dep.provider, '') <> 'starknet_direct' then
    raise exception 'deposit_not_found' using errcode = 'no_data_found';
  end if;
  if v_dep.status = 'CREDITED' then
    return query select false, true, false, coalesce(v_dep.actual_credited_amount, 0::numeric),
      (select s.journal_op_ref from ops.deposit_settlements s where s.deposit_id = p_deposit_id);
    return;
  end if;
  if v_dep.status not in ('AWAITING_DEPOSIT', 'DETECTED', 'VERIFYING_SETTLEMENT')
     and not (v_dep.claim_mode = 'EXACT_AMOUNT' and v_dep.status = 'EXPIRED' and v_dep.created_at > now() - interval '7 days') then
    raise exception 'deposit_not_creditable' using errcode = 'check_violation';
  end if;
  if v_dep.destination_chain <> 'starknet'
     or v_recipient is distinct from ops.canonical_chain_tx_hash('starknet', coalesce(v_dep.destination_address, v_dep.deposit_address, '')) then
    raise exception 'destination_mismatch' using errcode = 'check_violation';
  end if;
  if v_dep.claim_mode = 'SIGNED' and (v_dep.source_address is null or v_sender is distinct from ops.canonical_chain_tx_hash('starknet', v_dep.source_address)) then
    raise exception 'sender_mismatch' using errcode = 'check_violation';
  end if;
  if exists (select 1 from starknet.accounts a where ops.canonical_chain_tx_hash('starknet', a.smart_account_address) = v_sender) then
    raise exception 'sender_is_obiba_account' using errcode = 'check_violation';
  end if;
  if not exists (select 1 from ops.starknet_funder_status f where f.id = 1
                  and ops.canonical_chain_tx_hash('starknet', f.account) = v_recipient
                  and ops.canonical_chain_tx_hash('starknet', regexp_replace(f.usdc_contract, '^USDC:', '')) = ops.canonical_chain_tx_hash('starknet', p_token)) then
    raise exception 'not_obiba_custody' using errcode = 'check_violation';
  end if;
  if v_dep.claim_mode = 'SIGNED' and (v_dep.sender_claim_signature is null or cardinality(v_dep.sender_claim_signature) = 0) then
    raise exception 'missing_sender_signature' using errcode = 'check_violation';
  end if;
  if v_dep.opened_block_height is null or p_block is null or p_block <= v_dep.opened_block_height then
    raise exception 'transfer_predates_deposit' using errcode = 'check_violation';
  end if;
  if exists (
    select 1 from starknet.operations o
     where o.tx_hash is not null and ops.canonical_chain_tx_hash('starknet', o.tx_hash) = v_hash
  ) or exists (
    select 1 from ops.network_draws n
     where n.tx_hash is not null and ops.canonical_chain_tx_hash('starknet', n.tx_hash) = v_hash
  ) then
    raise exception 'chain_tx_already_claimed' using errcode = 'unique_violation';
  end if;

  v_expected := coalesce(v_dep.expected_amount_out, v_dep.min_amount_out);
  v_net := coalesce(v_dep.destination_network, 'starknet-sepolia');
  if v_dep.claim_mode = 'EXACT_AMOUNT' and p_settled_amount <> v_expected then
    raise exception 'amount_mismatch' using errcode = 'check_violation';
  end if;

  perform ops.claim_chain_tx('starknet', v_hash, 'deposit', p_deposit_id::text);

  if p_settled_amount <> v_expected then
    update ops.deposits
       set status = 'REVIEW_REQUIRED',
           destination_tx_hash = v_hash,
           actual_settled_amount = p_settled_amount,
           updated_at = now()
     where id = p_deposit_id;
    insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
    values (p_deposit_id, v_dep.uid, v_dep.status, 'REVIEW_REQUIRED', 'destination_adapter', v_hash,
            jsonb_build_object(
              'reason', case when p_settled_amount < v_expected then 'underpaid_amount_mismatch' else 'overpaid_amount_mismatch' end,
              'expected_units', v_expected::text,
              'settled_units', p_settled_amount::text,
              'sender', v_sender,
              'business_id', v_dep.business_id
            ));
    return query select false, false, true, 0::numeric, null::text;
    return;
  end if;

  if exists (select 1 from ops.deposit_settlements s where s.destination_network = v_net and s.receipt_id = v_hash and s.log_index = 0) then
    raise exception 'settlement_evidence_already_used' using errcode = 'unique_violation';
  end if;

  v_op_ref := 'starknet_treasury_dep:' || v_hash || ':0';
  v_journal := ledger.post_journal_internal(
    'REAL',
    v_op_ref,
    'TREASURY_DEPOSIT',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_settlement', 'USDC'), 'amount', (-v_expected)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'treasury_deposit:' || v_dep.business_id, 'USDC'), 'amount', v_expected::text, 'currency', 'USDC')
    ),
    jsonb_build_object('deposit_id', p_deposit_id::text, 'business_id', v_dep.business_id, 'tx_hash', v_hash,
                       'sender', v_sender, 'destination_network', v_net, 'recipient', v_recipient, 'settled_units', v_expected::text)
  );
  insert into ops.treasury_deposits(deposit_id, business_id, uid, units, tx_hash, state, credit_journal_id)
  values (p_deposit_id, v_dep.business_id, v_dep.uid, v_expected, v_hash, 'PENDING', v_journal);
  insert into ops.deposit_settlements(deposit_id, uid, provider_ref, destination_network, destination_asset, destination_token,
    recipient, amount, tx_hash, receipt_id, log_index, block_height, journal_op_ref)
  values (p_deposit_id, v_dep.uid, v_dep.correlation_id, v_net, coalesce(v_dep.destination_asset, 'USDC:' || coalesce(p_token, '')), coalesce(p_token, 'USDC'),
    v_recipient, v_expected, v_hash, v_hash, 0, p_block, v_op_ref);
  update ops.deposits
     set status = 'CREDITED', orchestration_state = 'LEDGER_CREDITED', destination_tx_hash = v_hash,
         actual_settled_amount = v_expected, actual_credited_amount = v_expected,
         credited_event = jsonb_build_object('receipt_id', v_hash, 'log_index', 0, 'token', coalesce(p_token, 'USDC'), 'amount', v_expected::text,
                                             'ledger_amount', v_expected::text, 'network', v_net, 'business_id', v_dep.business_id, 'sender', v_sender),
         updated_at = now()
   where id = p_deposit_id;
  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
  values (p_deposit_id, v_dep.uid, v_dep.status, 'CREDITED', 'destination_adapter', v_hash,
          jsonb_build_object('destination_network', v_net, 'business_id', v_dep.business_id, 'credited_units', v_expected::text, 'sender', v_sender));
  return query select true, false, false, v_expected, v_op_ref;
end $$;

create or replace function ops.fail_starknet_business_deposit(
  p_deposit_id uuid, p_tx_hash text, p_reason text
)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_dep ops.deposits;
begin
  select * into v_dep from ops.deposits d where d.id = p_deposit_id for update;
  if v_dep.id is null or coalesce(v_dep.provider, '') <> 'starknet_direct' or v_dep.status = 'CREDITED' then
    return;
  end if;
  update ops.deposits
     set status = 'FAILED',
         destination_tx_hash = coalesce(ops.canonical_chain_tx_hash('starknet', p_tx_hash), destination_tx_hash),
         updated_at = now()
   where id = p_deposit_id and status <> 'CREDITED';
  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
  values (p_deposit_id, v_dep.uid, v_dep.status, 'FAILED', 'destination_adapter', p_tx_hash,
          jsonb_build_object('reason', p_reason, 'business_id', v_dep.business_id));
end $$;

create or replace function ops.review_starknet_business_deposit(
  p_deposit_id uuid, p_tx_hash text, p_settled_amount numeric, p_reason text
)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_dep ops.deposits;
begin
  select * into v_dep from ops.deposits d where d.id = p_deposit_id for update;
  if v_dep.id is null or coalesce(v_dep.provider, '') <> 'starknet_direct' or v_dep.status = 'CREDITED' then
    return;
  end if;
  update ops.deposits
     set status = 'REVIEW_REQUIRED',
         destination_tx_hash = coalesce(ops.canonical_chain_tx_hash('starknet', p_tx_hash), destination_tx_hash),
         actual_settled_amount = coalesce(p_settled_amount, actual_settled_amount),
         updated_at = now()
   where id = p_deposit_id and status <> 'CREDITED';
  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference, details)
  values (p_deposit_id, v_dep.uid, v_dep.status, 'REVIEW_REQUIRED', 'destination_adapter', p_tx_hash,
          jsonb_build_object('reason', p_reason, 'settled_units', coalesce(p_settled_amount::text, '0'), 'business_id', v_dep.business_id));
end $$;

create or replace function ops.incoming_business_starknet_deposits(p_business_id text, p_limit integer)
returns table(
  id text,
  status text,
  failure_code text,
  amount_units text,
  tx_hash text,
  detected_at timestamptz,
  completed_at timestamptz
)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
begin
  if v_me is null or not ops.business_can(p_business_id, v_me, 'business.view') then
    return;
  end if;
  return query
    select * from (
      select
        'dep:' || d.id::text as id,
        case
          when d.status = 'CREDITED' and exists (select 1 from ops.treasury_deposits t where t.deposit_id = d.id and t.state = 'PENDING') then 'PENDING'
          when d.status = 'CREDITED' then 'COMPLETED'
          when d.status in ('FAILED', 'EXPIRED', 'REFUNDED', 'INCOMPLETE', 'REVIEW_REQUIRED') then 'FAILED'
          else 'PENDING'
        end as status,
        case when d.status in ('FAILED', 'EXPIRED', 'REFUNDED', 'INCOMPLETE', 'REVIEW_REQUIRED') then d.status else null end as failure_code,
        coalesce(d.actual_credited_amount::text, d.amount_in) as amount_units,
        coalesce(d.destination_tx_hash, '') as tx_hash,
        coalesce((select min(e.at) from ops.deposit_events e where e.deposit_id = d.id and e.to_status <> 'AWAITING_DEPOSIT'), d.created_at) as detected_at,
        case when d.status = 'CREDITED' then d.updated_at else null end as completed_at
      from ops.deposits d
      where d.business_id = p_business_id and d.destination_chain = 'starknet'
        and (d.status <> 'AWAITING_DEPOSIT' or d.destination_tx_hash is not null)
      union all
      select
        'draw:' || n.draw_id::text as id,
        case
          when n.state = 'CONFIRMED' and exists (select 1 from ops.network_treasury_deposits t where t.draw_id = n.draw_id and t.state = 'PENDING') then 'PENDING'
          when n.state = 'CONFIRMED' then 'COMPLETED'
          when n.state = 'FAILED' then 'FAILED'
          else 'PENDING'
        end as status,
        n.failure_code,
        n.credit_units::text as amount_units,
        coalesce(n.tx_hash, '') as tx_hash,
        n.created_at as detected_at,
        n.settled_at as completed_at
      from ops.network_draws n
      where n.business_id = p_business_id
    ) rows
    order by rows.detected_at desc
    limit greatest(1, least(coalesce(p_limit, 20), 50));
end $$;

create or replace function ops.business_member_uids(p_business_id text)
returns table(uid text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
begin
  if v_me is null or not ops.business_can(p_business_id, v_me, 'business.view') then
    raise exception 'BUSINESS_FORBIDDEN' using errcode = 'insufficient_privilege';
  end if;
  return query
    select b.owner_uid as uid from ops.businesses b where b.business_id = p_business_id
    union
    select m.uid from ops.business_members m where m.business_id = p_business_id;
end $$;

create or replace function ops.worker_business_member_uids(p_business_id text)
returns table(uid text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select b.owner_uid as uid from ops.businesses b where b.business_id = p_business_id
  union
  select m.uid from ops.business_members m where m.business_id = p_business_id;
$$;

alter table ops.payroll_payouts
  add column if not exists refunded_units numeric(39, 0) check (refunded_units is null or refunded_units >= 0);

create table if not exists ops.treasury_external_payouts (
  transfer_id uuid primary key,
  business_id text not null references ops.businesses(business_id),
  units numeric(39, 0) not null check (units > 0 and units <= 1000000000000000),
  max_fee_units numeric(39, 0) not null default 0 check (max_fee_units >= 0),
  actual_fee_units numeric(39, 0) check (actual_fee_units is null or actual_fee_units >= 0),
  refunded_units numeric(39, 0) check (refunded_units is null or refunded_units >= 0),
  execution_route text not null check (execution_route in ('direct', 'starknet_direct', 'intents')),
  destination text not null check (length(destination) between 2 and 200),
  network text not null check (ops.is_valid_payout_network(network)),
  status text not null check (status in ('SENDING', 'COMPLETED', 'FAILED')),
  tx_hash text,
  failure text,
  escrow_journal_id bigint not null references ledger.journals(id),
  settle_journal_id bigint references ledger.journals(id),
  fee_refund_journal_id bigint references ledger.journals(id),
  refund_journal_id bigint references ledger.journals(id),
  withdrawal_id uuid not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists treasury_external_payouts_by_business on ops.treasury_external_payouts(business_id, created_at desc);
alter table ops.treasury_external_payouts enable row level security;
drop policy if exists app_business_read on ops.treasury_external_payouts;
create policy app_business_read on ops.treasury_external_payouts for select to obiba_app
  using (ops.business_can(business_id, ops.current_uid(), 'business.view'));
drop policy if exists ops_read on ops.treasury_external_payouts;
create policy ops_read on ops.treasury_external_payouts for select to obiba_ops using (true);
grant select on ops.treasury_external_payouts to obiba_app, obiba_ops;

alter table ops.personal_withdrawals
  add column if not exists treasury_transfer_id uuid references ops.treasury_external_payouts(transfer_id);

create unique index if not exists personal_withdrawals_treasury_transfer_uniq
  on ops.personal_withdrawals(treasury_transfer_id) where treasury_transfer_id is not null;

alter table ops.personal_withdrawals
  drop constraint if exists personal_withdrawals_owner,
  add constraint personal_withdrawals_owner check (
    (payroll_payout_id is null and treasury_transfer_id is null) = (uid is not null and source_account_id is not null)
  ),
  drop constraint if exists personal_withdrawals_dest_valid,
  add constraint personal_withdrawals_dest_valid check (
    (route = 'direct' and destination ~ '^G[A-Z2-7]{55}$')
    or (route = 'starknet_direct' and destination ~ '^0x[0-9a-f]{64}$' and destination <> '0x0000000000000000000000000000000000000000000000000000000000000000')
    or (route = 'intents' and (
      (quote_pending = false and destination ~ '^G[A-Z2-7]{55}$' and target is not null and memo_id is not null and memo is null)
      or (quote_pending = true and (payroll_payout_id is not null or treasury_transfer_id is not null or order_id is not null) and target is not null and memo is null and ops.is_valid_payout_destination(network, destination))
    ))
  ),
  drop constraint if exists personal_withdrawals_single_owner,
  add constraint personal_withdrawals_single_owner check (
    ((payroll_payout_id is not null)::int + (treasury_transfer_id is not null)::int + (order_id is not null)::int) <= 1
  );

create or replace function ops.treasury_external_refund(p_payout ops.treasury_external_payouts, p_status text, p_reason text)
returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_journal bigint;
  v_total numeric := p_payout.units + coalesce(p_payout.max_fee_units, 0);
begin
  v_journal := ledger.post_journal_internal(
    'REAL',
    'treasury_ext_refund:' || p_payout.transfer_id,
    'TREASURY_EXTERNAL_REFUND',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_total)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || p_payout.business_id, 'USDC'), 'amount', v_total::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', p_payout.business_id, 'transfer_id', p_payout.transfer_id::text, 'reason', p_reason)
  );
  update ops.treasury_external_payouts
     set status = p_status, failure = p_reason, refunded_units = v_total, refund_journal_id = v_journal, updated_at = now()
   where transfer_id = p_payout.transfer_id;
  return v_journal;
end $$;

create or replace function ops.payroll_refund(p_payout ops.payroll_payouts, p_status text, p_reason text)
returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_journal bigint;
  v_total numeric := p_payout.units + coalesce(p_payout.max_fee_units, 0);
begin
  v_journal := ledger.post_journal_internal(
    'REAL',
    'payroll_refund:' || p_payout.payout_id,
    'PAYROLL_REFUND',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_total)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || p_payout.business_id, 'USDC'), 'amount', v_total::text, 'currency', 'USDC')
    ),
    jsonb_build_object('business_id', p_payout.business_id, 'payout_id', p_payout.payout_id::text, 'run_id', p_payout.run_id::text, 'reason', p_reason)
  );
  update ops.payroll_payouts
     set status = p_status, failure = p_reason, refunded_units = v_total, refund_journal_id = v_journal, shield_next_at = null, updated_at = now()
   where payout_id = p_payout.payout_id;
  return v_journal;
end $$;

create or replace function bridge.open_treasury_external_payout(
  p_transfer_id uuid,
  p_business_id text,
  p_units numeric,
  p_destination text,
  p_network text,
  p_max_fee_units numeric default 0
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_biz ops.businesses;
  v_prior ops.treasury_external_payouts;
  v_funded bigint;
  v_sales bigint;
  v_funded_bal numeric;
  v_sales_bal numeric;
  v_from_funded numeric;
  v_from_sales numeric;
  v_lines jsonb;
  v_journal bigint;
  v_room record;
  v_exec_route text;
  v_fee_buf numeric := greatest(coalesce(p_max_fee_units, 0), 0);
  v_total_reserve numeric;
  v_dest text := p_destination;
begin
  if p_network in ('starknet-sepolia', 'starknet') and v_dest is not null then
    v_dest := lower(v_dest);
  end if;
  if p_transfer_id is null or p_units is null or p_units <= 0 or p_units <> trunc(p_units) or p_units > 1000000000000000
     or v_fee_buf <> trunc(v_fee_buf) or v_fee_buf > p_units
     or v_dest is null or p_network is null or not ops.is_valid_payout_network(p_network)
     or not ops.is_valid_payout_destination(p_network, v_dest) then
    return 'INVALID';
  end if;
  select * into v_biz from ops.businesses b where b.business_id = p_business_id;
  if v_biz.business_id is null then return 'BUSINESS_NOT_FOUND'; end if;

  v_exec_route := case
    when p_network in ('stellar-testnet', 'stellar-mainnet') then 'direct'
    when p_network in ('starknet-sepolia', 'starknet') then 'starknet_direct'
    else 'intents'
  end;
  if v_exec_route <> 'intents' then
    v_fee_buf := 0;
  end if;
  v_total_reserve := p_units + v_fee_buf;

  perform pg_advisory_xact_lock(hashtextextended('treasury_payout:' || p_business_id, 0));
  select * into v_prior from ops.treasury_external_payouts x where x.transfer_id = p_transfer_id;
  if v_prior.transfer_id is not null then
    if v_prior.business_id = p_business_id and v_prior.units = p_units and v_prior.destination = v_dest and v_prior.network = p_network then
      return 'OK';
    end if;
    return 'CONFLICT';
  end if;

  if v_exec_route = 'starknet_direct' then
    select * into v_room from ops.starknet_withdrawal_room();
  else
    select * into v_room from ops.stellar_withdrawal_room(v_exec_route);
  end if;
  if not v_room.enabled or v_total_reserve > v_room.daily_left::numeric or v_total_reserve > v_room.liquidity_left::numeric then
    return 'RAIL_BUSY';
  end if;

  v_funded := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || p_business_id, 'USDC');
  v_sales := ledger.ensure_account('REAL', 'TREASURY', 'business_treasury:' || p_business_id, 'USDC');
  select b.posted - b.held into v_funded_bal from ledger.balances b where b.account_id = v_funded for update;
  select b.posted - b.held into v_sales_bal from ledger.balances b where b.account_id = v_sales for update;
  v_funded_bal := greatest(coalesce(v_funded_bal, 0), 0);
  v_sales_bal := greatest(coalesce(v_sales_bal, 0), 0);
  if v_funded_bal + v_sales_bal < v_total_reserve then return 'INSUFFICIENT_BACKING'; end if;
  v_from_funded := least(v_funded_bal, v_total_reserve);
  v_from_sales := v_total_reserve - v_from_funded;

  v_lines := jsonb_build_array(
    jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', v_total_reserve::text, 'currency', 'USDC')
  );
  if v_from_funded > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_funded, 'amount', (-v_from_funded)::text, 'currency', 'USDC'));
  end if;
  if v_from_sales > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_sales, 'amount', (-v_from_sales)::text, 'currency', 'USDC'));
  end if;
  v_journal := ledger.post_journal_internal(
    'REAL',
    'treasury_ext_payout:' || p_transfer_id,
    'TREASURY_EXTERNAL_ESCROW',
    v_lines,
    jsonb_build_object('business_id', p_business_id, 'transfer_id', p_transfer_id::text,
                       'counterparty_label', left(v_biz.name, 48) || ' Treasury', 'source', 'BUSINESS_TREASURY',
                       'network', p_network, 'max_fee_units', v_fee_buf::text)
  );

  insert into ops.treasury_external_payouts(
    transfer_id, business_id, units, max_fee_units, execution_route, destination, network, status, escrow_journal_id, withdrawal_id
  ) values (
    p_transfer_id, p_business_id, p_units, v_fee_buf, v_exec_route, v_dest, p_network, 'SENDING', v_journal, p_transfer_id
  );

  if v_exec_route = 'intents' then
    insert into ops.personal_withdrawals(
      withdrawal_id, client_ref, uid, source_account_id, destination, route, amount, max_fee_units, network, state, hold_ref, treasury_transfer_id, quote_pending, target
    ) values (
      p_transfer_id, 'trext-' || replace(p_transfer_id::text, '-', ''), null, null, v_dest, 'intents', p_units, v_fee_buf, p_network, 'QUEUED',
      'treasury_ext:' || p_transfer_id, p_transfer_id, true,
      jsonb_build_object('network', p_network, 'recipient', v_dest, 'exactSalaryUnits', p_units::text, 'maxFeeUnits', v_fee_buf::text, 'symbol', 'USDC', 'decimals', 6)
    );
  else
    insert into ops.personal_withdrawals(
      withdrawal_id, client_ref, uid, source_account_id, destination, route, amount, max_fee_units, network, state, hold_ref, treasury_transfer_id, quote_pending
    ) values (
      p_transfer_id, 'trext-' || replace(p_transfer_id::text, '-', ''), null, null, v_dest, v_exec_route, p_units, 0, p_network, 'QUEUED',
      'treasury_ext:' || p_transfer_id, p_transfer_id, false
    );
  end if;
  return 'OK';
end $$;

create or replace function bridge.treasury_external_payout_status(p_transfer_id uuid)
returns table(
  status text,
  execution_route text,
  tx_hash text,
  failure text,
  withdrawal_state text,
  max_fee_units text,
  actual_fee_units text,
  refunded_units text
)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select
    p.status,
    p.execution_route,
    coalesce(p.tx_hash, w.destination_tx, w.tx_hash),
    p.failure,
    w.state,
    coalesce(p.max_fee_units, 0)::text,
    p.actual_fee_units::text,
    p.refunded_units::text
  from ops.treasury_external_payouts p
  left join ops.personal_withdrawals w on w.withdrawal_id = p.withdrawal_id
  where p.transfer_id = p_transfer_id;
$$;

create or replace function ops.payroll_intents_quotes_due(p_limit integer)
returns setof ops.personal_withdrawals
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from ops.personal_withdrawals
   where route = 'intents' and quote_pending = true and state = 'QUEUED'
     and (payroll_payout_id is not null or treasury_transfer_id is not null)
   order by created_at asc
   limit greatest(1, least(coalesce(p_limit, 20), 100));
$$;

create or replace function ops.attach_payroll_intents_quote(
  p_withdrawal_id uuid,
  p_deposit_address text,
  p_memo_id text,
  p_input_units numeric,
  p_target jsonb
)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_p ops.payroll_payouts;
  v_t ops.treasury_external_payouts;
  v_max_total numeric;
  v_fee numeric;
begin
  if p_deposit_address is null or p_deposit_address !~ '^G[A-Z2-7]{55}$'
     or p_memo_id is null or p_memo_id !~ '^[0-9]{1,20}$'
     or p_input_units is null or p_input_units <= 0 or p_input_units <> trunc(p_input_units)
     or p_target is null then
    return 'INVALID';
  end if;
  select * into v_row from ops.personal_withdrawals where withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null or (v_row.payroll_payout_id is null and v_row.treasury_transfer_id is null) then
    return 'NOT_FOUND';
  end if;
  if not v_row.quote_pending or v_row.state <> 'QUEUED' or v_row.route <> 'intents' then return 'CONFLICT'; end if;

  if v_row.payroll_payout_id is not null then
    select * into v_p from ops.payroll_payouts where payout_id = v_row.payroll_payout_id for update;
    if v_p.payout_id is null or v_p.status <> 'SENDING' then return 'CONFLICT'; end if;
    v_max_total := v_p.units + coalesce(v_p.max_fee_units, 0);
    if p_input_units > v_max_total then return 'FEE_EXCEEDED'; end if;
    v_fee := greatest(p_input_units - v_p.units, 0);
    update ops.personal_withdrawals
       set destination = p_deposit_address, memo_id = p_memo_id, amount = p_input_units, target = p_target, quote_pending = false, updated_at = now()
     where withdrawal_id = p_withdrawal_id;
    update ops.payroll_payouts set actual_fee_units = v_fee, updated_at = now() where payout_id = v_p.payout_id;
    return 'OK';
  end if;

  select * into v_t from ops.treasury_external_payouts where transfer_id = v_row.treasury_transfer_id for update;
  if v_t.transfer_id is null or v_t.status <> 'SENDING' then return 'CONFLICT'; end if;
  v_max_total := v_t.units + coalesce(v_t.max_fee_units, 0);
  if p_input_units > v_max_total then return 'FEE_EXCEEDED'; end if;
  v_fee := greatest(p_input_units - v_t.units, 0);
  update ops.personal_withdrawals
     set destination = p_deposit_address, memo_id = p_memo_id, amount = p_input_units, target = p_target, quote_pending = false, updated_at = now()
   where withdrawal_id = p_withdrawal_id;
  update ops.treasury_external_payouts set actual_fee_units = v_fee, updated_at = now() where transfer_id = v_t.transfer_id;
  return 'OK';
end $$;

create or replace function ops.complete_starknet_withdrawal(p_withdrawal_id uuid, p_tx_hash text, p_block_number bigint)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_src identity.personal_accounts;
  v_journal bigint;
  v_hash text := lower(p_tx_hash);
begin
  select * into v_row from ops.personal_withdrawals where withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null or v_row.route <> 'starknet_direct' then return 'NOT_FOUND'; end if;
  if v_row.state = 'COMPLETED' then
    return case when v_row.tx_hash = v_hash then 'OK' else 'MISMATCH' end;
  end if;
  if v_row.state not in ('SUBMITTED', 'REVIEW') or v_row.tx_hash is distinct from v_hash then return 'MISMATCH'; end if;

  if v_row.payroll_payout_id is not null then
    v_journal := ledger.post_journal_internal(
      'REAL', 'starknet_wd:' || p_withdrawal_id, 'STARKNET_WITHDRAWAL',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
      ),
      jsonb_build_object('transfer_id', p_withdrawal_id::text, 'payout_id', v_row.payroll_payout_id::text, 'tx_hash', v_hash, 'network', v_row.network)
    );
    update ops.personal_withdrawals
       set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_block_number, destination_tx = v_hash, completed_at = now(), updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    update ops.payroll_payouts
       set status = 'COMPLETED', settle_journal_id = v_journal, tx_hash = v_hash, completed_at = now(), updated_at = now()
     where payout_id = v_row.payroll_payout_id and status = 'SENDING';
    return 'OK';
  end if;

  if v_row.treasury_transfer_id is not null then
    v_journal := ledger.post_journal_internal(
      'REAL', 'starknet_wd:' || p_withdrawal_id, 'STARKNET_WITHDRAWAL',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
      ),
      jsonb_build_object('transfer_id', p_withdrawal_id::text, 'treasury_transfer_id', v_row.treasury_transfer_id::text, 'tx_hash', v_hash, 'network', v_row.network)
    );
    update ops.personal_withdrawals
       set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_block_number, destination_tx = v_hash, completed_at = now(), updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    update ops.treasury_external_payouts
       set status = 'COMPLETED', settle_journal_id = v_journal, tx_hash = v_hash, completed_at = now(), updated_at = now()
     where transfer_id = v_row.treasury_transfer_id and status = 'SENDING';
    return 'OK';
  end if;

  select * into v_src from identity.personal_accounts pa where pa.id = v_row.source_account_id;
  perform ledger.close_hold(v_row.hold_ref, 'CAPTURED');
  v_journal := ledger.post_journal_internal(
    'REAL', 'starknet_wd:' || p_withdrawal_id, 'STARKNET_WITHDRAWAL',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'starknet_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
    ),
    jsonb_build_object('transfer_id', p_withdrawal_id::text, 'tx_hash', v_hash,
      'counterparty_label', 'Starknet ' || left(v_row.destination, 6) || '…' || right(v_row.destination, 4),
      'network', v_row.network)
  );
  update ops.personal_withdrawals
     set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_block_number, destination_tx = v_hash, completed_at = now(), updated_at = now(), failure = null
   where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_COMPLETED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':COMPLETED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', case when v_row.network = 'starknet' then 'Starknet' else 'Starknet Sepolia' end,
      'recipient', v_row.destination, 'received', trim_scale(v_row.amount / 1000000)::text,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

create or replace function ops.complete_stellar_withdrawal(p_withdrawal_id uuid, p_tx_hash text, p_ledger bigint, p_fee_stroops numeric)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_src identity.personal_accounts;
  v_p ops.payroll_payouts;
  v_t ops.treasury_external_payouts;
  v_journal bigint;
  v_unused numeric := 0;
  v_fee_refund_journal bigint := null;
begin
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state in ('COMPLETED', 'ROUTING') or (v_row.state = 'REVIEW' and v_row.journal_id is not null) then
    return case when v_row.tx_hash = p_tx_hash then 'OK' else 'MISMATCH' end;
  end if;
  if v_row.state not in ('SIGNED', 'SUBMITTED', 'REVIEW') or v_row.tx_hash is distinct from p_tx_hash then return 'MISMATCH'; end if;

  if v_row.payroll_payout_id is not null then
    select * into v_p from ops.payroll_payouts where payout_id = v_row.payroll_payout_id for update;
    v_journal := ledger.post_journal_internal(
      'REAL', 'stellar_wd:' || p_withdrawal_id, 'STELLAR_WITHDRAWAL',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
      ),
      jsonb_build_object('transfer_id', p_withdrawal_id::text, 'payout_id', v_row.payroll_payout_id::text, 'tx_hash', p_tx_hash,
        'network', v_row.network, 'fee_stroops', coalesce(p_fee_stroops, 0)::text)
    );
    v_unused := greatest((v_p.units + coalesce(v_p.max_fee_units, 0)) - v_row.amount, 0);
    if v_unused > 0 then
      v_fee_refund_journal := ledger.post_journal_internal(
        'REAL', 'payroll_fee_refund:' || v_p.payout_id, 'PAYROLL_FEE_REFUND',
        jsonb_build_array(
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_unused)::text, 'currency', 'USDC'),
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || v_p.business_id, 'USDC'), 'amount', v_unused::text, 'currency', 'USDC')
        ),
        jsonb_build_object('business_id', v_p.business_id, 'payout_id', v_p.payout_id::text, 'run_id', v_p.run_id::text, 'unused_fee_units', v_unused::text)
      );
    end if;
    if v_row.route = 'intents' then
      update ops.personal_withdrawals
         set state = 'ROUTING', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, updated_at = now(), failure = null
       where withdrawal_id = p_withdrawal_id;
      update ops.payroll_payouts
         set settle_journal_id = v_journal, fee_refund_journal_id = coalesce(v_fee_refund_journal, fee_refund_journal_id), tx_hash = p_tx_hash, updated_at = now()
       where payout_id = v_row.payroll_payout_id and status = 'SENDING';
      return 'OK';
    end if;
    update ops.personal_withdrawals
       set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, completed_at = now(), updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    update ops.payroll_payouts
       set status = 'COMPLETED', settle_journal_id = v_journal, fee_refund_journal_id = coalesce(v_fee_refund_journal, fee_refund_journal_id), tx_hash = p_tx_hash, completed_at = now(), updated_at = now()
     where payout_id = v_row.payroll_payout_id and status = 'SENDING';
    return 'OK';
  end if;

  if v_row.treasury_transfer_id is not null then
    select * into v_t from ops.treasury_external_payouts where transfer_id = v_row.treasury_transfer_id for update;
    v_journal := ledger.post_journal_internal(
      'REAL', 'stellar_wd:' || p_withdrawal_id, 'STELLAR_WITHDRAWAL',
      jsonb_build_array(
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
      ),
      jsonb_build_object('transfer_id', p_withdrawal_id::text, 'treasury_transfer_id', v_row.treasury_transfer_id::text, 'tx_hash', p_tx_hash,
        'network', v_row.network, 'fee_stroops', coalesce(p_fee_stroops, 0)::text)
    );
    v_unused := greatest((v_t.units + coalesce(v_t.max_fee_units, 0)) - v_row.amount, 0);
    if v_unused > 0 then
      v_fee_refund_journal := ledger.post_journal_internal(
        'REAL', 'treasury_ext_fee_refund:' || v_t.transfer_id, 'TREASURY_EXTERNAL_FEE_REFUND',
        jsonb_build_array(
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_unused)::text, 'currency', 'USDC'),
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || v_t.business_id, 'USDC'), 'amount', v_unused::text, 'currency', 'USDC')
        ),
        jsonb_build_object('business_id', v_t.business_id, 'transfer_id', v_t.transfer_id::text, 'unused_fee_units', v_unused::text)
      );
    end if;
    if v_row.route = 'intents' then
      update ops.personal_withdrawals
         set state = 'ROUTING', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, updated_at = now(), failure = null
       where withdrawal_id = p_withdrawal_id;
      update ops.treasury_external_payouts
         set settle_journal_id = v_journal, fee_refund_journal_id = coalesce(v_fee_refund_journal, fee_refund_journal_id), tx_hash = p_tx_hash, updated_at = now()
       where transfer_id = v_row.treasury_transfer_id and status = 'SENDING';
      return 'OK';
    end if;
    update ops.personal_withdrawals
       set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, completed_at = now(), updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    update ops.treasury_external_payouts
       set status = 'COMPLETED', settle_journal_id = v_journal, fee_refund_journal_id = coalesce(v_fee_refund_journal, fee_refund_journal_id), tx_hash = p_tx_hash, completed_at = now(), updated_at = now()
     where transfer_id = v_row.treasury_transfer_id and status = 'SENDING';
    return 'OK';
  end if;

  select * into v_src from identity.personal_accounts pa where pa.id = v_row.source_account_id;
  perform ledger.close_hold(v_row.hold_ref, 'CAPTURED');
  v_journal := ledger.post_journal_internal(
    'REAL', 'stellar_wd:' || p_withdrawal_id, 'STELLAR_WITHDRAWAL',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'WALLET', v_src.ledger_ref, 'USDC'), 'amount', (-v_row.amount)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', v_row.amount::text, 'currency', 'USDC')
    ),
    jsonb_build_object('transfer_id', p_withdrawal_id::text, 'tx_hash', p_tx_hash,
      'counterparty_label', 'Stellar ' || left(v_row.destination, 4) || '…' || right(v_row.destination, 4),
      'network', v_row.network, 'fee_stroops', coalesce(p_fee_stroops, 0)::text)
  );
  if v_row.route = 'intents' then
    update ops.personal_withdrawals
       set state = 'ROUTING', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, updated_at = now(), failure = null
     where withdrawal_id = p_withdrawal_id;
    return 'OK';
  end if;
  update ops.personal_withdrawals
     set state = 'COMPLETED', journal_id = v_journal, ledger_seq = p_ledger, fee_stroops = p_fee_stroops, completed_at = now(), updated_at = now(), failure = null
   where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_COMPLETED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':COMPLETED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', 'Stellar', 'recipient', v_row.destination, 'received', trim_scale(v_row.amount / 1000000)::text,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

create or replace function ops.fail_stellar_withdrawal(p_withdrawal_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.personal_withdrawals;
  v_p ops.payroll_payouts;
  v_t ops.treasury_external_payouts;
begin
  if p_reason is null or p_reason !~ '^[a-z_]{2,48}$' then raise exception 'invalid reason' using errcode = 'check_violation'; end if;
  select * into v_row from ops.personal_withdrawals w where w.withdrawal_id = p_withdrawal_id for update;
  if v_row.withdrawal_id is null then return 'NOT_FOUND'; end if;
  if v_row.state = 'FAILED' then return 'OK'; end if;
  if v_row.state not in ('QUEUED', 'SIGNED', 'SUBMITTED', 'REVIEW') or v_row.journal_id is not null then return v_row.state; end if;

  if v_row.payroll_payout_id is not null then
    update ops.personal_withdrawals set state = 'FAILED', failure = p_reason, envelope = null, updated_at = now() where withdrawal_id = p_withdrawal_id;
    select * into v_p from ops.payroll_payouts where payout_id = v_row.payroll_payout_id for update;
    if v_p.status = 'SENDING' then perform ops.payroll_refund(v_p, 'FAILED', p_reason); end if;
    return 'OK';
  end if;

  if v_row.treasury_transfer_id is not null then
    update ops.personal_withdrawals set state = 'FAILED', failure = p_reason, envelope = null, updated_at = now() where withdrawal_id = p_withdrawal_id;
    select * into v_t from ops.treasury_external_payouts where transfer_id = v_row.treasury_transfer_id for update;
    if v_t.status = 'SENDING' then perform ops.treasury_external_refund(v_t, 'FAILED', p_reason); end if;
    return 'OK';
  end if;

  perform ledger.close_hold(v_row.hold_ref, 'RELEASED');
  update ops.personal_withdrawals set state = 'FAILED', failure = p_reason, envelope = null, updated_at = now() where withdrawal_id = p_withdrawal_id;
  insert into infra.outbox(topic, payload)
  values ('notify.email', jsonb_build_object('uid', v_row.uid, 'kind', 'WITHDRAWAL_FAILED', 'ref', null,
    'dedupe', 'withdrawal:' || p_withdrawal_id || ':FAILED',
    'data', jsonb_build_object('withdrawalId', p_withdrawal_id, 'units', v_row.amount::text, 'decimals', 6, 'currency', 'USDC',
      'destination', coalesce(left((v_row.target->>'symbol') || ' on ' || (v_row.target->>'networkName'), 60), case when v_row.route = 'starknet_direct' then 'Starknet' else 'Stellar' end), 'recipient', coalesce(v_row.target->>'recipient', v_row.destination), 'received', null, 'refunded', true,
      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  return 'OK';
end $$;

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
  v_t ops.treasury_external_payouts;
  v_refund bigint;
  v_credit numeric;
  v_unused numeric;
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
    v_unused := greatest((v_p.units + coalesce(v_p.max_fee_units, 0)) - v_row.amount, 0);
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
       set status = 'FAILED', failure = 'route_refunded', refunded_units = v_credit + v_unused, refund_journal_id = v_refund, updated_at = now()
     where payout_id = v_p.payout_id and status = 'SENDING';
    return 'OK';
  end if;

  if v_row.treasury_transfer_id is not null then
    select * into v_t from ops.treasury_external_payouts where transfer_id = v_row.treasury_transfer_id for update;
    if p_outcome in ('SUCCESS', 'COMPLETED') then
      update ops.personal_withdrawals
         set state = 'COMPLETED', destination_tx = left(coalesce(p_destination_tx, destination_tx), 200), received = left(p_received, 40), completed_at = now(), updated_at = now(), failure = null
       where withdrawal_id = p_withdrawal_id;
      update ops.treasury_external_payouts
         set status = 'COMPLETED', tx_hash = left(coalesce(p_destination_tx, tx_hash), 200), completed_at = now(), updated_at = now()
       where transfer_id = v_row.treasury_transfer_id and status = 'SENDING';
      return 'OK';
    end if;
    v_credit := least(coalesce(p_refunded_units, v_row.amount), v_row.amount);
    v_unused := greatest((v_t.units + coalesce(v_t.max_fee_units, 0)) - v_row.amount, 0);
    if v_credit > 0 then
      v_refund := ledger.post_journal_internal(
        'REAL', 'stellar_wd_refund:' || p_withdrawal_id, 'TREASURY_EXTERNAL_REFUND',
        jsonb_build_array(
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'stellar_withdrawals', 'USDC'), 'amount', (-v_credit)::text, 'currency', 'USDC'),
          jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || v_t.business_id, 'USDC'), 'amount', v_credit::text, 'currency', 'USDC')
        ),
        jsonb_build_object('business_id', v_t.business_id, 'transfer_id', v_t.transfer_id::text, 'reason', 'route_refunded')
      );
    end if;
    update ops.personal_withdrawals
       set state = 'FAILED', failure = 'refunded', refund_journal_id = v_refund, updated_at = now()
     where withdrawal_id = p_withdrawal_id;
    update ops.treasury_external_payouts
       set status = 'FAILED', failure = 'route_refunded', refunded_units = v_credit + v_unused, refund_journal_id = v_refund, updated_at = now()
     where transfer_id = v_t.transfer_id and status = 'SENDING';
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
  actual_fee_units text,
  refunded_units text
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
    p.actual_fee_units::text,
    p.refunded_units::text
  from ops.payroll_payouts p
  left join ops.personal_withdrawals w on w.withdrawal_id = p.withdrawal_id
  where p.run_id = p_run_id
  order by p.employee_id;
$$;

create or replace function bridge.due_payroll_shields(p_limit integer)
returns table(payout_id uuid, uid text, units text, created bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.payout_id, p.recipient_uid, (p.units * 10)::numeric(39, 0)::text, extract(epoch from p.created_at)::bigint
    from ops.payroll_payouts p
   where p.rail = 'CONFIDENTIAL' and p.status = 'PENDING' and p.shield_claimed_at is null
     and (p.provider_id is null or p.provider_id = 'stellar-confidential')
     and coalesce(p.shield_next_at, '-infinity'::timestamptz) <= now()
   order by p.shield_next_at nulls first, p.created_at
   limit greatest(least(coalesce(p_limit, 20), 100), 1);
$$;

alter table ops.business_privacy_transitions enable row level security;
drop policy if exists app_business_read on ops.business_privacy_transitions;
create policy app_business_read on ops.business_privacy_transitions for select to obiba_app
  using (ops.business_can(business_id, ops.current_uid(), 'business.view'));
drop policy if exists app_business_insert on ops.business_privacy_transitions;
create policy app_business_insert on ops.business_privacy_transitions for insert to obiba_app
  with check (ops.business_can(business_id, ops.current_uid(), 'treasury.manage'));
drop policy if exists app_business_update on ops.business_privacy_transitions;
create policy app_business_update on ops.business_privacy_transitions for update to obiba_app
  using (ops.business_can(business_id, ops.current_uid(), 'treasury.manage'))
  with check (ops.business_can(business_id, ops.current_uid(), 'treasury.manage'));
drop policy if exists worker_all on ops.business_privacy_transitions;
create policy worker_all on ops.business_privacy_transitions for all to obiba_worker using (true) with check (true);
drop policy if exists ops_read on ops.business_privacy_transitions;
create policy ops_read on ops.business_privacy_transitions for select to obiba_ops using (true);

create or replace function ops.business_privacy_context(
  p_business_id text,
  p_require_manage boolean default false,
  p_for_update boolean default false
)
returns table (
  business_id text,
  owner_uid text,
  owner_account text,
  name text,
  privacy_mode text,
  confidential_account_ref text,
  can_switch boolean,
  open_payment_links integer,
  public_balance numeric
)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_row ops.businesses;
  v_view boolean;
  v_manage boolean;
  v_open integer;
  v_pub numeric;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if p_for_update then
    select * into v_row from ops.businesses b where b.business_id = p_business_id for update;
  else
    select * into v_row from ops.businesses b where b.business_id = p_business_id;
  end if;
  if v_row.business_id is null then raise exception 'BUSINESS_NOT_FOUND'; end if;
  v_view := ops.business_can(p_business_id, v_me, 'business.view');
  v_manage := ops.business_can(p_business_id, v_me, 'treasury.manage');
  if not v_view or (p_require_manage and not v_manage) then
    raise exception 'BUSINESS_FORBIDDEN';
  end if;
  select count(*)::integer into v_open
    from ops.checkouts c
   where c.business_id = p_business_id
     and c.status = 'OPEN'
     and c.expires_at > now();
  select coalesce(sum(greatest(b.posted - b.held, 0::numeric)), 0::numeric) into v_pub
    from ledger.accounts a
    join ledger.balances b on b.account_id = a.id
   where a.domain = 'REAL'
     and a.currency = 'USDC'
     and (
       (a.kind = 'TREASURY' and a.ref in ('business_treasury:' || p_business_id, 'business_treasury_personal:' || p_business_id))
       or (a.kind = 'WALLET' and a.ref = 'commerce:' || p_business_id)
     );
  return query select
    v_row.business_id,
    v_row.owner_uid,
    v_row.owner_account,
    v_row.name,
    v_row.privacy_mode,
    v_row.confidential_account_ref,
    v_manage,
    coalesce(v_open, 0),
    coalesce(v_pub, 0::numeric);
end;
$$;

create index if not exists deposits_exact_amount_idx on ops.deposits(expected_amount_out, created_at desc)
  where provider = 'starknet_direct' and claim_mode = 'EXACT_AMOUNT';

create or replace function ops.reserve_exact_deposit_units(p_business_id text, p_base numeric)
returns numeric
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_units numeric;
begin
  if not ops.business_can(p_business_id, ops.current_uid(), 'treasury.manage') then
    raise exception 'BUSINESS_FORBIDDEN' using errcode = 'insufficient_privilege';
  end if;
  if p_base is null or p_base <= 0 or p_base % 10000 <> 0 then
    raise exception 'invalid_amount' using errcode = 'check_violation';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('starknet_exact_deposits', 0));
  if (select count(*) from ops.deposits d
       where d.business_id = p_business_id and d.provider = 'starknet_direct' and d.claim_mode = 'EXACT_AMOUNT'
         and d.status = 'AWAITING_DEPOSIT') >= 10 then
    return null;
  end if;
  select p_base + t.tail into v_units
    from (select ((s.start + g.n) % 9999) + 1 as tail, g.n
            from (select floor(random() * 9999)::int as start) s, generate_series(0, 9998) g(n)) t
   where not exists (
     select 1 from ops.deposits d
      where d.provider = 'starknet_direct' and d.claim_mode = 'EXACT_AMOUNT'
        and d.expected_amount_out = p_base + t.tail and d.created_at > now() - interval '8 days')
   order by t.n
   limit 1;
  return v_units;
end $$;

create table if not exists ops.starknet_unmatched_transfers (
  tx_hash text primary key check (tx_hash ~ '^0x[0-9a-f]{1,64}$'),
  sender text not null,
  units numeric(39,0) not null check (units > 0),
  block_number bigint not null,
  detected_at timestamptz not null default now()
);
alter table ops.starknet_unmatched_transfers enable row level security;
drop policy if exists ops_read on ops.starknet_unmatched_transfers;
create policy ops_read on ops.starknet_unmatched_transfers for select to obiba_ops using (true);
grant select on ops.starknet_unmatched_transfers to obiba_ops;

create or replace function ops.match_exact_starknet_deposit(p_tx_hash text, p_sender text, p_units numeric, p_block bigint)
returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_hash text := ops.canonical_chain_tx_hash('starknet', p_tx_hash);
  v_sender text := ops.canonical_chain_tx_hash('starknet', p_sender);
  v_id uuid;
begin
  if exists (select 1 from ops.claimed_chain_txs t where t.chain = 'starknet' and t.tx_hash = v_hash)
     or exists (select 1 from starknet.operations o where o.tx_hash is not null and ops.canonical_chain_tx_hash('starknet', o.tx_hash) = v_hash)
     or exists (select 1 from starknet.accounts a where ops.canonical_chain_tx_hash('starknet', a.smart_account_address) = v_sender)
     or exists (select 1 from ops.starknet_unmatched_transfers u where u.tx_hash = v_hash) then
    return null;
  end if;
  select d.id into v_id from ops.deposits d
   where d.provider = 'starknet_direct' and d.claim_mode = 'EXACT_AMOUNT'
     and d.expected_amount_out = p_units and d.opened_block_height < p_block
     and d.status in ('AWAITING_DEPOSIT', 'DETECTED', 'VERIFYING_SETTLEMENT', 'EXPIRED')
     and d.created_at > now() - interval '7 days'
   order by d.created_at limit 1;
  if v_id is null then
    if not exists (
      select 1 from ops.deposits d
       where d.provider = 'starknet_direct' and d.claim_mode = 'SIGNED' and d.created_at > now() - interval '1 day'
         and ops.canonical_chain_tx_hash('starknet', d.source_address) = v_sender
         and d.status in ('AWAITING_DEPOSIT', 'DETECTED', 'VERIFYING_SETTLEMENT')
    ) then
      insert into ops.starknet_unmatched_transfers(tx_hash, sender, units, block_number)
      values (v_hash, v_sender, p_units, p_block) on conflict do nothing;
    end if;
  end if;
  return v_id;
end $$;

create or replace function ops.incoming_route_deposits(p_kind text, p_account text, p_limit integer)
returns table (inbound_id bigint, adapter text, chain text, network text, state text, reason text, amount text,
               asset_symbol text, asset_decimals smallint, tx_hash text, detected_at timestamptz, credited_at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
begin
  if v_uid is null then return; end if;
  if p_kind = 'PERSONAL' then
    if not exists (select 1 from identity.personal_accounts pa where pa.id::text = p_account and pa.uid = v_uid) then return; end if;
  elsif p_kind = 'BUSINESS' then
    if not ops.business_can(p_account, v_uid, 'treasury.manage') then return; end if;
  else
    return;
  end if;
  return query
    select i.id, i.adapter, i.chain, i.network,
           case when i.state = 'CREDITED' and exists (select 1 from ops.treasury_deposits t where t.deposit_id = i.deposit_id and t.state = 'PENDING')
             then 'DETECTED' else i.state end, i.reason, i.amount::text, r.asset_symbol, r.asset_decimals,
           i.tx_hash, i.detected_at, i.credited_at
      from ops.chain_inbound_transfers i join ops.deposit_routes r on r.route_id = i.route_id
     where r.account_kind = p_kind and coalesce(r.personal_account_id::text, r.business_id) = p_account
       and i.state <> 'SETTLEMENT_OF_DEPOSIT'
     order by i.detected_at desc, i.id desc
     limit least(greatest(coalesce(p_limit, 10), 1), 50);
end $$;

create or replace function ops.detect_exact_starknet_deposit(p_tx_hash text, p_sender text, p_units numeric, p_block bigint)
returns table(deposit_id uuid, uid text, business_id text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_hash text := ops.canonical_chain_tx_hash('starknet', p_tx_hash);
  v_sender text := ops.canonical_chain_tx_hash('starknet', p_sender);
  v_dep ops.deposits%rowtype;
begin
  if exists (select 1 from ops.claimed_chain_txs t where t.chain = 'starknet' and t.tx_hash = v_hash)
     or exists (select 1 from starknet.operations o where o.tx_hash is not null and ops.canonical_chain_tx_hash('starknet', o.tx_hash) = v_hash)
     or exists (select 1 from starknet.accounts a where ops.canonical_chain_tx_hash('starknet', a.smart_account_address) = v_sender)
     or exists (select 1 from ops.deposits d where d.provider = 'starknet_direct' and d.destination_tx_hash = v_hash) then
    return;
  end if;
  select * into v_dep from ops.deposits d
   where d.provider = 'starknet_direct' and d.claim_mode = 'EXACT_AMOUNT' and d.status = 'AWAITING_DEPOSIT'
     and d.expected_amount_out = p_units and d.opened_block_height < p_block
   order by d.created_at limit 1 for update skip locked;
  if v_dep.id is null then
    return;
  end if;
  update ops.deposits d set status = 'DETECTED', destination_tx_hash = v_hash, updated_at = now() where d.id = v_dep.id;
  insert into ops.deposit_events(deposit_id, uid, from_status, to_status, source, reference)
  values (v_dep.id, v_dep.uid, 'AWAITING_DEPOSIT', 'DETECTED', 'destination_adapter', v_hash);
  return query select v_dep.id, v_dep.uid, v_dep.business_id;
end $$;

revoke all on function
  ops.reserve_exact_deposit_units(text, numeric),
  ops.detect_exact_starknet_deposit(text, text, numeric, bigint),
  ops.match_exact_starknet_deposit(text, text, numeric, bigint),
  ops.claim_chain_tx(text, text, text, text),
  ops.credit_verified_starknet_business_deposit(uuid, text, numeric, bigint, text, text, text),
  ops.fail_starknet_business_deposit(uuid, text, text),
  ops.review_starknet_business_deposit(uuid, text, numeric, text),
  ops.incoming_business_starknet_deposits(text, integer),
  ops.business_member_uids(text),
  ops.worker_business_member_uids(text),
  ops.treasury_external_refund(ops.treasury_external_payouts, text, text),
  bridge.open_treasury_external_payout(uuid, text, numeric, text, text, numeric),
  bridge.treasury_external_payout_status(uuid),
  bridge.payroll_payout_states(uuid),
  bridge.due_payroll_shields(integer) from public;

grant execute on function ops.credit_verified_starknet_business_deposit(uuid, text, numeric, bigint, text, text, text) to obiba_worker;
grant execute on function ops.reserve_exact_deposit_units(text, numeric) to obiba_app;
grant execute on function ops.match_exact_starknet_deposit(text, text, numeric, bigint),
  ops.detect_exact_starknet_deposit(text, text, numeric, bigint) to obiba_worker;
grant execute on function ops.fail_starknet_business_deposit(uuid, text, text) to obiba_worker;
grant execute on function ops.review_starknet_business_deposit(uuid, text, numeric, text) to obiba_worker;
grant execute on function ops.incoming_business_starknet_deposits(text, integer) to obiba_app;
grant execute on function ops.business_can(text, text, text) to obiba_app;
grant execute on function ops.business_member_uids(text) to obiba_app;
grant execute on function ops.worker_business_member_uids(text) to obiba_worker, obiba_confidential_bridge;
grant execute on function ops.settle_route_withdrawal(uuid, text, text, text, numeric) to obiba_worker, obiba_ops;
grant execute on function ops.complete_starknet_withdrawal(uuid, text, bigint) to obiba_worker;
grant execute on function ops.complete_stellar_withdrawal(uuid, text, bigint, numeric) to obiba_worker;
grant execute on function ops.fail_stellar_withdrawal(uuid, text) to obiba_worker, obiba_ops;
grant execute on function ops.payroll_intents_quotes_due(integer), ops.attach_payroll_intents_quote(uuid, text, text, numeric, jsonb) to obiba_worker;
grant execute on function bridge.open_treasury_external_payout(uuid, text, numeric, text, text, numeric),
  bridge.treasury_external_payout_status(uuid) to obiba_confidential_bridge, obiba_app, obiba_worker;
grant execute on function bridge.payroll_payout_states(uuid) to obiba_confidential_bridge, obiba_app, obiba_worker;
grant execute on function bridge.due_payroll_shields(integer) to obiba_confidential_bridge;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'obiba_migrator') then
    grant select, insert, update on ops.treasury_external_payouts to obiba_migrator;
    grant execute on function ops.treasury_external_refund(ops.treasury_external_payouts, text, text) to obiba_migrator;
    drop policy if exists definer_all on ops.treasury_external_payouts;
    create policy definer_all on ops.treasury_external_payouts for all to obiba_migrator using (true) with check (true);
  end if;
end $$;
