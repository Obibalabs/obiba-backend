create table ops.fee_policies (
  policy_id bigint generated always as identity primary key,
  kind text not null check (kind in ('WITHDRAWAL', 'BUSINESS_COLLECTION')),
  bps integer not null check (bps between 0 and 300),
  reason text not null check (length(reason) between 3 and 300),
  proposed_by text not null,
  approved_by text not null,
  created_at timestamptz not null default now(),
  check (kind <> 'BUSINESS_COLLECTION' or bps <= 100)
);
create index fee_policies_latest on ops.fee_policies(kind, policy_id desc);
insert into ops.fee_policies(kind, bps, reason, proposed_by, approved_by) values
  ('WITHDRAWAL', 100, 'Launch policy', 'owner', 'owner'),
  ('BUSINESS_COLLECTION', 100, 'Launch policy', 'owner', 'owner');

create table ops.fee_policy_changes (
  change_id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('WITHDRAWAL', 'BUSINESS_COLLECTION')),
  from_bps integer not null,
  to_bps integer not null check (to_bps between 0 and 300),
  reason text not null check (length(reason) between 3 and 300),
  state text not null default 'PROPOSED' check (state in ('PROPOSED', 'APPROVED', 'REJECTED')),
  proposed_by text not null,
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  check (kind <> 'BUSINESS_COLLECTION' or to_bps <= 100),
  check ((state = 'PROPOSED') = (decided_by is null)),
  check (state <> 'APPROVED' or lower(decided_by) <> lower(proposed_by))
);
create unique index fee_policy_changes_one_open on ops.fee_policy_changes(kind) where state = 'PROPOSED';

create table ops.fee_charges (
  charge_id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('WITHDRAWAL', 'BUSINESS_COLLECTION')),
  source text not null check (source in ('withdrawal', 'confidential', 'invoice', 'checkout')),
  source_id text not null,
  uid text,
  rail text not null check (rail in ('INTENTS', 'CONTRACT', 'LEDGER')),
  asset text not null,
  recipient text,
  base_units numeric(39, 0) not null check (base_units > 0),
  bps integer not null check (bps between 1 and 300),
  fee_units numeric(39, 0) not null check (fee_units >= 0 and fee_units <= base_units),
  state text not null default 'PENDING' check (state in ('PENDING', 'EARNED', 'VOID')),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  unique (source, source_id),
  check ((state = 'PENDING') = (settled_at is null))
);
create index fee_charges_by_state on ops.fee_charges(state, settled_at desc);
create index fee_charges_by_asset on ops.fee_charges(rail, asset) where state = 'EARNED';

create table ops.fee_checks (
  check_id bigint generated always as identity primary key,
  rail text not null check (rail in ('INTENTS', 'CONTRACT')),
  asset text not null,
  holder text not null,
  balance_units numeric(39, 0) not null check (balance_units >= 0),
  collected_units numeric(39, 0) not null check (collected_units >= 0),
  recorded_units numeric(39, 0) not null check (recorded_units >= 0),
  state text not null check (state in ('MATCHED', 'SHORT', 'OVER')),
  checked_at timestamptz not null default now()
);
create index fee_checks_latest on ops.fee_checks(rail, asset, holder, check_id desc);

create function ops.refuse_fee_policy_edit() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  raise exception 'FEE_POLICY_IS_APPEND_ONLY';
end $$;
create trigger fee_policies_append_only before update or delete on ops.fee_policies
  for each row execute function ops.refuse_fee_policy_edit();

create function ops.fee_bps(p_kind text) returns integer
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.bps from ops.fee_policies p where p.kind = p_kind order by p.policy_id desc limit 1
$$;

create function ops.propose_fee_change(p_kind text, p_bps integer, p_reason text, p_actor text) returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_now integer;
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('ops.fee_policies'));
  v_now := ops.fee_bps(p_kind);
  if v_now is null then raise exception 'FEE_KIND_UNKNOWN'; end if;
  if v_now = p_bps then raise exception 'FEE_UNCHANGED'; end if;
  insert into ops.fee_policy_changes(kind, from_bps, to_bps, reason, proposed_by)
  values (p_kind, v_now, p_bps, p_reason, lower(p_actor)) returning change_id into v_id;
  insert into audit.log(actor, action, target, outcome, details)
  values ('staff:' || lower(p_actor), 'fee.propose', v_id::text, 'ALLOWED', jsonb_build_object('kind', p_kind, 'from_bps', v_now, 'to_bps', p_bps, 'reason', p_reason));
  return v_id;
end $$;

create function ops.decide_fee_change(p_change uuid, p_approve boolean, p_actor text) returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v ops.fee_policy_changes;
begin
  perform pg_advisory_xact_lock(hashtext('ops.fee_policies'));
  select * into v from ops.fee_policy_changes where change_id = p_change for update;
  if v.change_id is null then return 'NOT_FOUND'; end if;
  if v.state <> 'PROPOSED' then return 'ALREADY_DECIDED'; end if;
  if p_approve and lower(p_actor) = v.proposed_by then
    insert into audit.log(actor, action, target, outcome, details)
    values ('staff:' || lower(p_actor), 'fee.approve', p_change::text, 'DENIED', jsonb_build_object('reason', 'same_person'));
    return 'SAME_PERSON';
  end if;
  update ops.fee_policy_changes set state = case when p_approve then 'APPROVED' else 'REJECTED' end, decided_by = lower(p_actor), decided_at = now() where change_id = p_change;
  if p_approve then
    insert into ops.fee_policies(kind, bps, reason, proposed_by, approved_by) values (v.kind, v.to_bps, v.reason, v.proposed_by, lower(p_actor));
  end if;
  insert into audit.log(actor, action, target, outcome, details)
  values ('staff:' || lower(p_actor), case when p_approve then 'fee.approve' else 'fee.reject' end, p_change::text, 'ALLOWED', jsonb_build_object('kind', v.kind, 'from_bps', v.from_bps, 'to_bps', v.to_bps));
  return 'OK';
end $$;

create function ops.open_intents_fee(p_source text, p_source_id text, p_uid text, p_base numeric, p_request jsonb) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_bps integer;
  v_recipient text;
begin
  if jsonb_typeof(p_request->'appFees') is distinct from 'array' then return; end if;
  select coalesce(sum((f->>'fee')::integer), 0), min(f->>'recipient') into v_bps, v_recipient from jsonb_array_elements(p_request->'appFees') f
   where f->>'recipient' is distinct from '5880ad2b362620fadf759cbceb1cd5737ce8c6ed7fb8e9942881e6731f9247dd';
  if v_bps <= 0 then return; end if;
  insert into ops.fee_charges(kind, source, source_id, uid, rail, asset, recipient, base_units, bps, fee_units)
  values ('WITHDRAWAL', p_source, p_source_id, p_uid, 'INTENTS', p_request->>'originAsset', v_recipient, p_base, v_bps, ceil(p_base * v_bps / 10000))
  on conflict (source, source_id) do nothing;
end $$;

create function ops.settle_fee(p_source text, p_source_id text, p_earned boolean) returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  update ops.fee_charges set state = case when p_earned then 'EARNED' else 'VOID' end, settled_at = now()
   where source = p_source and source_id = p_source_id and state <> 'EARNED' and state <> case when p_earned then 'EARNED' else 'VOID' end
$$;

create function ops.follow_withdrawal_fee() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform ops.open_intents_fee('withdrawal', new.id::text, new.uid, new.amount_in, new.quote->'quoteRequest');
  end if;
  if new.status = 'COMPLETED' then perform ops.settle_fee('withdrawal', new.id::text, true);
  elsif new.status in ('FAILED', 'REFUNDED') then perform ops.settle_fee('withdrawal', new.id::text, false);
  end if;
  return null;
end $$;
create trigger withdrawals_fee after insert or update of status on ops.withdrawals
  for each row execute function ops.follow_withdrawal_fee();

create function ops.follow_confidential_fee() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.verb <> 'WITHDRAW' then return null; end if;
  if new.deposit_address is not null and left(new.signed_quote_json, 1) = '{' then
    perform ops.open_intents_fee('confidential', new.id::text, new.uid, new.amount_units::numeric, new.signed_quote_json::jsonb->'quoteRequest');
  end if;
  if new.state = 'CONFIRMED' then perform ops.settle_fee('confidential', new.id::text, true);
  elsif new.state in ('FAILED', 'EXPIRED', 'SUPERSEDED') then perform ops.settle_fee('confidential', new.id::text, false);
  end if;
  return null;
end $$;
create trigger savings_earn_operations_fee after insert or update of state on ops.savings_earn_operations
  for each row execute function ops.follow_confidential_fee();

create function ops.follow_invoice_fee() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_fee numeric;
begin
  v_fee := case when new.paid_event->>'fee' ~ '^[0-9]{1,39}$' then (new.paid_event->>'fee')::numeric else trunc(new.amount * new.fee_bps / 10000) end;
  if new.fee_bps > 0 then
    insert into ops.fee_charges(kind, source, source_id, uid, rail, asset, base_units, bps, fee_units, state, settled_at)
    values ('BUSINESS_COLLECTION', 'invoice', new.invoice_id, new.merchant_uid, 'CONTRACT', new.token, new.amount, new.fee_bps, v_fee, 'EARNED', now())
    on conflict (source, source_id) do nothing;
  end if;
  return null;
end $$;
create trigger invoices_fee after update of status on ops.invoices
  for each row when (new.status = 'PAID' and old.status is distinct from 'PAID') execute function ops.follow_invoice_fee();

create function ops.follow_checkout_fee() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  insert into ops.fee_charges(kind, source, source_id, uid, rail, asset, base_units, bps, fee_units, state, settled_at)
  values ('BUSINESS_COLLECTION', 'checkout', new.payment_id, new.payer_uid, 'LEDGER', 'USDC', new.usdc, greatest(1, least(300, round(new.fee * 10000 / new.usdc)::integer)), new.fee, 'EARNED', now())
  on conflict (source, source_id) do nothing;
  return null;
end $$;
create trigger checkout_payments_fee after insert on ops.checkout_payments
  for each row when (new.fee > 0) execute function ops.follow_checkout_fee();

alter table ops.fee_policies enable row level security;
alter table ops.fee_policy_changes enable row level security;
alter table ops.fee_charges enable row level security;
alter table ops.fee_checks enable row level security;
create policy ops_read on ops.fee_policies for select to obiba_ops using (true);
create policy ops_read on ops.fee_policy_changes for select to obiba_ops using (true);
create policy ops_read on ops.fee_charges for select to obiba_ops using (true);
create policy ops_read on ops.fee_checks for select to obiba_ops using (true);
create policy worker_read on ops.fee_charges for select to obiba_worker using (true);
create policy worker_all on ops.fee_checks for all to obiba_worker using (true) with check (true);
grant select on ops.fee_policies, ops.fee_policy_changes, ops.fee_charges, ops.fee_checks to obiba_ops;
grant select on ops.fee_charges to obiba_worker;
grant select, insert on ops.fee_checks to obiba_worker;

revoke all on function ops.fee_bps(text), ops.propose_fee_change(text, integer, text, text), ops.decide_fee_change(uuid, boolean, text),
  ops.open_intents_fee(text, text, text, numeric, jsonb), ops.settle_fee(text, text, boolean), ops.refuse_fee_policy_edit(),
  ops.follow_withdrawal_fee(), ops.follow_confidential_fee(), ops.follow_invoice_fee(), ops.follow_checkout_fee() from public;
grant execute on function ops.fee_bps(text) to obiba_app, obiba_worker, obiba_ops;
grant execute on function ops.propose_fee_change(text, integer, text, text), ops.decide_fee_change(uuid, boolean, text) to obiba_ops;
