create function ops.wallet_backed()
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.deployment d where d.network = 'mainnet');
$$;

create function ops.bind_public_wallet(p_uid text)
returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_account text;
  v_ref text;
  v_pa identity.personal_accounts;
begin
  if p_uid is null or not ops.wallet_backed() then return null; end if;
  select a.account_id into v_account from chain.accounts a where a.uid = p_uid limit 1;
  if v_account is null then return null; end if;
  v_ref := 'wallet:' || v_account;
  select * into v_pa from identity.personal_accounts pa
   where pa.uid = p_uid and pa.account_type = 'PUBLIC' and pa.status <> 'ARCHIVED'
   order by pa.slot limit 1 for update;
  if v_pa.id is null then return null; end if;
  if v_pa.ledger_ref = v_ref then return v_pa.id; end if;
  if exists (
    select 1 from ledger.accounts a join ledger.balances b on b.account_id = a.id
     where a.domain = 'REAL' and a.kind = 'WALLET' and a.ref = v_pa.ledger_ref and (b.posted <> 0 or b.held <> 0)
  ) then
    insert into audit.log(actor, action, target, outcome, details)
    values ('accounts', 'wallet.bind', v_pa.id::text, 'FAILED', jsonb_build_object('reason', 'old_record_not_empty'));
    return null;
  end if;
  update identity.personal_accounts pa set ledger_ref = 'closed:' || pa.id, updated_at = now()
   where pa.ledger_ref = v_ref and pa.status = 'ARCHIVED';
  perform ledger.ensure_account('REAL', 'WALLET', v_ref, 'USDC');
  update identity.personal_accounts pa set ledger_ref = v_ref, wallet_address = v_account, network = 'near', network_name = 'NEAR', updated_at = now() where pa.id = v_pa.id;
  return v_pa.id;
end $$;

create function ops.bind_public_wallet_trigger()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform ops.bind_public_wallet(new.uid);
  return null;
end $$;

create trigger bind_wallet_on_personal_account after insert on identity.personal_accounts
  for each row when (new.account_type = 'PUBLIC') execute function ops.bind_public_wallet_trigger();
create trigger bind_wallet_on_chain_account after insert on chain.accounts
  for each row execute function ops.bind_public_wallet_trigger();

create function ledger.guard_wallet_entries()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if ops.wallet_backed()
     and exists (select 1 from ledger.accounts a where a.id = new.account_id and a.domain = 'REAL' and a.kind = 'WALLET' and left(a.ref, 7) = 'wallet:')
     and not exists (select 1 from ledger.journals j where j.id = new.journal_id and j.kind = 'chain_transfer') then
    raise exception 'WALLET_FOLLOWS_CHAIN' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger wallet_entries_follow_chain before insert on ledger.entries
  for each row execute function ledger.guard_wallet_entries();

create or replace function ops.receive_context(p_kind text, p_account text)
returns table (account_label text, privacy text, handle text, credits_account_id uuid, credits_account_label text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text := ops.current_uid();
  v_pa identity.personal_accounts;
  v_ref text;
begin
  if v_uid is null then return; end if;
  if p_kind = 'PERSONAL' then
    select * into v_pa from identity.personal_accounts pa where pa.id::text = p_account and pa.uid = v_uid and pa.status = 'ACTIVE';
    if v_pa.id is null then return; end if;
    if v_pa.account_type = 'CONFIDENTIAL' then
      return query select v_pa.label, 'confidential'::text, u.handle, v_pa.id, v_pa.label from identity.users u where u.uid = v_uid;
      return;
    end if;
    if ops.wallet_backed() then
      select 'wallet:' || a.account_id into v_ref from chain.accounts a where a.uid = v_uid limit 1;
    else
      v_ref := ops.personal_public_credit_ref(v_uid);
    end if;
    return query
      select v_pa.label, 'public'::text, u.handle, c.id, c.label
        from identity.users u
        left join identity.personal_accounts c on c.uid = v_uid and c.ledger_ref = v_ref
       where u.uid = v_uid;
    return;
  end if;
  if p_kind = 'BUSINESS' and ops.business_can(p_account, v_uid, 'treasury.manage') then
    return query select b.name, 'public'::text, null::text, null::uuid, null::text from ops.businesses b where b.business_id = p_account;
  end if;
end $$;

create function ledger.chain_move(p_journal bigint, p_amount numeric)
returns table(kind text, label text, status text, tx_hash text, transfer_id text, settles_deposit boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case
           when p_amount < 0 and g.id is not null then 'PERSONAL_MOVE_TO_PRIVATE'
           when p_amount > 0 and g.id is not null then 'PERSONAL_MOVE_FROM_PRIVATE'
           when w.destination = 'TREASURY' then 'TREASURY_FUNDING'
           when w.id is not null then 'WITHDRAWAL'
           when p.kind = 'PayInvoice' then 'INVOICE_PAYMENT'
           when o.account_id is not null then case when p_amount < 0 then 'PERSONAL_PAYMENT_SENT' else 'PERSONAL_PAYMENT_RECEIVED' end
           when p_amount < 0 then 'WITHDRAWAL'
           else 'DEPOSIT' end,
         case
           when g.id is not null or w.destination = 'TREASURY' then null
           when w.id is not null then w.recipient
           when o.account_id is not null then coalesce(u.display_name, '@' || u.handle)
           when p_amount < 0 and p.kind is distinct from 'PayInvoice' then m.other end,
         case
           when w.id is null or w.status = 'COMPLETED' then 'COMPLETED'
           when w.status in ('REFUNDED', 'FAILED') then w.status
           else 'PROCESSING' end,
         m.tx_hash,
         coalesce(g.id::text, w.id::text, p.op_id),
         p_amount > 0 and exists (select 1 from ops.deposit_settlements s where s.journal_op_ref = m.op_ref)
    from (
      select j.op_ref, ev.tx_hash, case when p_amount > 0 then ev.from_account else ev.to_account end as other,
             substring(ev.raw->>'memo' from '^obiba:([0-9a-f]{32})') as op_id
        from ledger.journals j
        join chain.events ev on ev.receipt_id = j.source->>'receipt_id' and ev.log_index = (j.source->>'log_index')::integer
       where j.id = p_journal and j.kind = 'chain_transfer'
    ) m
    left join ops.prepared_ops p on p.op_id = m.op_id
    left join lateral (
      select s.id from ops.savings_earn_operations s
       where s.origin_key = 'PUBLIC_BALANCE'
         and ((p_amount < 0 and s.verb = 'ADD' and s.deposit_address = m.other)
           or (p_amount > 0 and s.verb = 'WITHDRAW' and s.destination_tx_hash = m.tx_hash))
       limit 1) g on true
    left join ops.withdrawals w on w.op_id = m.op_id and p_amount < 0
    left join chain.accounts o on o.account_id = m.other
    left join identity.users u on u.uid = o.uid;
$$;

do $$
declare
  v_def text := pg_get_functiondef('ledger.personal_unified_activity(integer,timestamptz,text)'::regprocedure);
  v_pair text[];
begin
  foreach v_pair slice 1 in array array[
    ['nullif(j.source ->> ''counterparty_label'', '''') as counterparty_label', 'coalesce(nullif(j.source ->> ''counterparty_label'', ''''), mv.label) as counterparty_label'],
    ['j.kind as kind', 'coalesce(mv.kind, j.kind) as kind'],
    ['''COMPLETED''::text as status,
      abs(e.amount)::text as amount', 'coalesce(mv.status, ''COMPLETED'') as status,
      abs(e.amount)::text as amount'],
    ['nullif(j.source ->> ''tx_hash'', '''') as tx_hash', 'coalesce(nullif(j.source ->> ''tx_hash'', ''''), mv.tx_hash) as tx_hash'],
    ['nullif(j.source ->> ''transfer_id'', '''') as transfer_id', 'coalesce(nullif(j.source ->> ''transfer_id'', ''''), mv.transfer_id) as transfer_id'],
    ['on j.id = e.journal_id
    where pa.uid = v_uid', 'on j.id = e.journal_id
    left join lateral ledger.chain_move(j.id, e.amount) mv on j.kind = ''chain_transfer''
    where not coalesce(mv.settles_deposit, false)
      and pa.uid = v_uid'],
    ['coalesce(d.actual_credited_amount, d.min_amount_out)::text as amount', 'coalesce(d.actual_credited_amount, case when d.destination_chain = ''near'' then (d.credited_event ->> ''amount'')::numeric end, d.min_amount_out)::text as amount'],
    ['nullif(d.credited_event ->> ''tx_hash'', '''') as tx_hash', 'coalesce(nullif(d.credited_event ->> ''tx_hash'', ''''), case when d.destination_chain = ''near'' then d.tx_hashes -> ''near'' ->> 0 end) as tx_hash']
  ] loop
    if strpos(v_def, v_pair[1]) = 0 then raise exception 'personal_unified_activity changed'; end if;
    v_def := replace(v_def, v_pair[1], v_pair[2]);
  end loop;
  execute v_def;
  v_def := pg_get_functiondef('ledger.public_account_statement(uuid,timestamptz,timestamptz,integer)'::regprocedure);
  foreach v_pair slice 1 in array array[
    ['case when pay.name is not null then ''PAYROLL'' else s.kind end as kind', 'case when pay.name is not null then ''PAYROLL'' else coalesce(mv.kind, s.kind) end as kind'],
    ['coalesce(pay.name, own.label, wd.label,', 'coalesce(pay.name, own.label, wd.label, mv.label,'],
    ['from shown s
', 'from shown s
      left join lateral ledger.chain_move(s.journal_id, s.amount) mv on s.kind = ''chain_transfer''
']
  ] loop
    if strpos(v_def, v_pair[1]) = 0 then raise exception 'public_account_statement changed'; end if;
    v_def := replace(v_def, v_pair[1], v_pair[2]);
  end loop;
  execute v_def;
end $$;

create or replace function ledger.personal_account_activity(p_personal_account_id uuid, p_limit integer default 20, p_before bigint default null)
returns table (
  journal_id bigint,
  kind text,
  amount text,
  currency text,
  created_at timestamptz,
  tx_hash text,
  counterparty text,
  transfer_id text
)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_ref text;
  v_asset text;
  v_type text;
begin
  select ledger_ref, asset, account_type
    into v_ref, v_asset, v_type
    from identity.personal_accounts
   where id = p_personal_account_id
     and uid = ops.current_uid();
  if not found or v_type <> 'PUBLIC' or v_ref is null then
    return;
  end if;
  return query
    select j.id,
           coalesce(mv.kind, j.kind),
           e.amount::text,
           e.currency,
           j.created_at,
           coalesce(j.source->>'tx_hash', mv.tx_hash),
           coalesce(mv.label, j.source->>'counterparty_label', j.source->>'counterparty', j.source->>'to_account', j.source->>'from_account'),
           coalesce(j.source->>'transfer_id', mv.transfer_id)
      from ledger.accounts a
      join ledger.entries e on e.account_id = a.id
      join ledger.journals j on j.id = e.journal_id
      left join lateral ledger.chain_move(j.id, e.amount) mv on j.kind = 'chain_transfer'
     where a.domain = 'REAL'
       and a.kind = 'WALLET'
       and a.ref = v_ref
       and a.currency = v_asset
       and (p_before is null or j.id < p_before)
     order by j.id desc
     limit least(greatest(coalesce(p_limit, 20), 1), 100);
end $$;

select ops.bind_public_wallet(a.uid) from chain.accounts a;

create function ops.my_public_arrival(p_hashes text[], p_at_least numeric)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select ev.tx_hash
    from chain.events ev
    join chain.accounts a on a.account_id = ev.to_account and a.uid = ops.current_uid()
    join ledger.journals j on j.op_ref = 'evt:' || ev.receipt_id || ':' || ev.log_index
   where ev.kind = 'ft_transfer' and ev.tx_hash = any(p_hashes)
   group by ev.tx_hash having sum(ev.amount) >= p_at_least
   limit 1;
$$;

create function ops.savings_funding_due(p_operation uuid)
returns table(deposit_address text, amount text, free boolean, deadline timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.deposit_address, o.amount_units,
         not exists (select 1 from ops.prepared_ops p where p.uid = o.uid and p.receiver = o.deposit_address and p.status in ('SUBMITTED', 'RELAYED', 'UNKNOWN', 'SETTLED')), o.quote_deadline
    from ops.savings_earn_operations o
   where o.id = p_operation and o.uid = ops.current_uid() and o.verb = 'ADD' and o.origin_key = 'PUBLIC_BALANCE'
     and o.state = 'PREPARED' and o.deposit_address is not null and o.deposit_memo is null and o.quote_deadline > now() + interval '2 minutes';
$$;

create function ops.one_savings_funding()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if exists (select 1 from ops.savings_earn_operations o where o.deposit_address = new.receiver and o.origin_key = 'PUBLIC_BALANCE') then
    perform pg_advisory_xact_lock(hashtext('ops.savings_funding:' || new.receiver));
    if exists (select 1 from ops.prepared_ops p where p.receiver = new.receiver and p.op_id <> new.op_id and p.status in ('SUBMITTED', 'RELAYED', 'UNKNOWN', 'SETTLED')) then
      raise exception 'SAVINGS_FUNDING_USED' using errcode = '23505';
    end if;
  end if;
  return new;
end $$;
create trigger one_savings_funding before update of status on ops.prepared_ops
  for each row when (new.status = 'SUBMITTED' and old.status is distinct from 'SUBMITTED') execute function ops.one_savings_funding();

create table ops.reconciliation_state (
  account_id text primary key,
  tried_at timestamptz not null default now(),
  mismatched_since timestamptz,
  frozen_at timestamptz
);
revoke all on ops.reconciliation_state from public;
grant select, insert, update on ops.reconciliation_state to obiba_worker;
grant select on ops.reconciliation_state to obiba_ops;
grant select on chain.ingested_txs to obiba_worker;

revoke all on function ops.wallet_backed(), ops.bind_public_wallet(text), ops.bind_public_wallet_trigger(), ledger.guard_wallet_entries(), ledger.chain_move(bigint, numeric),
  ops.my_public_arrival(text[], numeric), ops.savings_funding_due(uuid), ops.one_savings_funding() from public;
grant execute on function ops.my_public_arrival(text[], numeric), ops.savings_funding_due(uuid) to obiba_app;
grant execute on function ops.wallet_backed() to obiba_app, obiba_worker, obiba_indexer;
grant execute on function ops.bind_public_wallet(text) to obiba_worker;
