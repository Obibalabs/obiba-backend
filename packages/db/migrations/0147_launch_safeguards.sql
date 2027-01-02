alter table ops.recoveries add column approval_expires_ns numeric(20) check (approval_expires_ns > 0);
grant insert (approval_expires_ns) on ops.recoveries to obiba_ops;

alter table ops.treasury_orders add column guardian_sig text check (guardian_sig ~ '^[A-Za-z0-9+/]{86}==$');
alter table ops.treasury_businesses add column past_keys text[] not null default '{}';

create policy guardian_read on ops.treasury_businesses for select to obiba_guardian_ro using (true);
grant select (business_id, state, created_at) on ops.treasury_businesses to obiba_ops;
create policy guardian_read on ops.treasury_orders for select to obiba_guardian_ro using (true);
create policy guardian_read on ops.treasury_order_approvals for select to obiba_guardian_ro using (true);
grant select on ops.treasury_businesses, ops.treasury_orders, ops.treasury_order_approvals to obiba_guardian_ro;
grant execute on function ops.recovery_open(text) to obiba_guardian_ro;

create function ops.cosign_treasury_order(p_run_id uuid, p_uid text, p_digest text, p_signature text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update ops.treasury_orders o set guardian_sig = p_signature, updated_at = now()
   where o.run_id = p_run_id and o.digest = p_digest and o.state = 'DRAFT'
     and exists (select 1 from ops.treasury_order_approvals a where a.order_id = o.order_id and a.uid = p_uid);
  return case when found then 'OK' else 'CONFLICT' end;
end $$;

create or replace function bridge.near_order_approved(p_run_id uuid, p_instruction_hash text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.treasury_orders o join ops.treasury_order_approvals a on a.order_id = o.order_id
                  join ops.treasury_businesses t on t.business_id = o.business_id and t.founder_key = a.key
                 where o.run_id = p_run_id and o.instruction_hash = p_instruction_hash and o.state = 'DRAFT' and o.guardian_sig is not null);
$$;

create or replace function ops.payroll_settlement_problem(p ops.payroll_payouts)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case
    when p.status in ('FAILED', 'CANCELLED') or p.refund_journal_id is not null
      or exists (select 1 from ledger.journals j where j.op_ref = 'payroll_refund:' || p.payout_id) then 'returned'
    when p.status <> 'COMPLETED' or p.completed_at is null or p.settle_journal_id is null then 'unsettled'
    when p.rail = 'PUBLIC_ACCOUNT' and not exists (
      select 1 from ledger.journals j join ledger.entries e on e.journal_id = j.id join ledger.accounts a on a.id = e.account_id
       where j.id = p.settle_journal_id and j.op_ref = 'payroll_payout:' || p.payout_id and j.domain = 'REAL'
         and a.kind = 'WALLET' and e.currency = 'USDC'
         and (a.ref = 'stellar_pub:' || p.recipient_uid
              or exists (select 1 from identity.personal_accounts pa where pa.uid = p.recipient_uid and pa.ledger_ref = a.ref)
              or exists (select 1 from chain.accounts ca where ca.uid = p.recipient_uid and ca.account_id = a.ref))
      having sum(e.amount) = p.units) then 'ledger'
    when p.rail <> 'PUBLIC_ACCOUNT' and ((p.tx_hash is null and p.provider_id is distinct from 'near-confidential') or not exists (
      select 1 from ledger.entries e join ledger.accounts a on a.id = e.account_id
       where e.journal_id = p.settle_journal_id and a.ref = 'payroll_escrow' and e.currency = 'USDC'
      having sum(e.amount) <= -p.units)) then 'ledger'
    when p.rail = 'CONFIDENTIAL' and p.provider_id = 'near-confidential' then
      case when not exists (
        select 1 from ops.treasury_order_lines l
          join ops.treasury_orders o on o.order_id = l.order_id
          join ops.treasury_businesses t on t.business_id = o.business_id
          join ops.treasury_order_approvals a on a.order_id = o.order_id and (a.key = t.founder_key or a.key = any(t.past_keys))
          join ops.treasury_moves m on m.order_id = l.order_id and m.kind = 'line' and m.line_index = l.line_index and m.state = 'SETTLED'
         where l.payout_id = p.payout_id and l.state = 'PAID' and o.funded and o.business_id = p.business_id and o.run_id = p.run_id
           and l.recipient_uid = p.recipient_uid and l.units = p.units and m.amount_out >= p.units) then 'ledger' end
    when p.rail = 'CONFIDENTIAL' and p.shield_batch is null then 'ledger'
    when p.rail = 'EXTERNAL_WALLET' and not exists (
      select 1 from ops.personal_withdrawals w
       where w.payroll_payout_id = p.payout_id and w.state = 'COMPLETED' and w.refund_journal_id is null) then 'ledger'
  end;
$$;

create table ops.treasury_recoveries (
  id uuid primary key default gen_random_uuid(),
  recovery_id uuid not null references ops.recoveries(id),
  business_id text not null references ops.treasury_businesses(business_id),
  old_key text not null check (old_key ~ '^[A-Za-z0-9+/]{44}$'),
  new_key text not null check (new_key ~ '^[A-Za-z0-9+/]{44}$'),
  state text not null default 'WAITING' check (state in ('WAITING', 'BEGUN', 'COMPLETE', 'STOPPED')),
  next_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (old_key <> new_key),
  unique (recovery_id, business_id)
);
create unique index treasury_recoveries_one_open on ops.treasury_recoveries(business_id) where state in ('WAITING', 'BEGUN');
alter table ops.treasury_recoveries enable row level security;
create policy worker_all on ops.treasury_recoveries for all to obiba_worker using (true) with check (true);
create policy guardian_read on ops.treasury_recoveries for select to obiba_guardian_ro using (true);
create policy ops_read on ops.treasury_recoveries for select to obiba_ops using (true);
grant select, insert, update on ops.treasury_recoveries to obiba_worker;
grant select on ops.treasury_recoveries to obiba_guardian_ro, obiba_ops;

create function ops.settle_treasury_recovery(p_id uuid, p_policy_version integer)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  r ops.treasury_recoveries;
begin
  select * into r from ops.treasury_recoveries where id = p_id and state in ('WAITING', 'BEGUN') for update;
  if r.id is null then return false; end if;
  if p_policy_version is not null then
    update ops.treasury_businesses set founder_key = r.new_key, past_keys = array_append(past_keys, r.old_key), policy_version = p_policy_version, updated_at = now()
     where business_id = r.business_id and founder_key = r.old_key;
    if not found then raise exception 'the Treasury key changed'; end if;
  end if;
  update ops.treasury_recoveries set state = case when p_policy_version is null then 'STOPPED' else 'COMPLETE' end, updated_at = now() where id = r.id;
  insert into audit.log(actor, action, target, outcome, details)
    values ('worker', 'recovery.treasury', r.business_id, case when p_policy_version is null then 'FAILED' else 'ALLOWED' end, jsonb_build_object('recovery', r.recovery_id));
  return true;
end $$;

create function ops.holds_treasury_key(p_uid text, p_key text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.treasury_businesses t where t.founder_uid = p_uid and t.founder_key = p_key);
$$;

create table ops.security_alerts (
  dedupe_key text primary key check (length(dedupe_key) between 4 and 200),
  incident_id uuid not null references ops.incidents(id),
  sent_at timestamptz,
  created_at timestamptz not null default now()
);
create index security_alerts_unsent on ops.security_alerts(created_at) where sent_at is null;
grant select, update (sent_at) on ops.security_alerts to obiba_worker;
grant select on ops.security_alerts to obiba_ops;

create function ops.raise_security_alert(p_key text, p_severity text, p_title text, p_summary text, p_signal text, p_resources text[])
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('security_alert:' || p_key, 0));
  if exists (select 1 from ops.security_alerts a where a.dedupe_key = p_key) then return false; end if;
  insert into ops.incidents(title, severity, summary, signal_key, resources, declared_by)
  values (p_title, p_severity, p_summary, p_signal, coalesce(p_resources, '{}'), 'system') returning id into v_id;
  insert into ops.incident_events(incident_id, actor, kind, body) values (v_id, 'system', 'DECLARED', p_summary);
  insert into ops.security_alerts(dedupe_key, incident_id) values (p_key, v_id);
  return true;
end $$;

create function ops.security_alerts_due(p_limit integer)
returns table(dedupe_key text, incident_id uuid, severity text, title text, summary text, created_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.dedupe_key, i.id, i.severity, i.title, i.summary, a.created_at
    from ops.security_alerts a join ops.incidents i on i.id = a.incident_id
   where a.sent_at is null order by a.created_at limit p_limit;
$$;

create table ops.chain_state (
  key text primary key check (key ~ '^[a-z_]{2,32}$'),
  value jsonb not null,
  observed_at timestamptz not null
);
grant select, insert, update on ops.chain_state to obiba_worker;
grant select on ops.chain_state to obiba_ops;

create table ops.security_actions (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('FREEZE_ACCOUNT', 'STOP_CHANGES', 'FREEZE_BUSINESS')),
  target text not null check (length(target) between 2 and 128),
  reason text not null check (length(reason) between 3 and 1000),
  requested_by text not null,
  state text not null default 'REQUESTED' check (state in ('REQUESTED', 'SIGNED', 'DONE', 'FAILED')),
  until_ns numeric(20),
  nonce numeric(20),
  signature text check (signature ~ '^[A-Za-z0-9+/]{86}==$'),
  note text check (length(note) <= 200),
  tx_hash text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((kind = 'STOP_CHANGES') = (until_ns is null)),
  check (state not in ('SIGNED', 'DONE') or signature is not null)
);
create unique index security_actions_one_open on ops.security_actions(kind, target) where state in ('REQUESTED', 'SIGNED');
create index security_actions_recent on ops.security_actions(target, created_at desc);
alter table ops.security_actions enable row level security;
create policy ops_all on ops.security_actions for all to obiba_ops using (true) with check (true);
create policy guardian_read on ops.security_actions for select to obiba_guardian_ro using (true);
create policy worker_all on ops.security_actions for all to obiba_worker using (true) with check (true);
grant select, insert (id, kind, target, reason, requested_by, until_ns), update (state, nonce, signature, note, updated_at) on ops.security_actions to obiba_ops;
grant select on ops.security_actions to obiba_guardian_ro;
grant select, update (state, note, tx_hash, updated_at) on ops.security_actions to obiba_worker;

create function ops.observe_account_event(p_account text, p_event text, p_ref text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid text;
begin
  select a.uid into v_uid from chain.accounts a where a.account_id = p_account;
  if v_uid is null then return null; end if;
  if p_event = 'recovery_started' then
    if exists (select 1 from ops.recoveries r where r.account_id = p_account and r.status in ('SIGNED', 'SUBMITTED', 'PENDING_TIMELOCK', 'CANCEL_REQUESTED', 'COMPLETED') and r.updated_at > now() - interval '8 days') then return null; end if;
    perform ops.raise_security_alert('account:' || p_ref, 'CRITICAL', 'An account recovery started outside Obiba', p_account || ' started a recovery that no case asked for. Stop it before the waiting period ends.', 'contracts', array[p_account]);
    return v_uid;
  end if;
  if p_event = 'frozen' then
    if not exists (select 1 from ops.security_actions s where s.target = p_account and s.kind = 'FREEZE_ACCOUNT' and s.state in ('SIGNED', 'DONE') and s.created_at > now() - interval '1 day') then
      perform ops.raise_security_alert('account:' || p_ref, 'CRITICAL', 'An account was frozen outside the console', p_account || ' was frozen with the guardian key, but nobody asked for it here. Check the guardian key.', 'contracts', array[p_account]);
    end if;
    return null;
  end if;
  perform ops.raise_security_alert('account:' || p_ref, 'HIGH', case p_event when 'upgrade_scheduled' then 'A customer account upgrade is waiting' else 'A customer is replacing the guardian' end,
    p_account || case p_event when 'upgrade_scheduled' then ' scheduled new contract code.' else ' asked to replace the Obiba guardian.' end || ' Contact the customer. If it was not them, stop the change from their customer page.', 'contracts', array[p_account]);
  return v_uid;
end $$;

revoke all on function ops.observe_account_event(text, text, text), ops.cosign_treasury_order(uuid, text, text, text), ops.settle_treasury_recovery(uuid, integer), ops.holds_treasury_key(text, text),
  ops.raise_security_alert(text, text, text, text, text, text[]), ops.security_alerts_due(integer) from public;
grant execute on function ops.observe_account_event(text, text, text) to obiba_indexer;
grant execute on function ops.cosign_treasury_order(uuid, text, text, text) to obiba_app;
grant execute on function ops.holds_treasury_key(text, text) to obiba_app, obiba_guardian_ro;
grant execute on function ops.settle_treasury_recovery(uuid, integer), ops.security_alerts_due(integer) to obiba_worker;
grant execute on function ops.raise_security_alert(text, text, text, text, text, text[]) to obiba_worker, obiba_indexer;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'obiba_migrator') then
    grant select, insert on ops.incidents, ops.incident_events to obiba_migrator;
    grant usage on sequence ops.incident_events_id_seq to obiba_migrator;
    grant insert on audit.log to obiba_migrator;
  end if;
end $$;
