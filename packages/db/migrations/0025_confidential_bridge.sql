do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'obiba_confidential_bridge') then create role obiba_confidential_bridge nologin; end if;
end $$;

create schema if not exists bridge;
revoke all on schema bridge from public;
grant usage on schema bridge to obiba_confidential_bridge;

create function bridge.profile(p_uid text)
returns table(handle text, display_name text, active boolean, verified_phone text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select u.handle, u.display_name, u.status = 'active',
         case when u.phone_verified_at is not null then u.phone_e164 end
    from identity.users u
   where u.uid = p_uid;
$$;

create function bridge.enqueue_email(p_job jsonb)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_kind text := p_job->>'kind';
begin
  if v_kind is null or v_kind not in ('EMPLOYEE_INVITED', 'EMPLOYEE_INVITATION_WITHDRAWN', 'EMPLOYEE_LINKED', 'EMPLOYEE_ONBOARDED',
                                      'EMPLOYEE_ACTION_REQUIRED', 'EMPLOYEE_UNLINKED', 'BUSINESS_ROLE_CHANGED', 'PAYROLL_APPROVAL_REQUIRED',
                                      'PAYROLL_DECIDED', 'PAYROLL_PAID', 'PAYROLL_SETTLED', 'PAYROLL_FAILED', 'ACCOUNT_SECURITY_CHANGED') then
    raise exception 'email kind not allowed' using errcode = 'check_violation';
  end if;
  if coalesce(p_job->>'dedupe', '') !~ '^confidential:[A-Za-z0-9:_-]{8,160}$' then
    raise exception 'dedupe key required' using errcode = 'check_violation';
  end if;
  if (p_job ? 'uid') = (p_job ? 'email') then
    raise exception 'exactly one recipient' using errcode = 'check_violation';
  end if;
  if p_job ? 'email' and v_kind not in ('EMPLOYEE_INVITED', 'EMPLOYEE_INVITATION_WITHDRAWN') then
    raise exception 'this email must be addressed to a user' using errcode = 'check_violation';
  end if;
  if p_job ? 'uid' and not exists (select 1 from identity.users u where u.uid = p_job->>'uid') then
    raise exception 'unknown user' using errcode = 'foreign_key_violation';
  end if;
  insert into infra.outbox(topic, payload) values ('notify.email', p_job);
end;
$$;

revoke all on function bridge.profile(text) from public;
revoke all on function bridge.enqueue_email(jsonb) from public;
grant execute on function bridge.profile(text) to obiba_confidential_bridge;
grant execute on function bridge.enqueue_email(jsonb) to obiba_confidential_bridge;

create function bridge.resolve_handle(p_handle text)
returns table(uid text, handle text, display_name text, active boolean, verified_phone text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select u.uid, u.handle, u.display_name, u.status = 'active', null::text
    from identity.users u
   where u.handle = lower(p_handle) and u.status = 'active';
$$;

revoke all on function bridge.resolve_handle(text) from public;
grant execute on function bridge.resolve_handle(text) to obiba_confidential_bridge;
