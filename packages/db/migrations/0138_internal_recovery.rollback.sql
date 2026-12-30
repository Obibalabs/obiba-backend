do $$
begin
  if exists (select 1 from ops.recovery_approvals) or exists (select 1 from ops.support_cases where status = 'ESCALATED') then
    raise exception 'internal recovery is in use';
  end if;
end $$;
drop trigger recovery_decision_chain on ops.guardian_decisions;
drop trigger recovery_log_chain on audit.log;
drop function audit.recovery_broken_at(jsonb);
drop function audit.recovery_head();
drop function audit.chain_recovery();
drop function audit.recovery_entry(bigint, text, bigint, text);
drop table audit.recovery_chain;
create or replace function ops.recovery_open(p_uid text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.recoveries r where r.uid = p_uid
                    and r.status in ('REQUESTED', 'SIGNED', 'SUBMITTED', 'PENDING_TIMELOCK', 'CANCEL_REQUESTED'))
      or exists (select 1 from ops.support_cases s where s.uid = p_uid and s.status in ('VERIFIED', 'APPROVED'));
$$;
create or replace function ops.support_case_app_guard() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if current_user = 'obiba_app' or exists (
    select 1 from pg_auth_members m join pg_roles g on g.oid = m.roleid join pg_roles u on u.oid = m.member
     where g.rolname = 'obiba_app' and u.rolname = current_user
  ) then
    if new.status <> 'CANCELLED' or old.status not in ('OPEN', 'VERIFIED', 'APPROVED') then
      raise exception 'the account holder can only cancel an open support case';
    end if;
  end if;
  return new;
end;
$$;
drop table ops.recovery_approvals;
revoke update (cancel_call) on ops.recoveries from obiba_ops;
drop index ops.support_cases_queue;
drop index ops.support_cases_one_open;
create unique index support_cases_one_open on ops.support_cases(uid) where status in ('OPEN', 'VERIFIED', 'APPROVED');
create index support_cases_queue on ops.support_cases(created_at) where status in ('OPEN', 'VERIFIED', 'APPROVED');
alter table ops.support_cases
  drop constraint support_cases_two_people,
  drop constraint support_cases_status_check,
  drop column told_at, drop column escalated_at, drop column escalated_reason, drop column cleared_by, drop column cleared_at,
  add constraint support_cases_status_check check (status in ('OPEN', 'VERIFIED', 'APPROVED', 'SUBMITTED', 'REJECTED', 'CANCELLED'));
