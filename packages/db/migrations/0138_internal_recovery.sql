do $$
declare c text;
begin
  for c in select conname from pg_constraint where conrelid = 'ops.support_cases'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%OPEN%' loop
    execute format('alter table ops.support_cases drop constraint %I', c);
  end loop;
end $$;
alter table ops.support_cases
  add constraint support_cases_status_check check (status in ('OPEN', 'VERIFIED', 'APPROVED', 'SUBMITTED', 'REJECTED', 'CANCELLED', 'ESCALATED')),
  add constraint support_cases_two_people check (status <> 'APPROVED' or lower(approved_by) <> lower(verified_by)) not valid,
  add column told_at timestamptz,
  add column escalated_at timestamptz,
  add column escalated_reason text check (escalated_reason in ('disputed', 'credentials_changed', 'earlier_dispute', 'account_changed')),
  add column cleared_by text,
  add column cleared_at timestamptz;
drop index ops.support_cases_one_open;
create unique index support_cases_one_open on ops.support_cases(uid) where status in ('OPEN', 'VERIFIED', 'APPROVED', 'ESCALATED');
drop index ops.support_cases_queue;
create index support_cases_queue on ops.support_cases(created_at) where status in ('OPEN', 'VERIFIED', 'APPROVED', 'ESCALATED');
grant update (told_at, escalated_at, escalated_reason, cleared_by, cleared_at) on ops.support_cases to obiba_ops;
grant update (cancel_call) on ops.recoveries to obiba_ops;

create or replace function ops.support_case_app_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if current_user = 'obiba_app' or exists (
    select 1 from pg_auth_members m join pg_roles g on g.oid = m.roleid join pg_roles u on u.oid = m.member
     where g.rolname = 'obiba_app' and u.rolname = current_user
  ) then
    if new.status <> 'CANCELLED' or old.status not in ('OPEN', 'VERIFIED', 'APPROVED', 'ESCALATED') then
      raise exception 'the account holder can only cancel an open support case';
    end if;
  end if;
  return new;
end;
$$;

create table ops.recovery_approvals (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references ops.support_cases(id),
  desk text not null check (desk in ('support', 'security')),
  staff text not null,
  desk_key text not null check (desk_key ~ '^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$'),
  nonce numeric(20) not null,
  decision jsonb not null,
  signature text not null check (signature ~ '^[A-Za-z0-9+/]{86}==$'),
  created_at timestamptz not null default now(),
  superseded_at timestamptz
);
create unique index recovery_approvals_live on ops.recovery_approvals(case_id, desk) where superseded_at is null;
alter table ops.recovery_approvals enable row level security;
create policy ops_all on ops.recovery_approvals for all to obiba_ops using (true) with check (true);
create policy worker_read on ops.recovery_approvals for select to obiba_worker using (true);
create policy guardian_read on ops.recovery_approvals for select to obiba_guardian_ro using (true);
grant select, insert, update (superseded_at) on ops.recovery_approvals to obiba_ops;
grant select on ops.recovery_approvals to obiba_worker, obiba_guardian_ro;

create or replace function ops.recovery_open(p_uid text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.recoveries r where r.uid = p_uid
                    and r.status in ('REQUESTED', 'SIGNED', 'SUBMITTED', 'PENDING_TIMELOCK', 'CANCEL_REQUESTED'))
      or exists (select 1 from ops.support_cases s where s.uid = p_uid and s.status in ('VERIFIED', 'APPROVED', 'ESCALATED'));
$$;

create table audit.recovery_chain (
  seq bigint primary key,
  source text not null check (source in ('log', 'guardian')),
  ref bigint not null,
  prev text not null,
  hash text not null unique,
  unique (source, ref)
);
create trigger recovery_chain_append_only before update or delete on audit.recovery_chain for each statement execute function infra.reject_mutation();
create trigger recovery_chain_no_truncate before truncate on audit.recovery_chain for each statement execute function infra.reject_mutation();

create function audit.recovery_entry(p_seq bigint, p_source text, p_ref bigint, p_prev text)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select encode(sha256(convert_to(jsonb_build_array('obiba-recovery-log/v1', p_seq, p_source, p_ref, p_prev, case p_source
    when 'log' then (select jsonb_build_array(extract(epoch from l.at)::text, l.actor, l.action, l.target, l.outcome, l.request_id, l.details) from audit.log l where l.id = p_ref)
    else (select jsonb_build_array(extract(epoch from d.decided_at)::text, d.op_id, d.uid, d.outcome, d.rules) from ops.guardian_decisions d where d.id = p_ref) end)::text, 'UTF8')), 'hex');
$$;

create function audit.chain_recovery()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_seq bigint;
  v_prev text;
begin
  perform pg_advisory_xact_lock(731205);
  select c.seq, c.hash into v_seq, v_prev from audit.recovery_chain c order by c.seq desc limit 1;
  v_seq := coalesce(v_seq, 0) + 1;
  v_prev := coalesce(v_prev, repeat('0', 64));
  insert into audit.recovery_chain(seq, source, ref, prev, hash) values (v_seq, tg_argv[0], new.id, v_prev, audit.recovery_entry(v_seq, tg_argv[0], new.id, v_prev));
  return null;
end;
$$;
create trigger recovery_log_chain after insert on audit.log for each row
  when (new.action like 'recovery.%' or new.action like 'support_case.%' or new.action = 'savings.recovery') execute function audit.chain_recovery('log');
create trigger recovery_decision_chain after insert on ops.guardian_decisions for each row
  when (new.op_id like 'recovery:%' or new.op_id like 'recovery-cancel:%' or new.op_id like 'vault:%' or new.op_id like 'savings-recovery:%') execute function audit.chain_recovery('guardian');

create function audit.recovery_head()
returns table(seq text, hash text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.seq::text, c.hash from audit.recovery_chain c order by c.seq desc limit 1;
$$;

create function audit.recovery_broken_at(p_heads jsonb default '[]')
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select min(x.seq)::text from (
    select c.seq from (select c.*, lag(c.hash, 1, repeat('0', 64)) over (order by c.seq) as before, row_number() over (order by c.seq) as place from audit.recovery_chain c) c
     where c.seq <> c.place or c.prev <> c.before or c.hash <> audit.recovery_entry(c.seq, c.source, c.ref, c.prev)
    union all
    select (h->>'seq')::bigint from jsonb_array_elements(p_heads) h
     where not exists (select 1 from audit.recovery_chain c where c.seq = (h->>'seq')::bigint and c.hash = h->>'hash')
    union all
    select 0 from audit.log l where (l.action like 'recovery.%' or l.action like 'support_case.%' or l.action = 'savings.recovery')
       and l.id > (select min(c.ref) from audit.recovery_chain c where c.source = 'log')
       and not exists (select 1 from audit.recovery_chain c where c.source = 'log' and c.ref = l.id)
  ) x;
$$;
revoke all on audit.recovery_chain from public;
revoke all on function audit.recovery_entry(bigint, text, bigint, text), audit.chain_recovery(), audit.recovery_head(), audit.recovery_broken_at(jsonb) from public;
grant execute on function audit.recovery_head(), audit.recovery_broken_at(jsonb) to obiba_ops;
