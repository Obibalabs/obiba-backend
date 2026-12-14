create table ops.business_grants (
  role text not null check (role in ('admin', 'payroll_maker', 'payroll_checker', 'treasury_operator', 'viewer')),
  action text not null check (action ~ '^[a-z]+\.[a-z]+$'),
  primary key (role, action)
);

insert into ops.business_grants(role, action) values
  ('admin', 'business.view'), ('admin', 'members.view'), ('admin', 'members.manage'), ('admin', 'employees.invite'), ('admin', 'employees.remove'),
  ('admin', 'employees.view'), ('admin', 'compensation.set'), ('admin', 'payroll.prepare'), ('admin', 'payroll.approve'), ('admin', 'payroll.view'),
  ('admin', 'treasury.manage'), ('admin', 'audit.view'), ('admin', 'payments.view'), ('admin', 'links.manage'), ('admin', 'payments.refund'),
  ('payroll_maker', 'business.view'), ('payroll_maker', 'members.view'), ('payroll_maker', 'employees.invite'), ('payroll_maker', 'employees.view'),
  ('payroll_maker', 'compensation.set'), ('payroll_maker', 'payroll.prepare'), ('payroll_maker', 'payroll.approve'), ('payroll_maker', 'payroll.view'),
  ('payroll_checker', 'business.view'), ('payroll_checker', 'members.view'), ('payroll_checker', 'employees.view'), ('payroll_checker', 'payroll.approve'),
  ('payroll_checker', 'payroll.view'),
  ('treasury_operator', 'business.view'), ('treasury_operator', 'members.view'), ('treasury_operator', 'payroll.view'), ('treasury_operator', 'treasury.manage'),
  ('treasury_operator', 'payments.view'),
  ('viewer', 'business.view'), ('viewer', 'members.view'), ('viewer', 'employees.view'), ('viewer', 'payroll.view'), ('viewer', 'payments.view');

create table ops.business_members (
  business_id text not null references ops.businesses(business_id),
  uid text not null references identity.users(uid),
  role text not null check (role in ('admin', 'payroll_maker', 'payroll_checker', 'treasury_operator', 'viewer')),
  added_by text not null,
  added_at timestamptz not null default now(),
  primary key (business_id, uid)
);
create index business_members_by_uid on ops.business_members(uid);

alter table ops.businesses drop constraint businesses_owner_uid_key;
create index businesses_by_owner on ops.businesses(owner_uid);
alter table ops.businesses add column creation_key text check (creation_key ~ '^[0-9a-f]{32}$');
create unique index businesses_creation_key on ops.businesses(owner_uid, creation_key) where creation_key is not null;

grant select on ops.business_grants, ops.business_members to obiba_ops;

create function ops.business_owner_stays_admin()
returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.business_members := case when tg_op = 'DELETE' then old else new end;
begin
  if (tg_op = 'DELETE' or (tg_op = 'UPDATE' and new.role <> 'admin'))
     and exists (select 1 from ops.businesses b where b.business_id = v_row.business_id and b.owner_uid = v_row.uid) then
    raise exception 'BUSINESS_OWNER_ADMIN';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create trigger business_owner_stays_admin before update or delete on ops.business_members
  for each row execute function ops.business_owner_stays_admin();

create function ops.backfill_business_members()
returns integer
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_added integer;
begin
  insert into ops.business_members(business_id, uid, role, added_by, added_at)
  select b.business_id, b.owner_uid, 'admin', b.owner_uid, b.created_at
    from ops.businesses b
   where not exists (select 1 from ops.business_members m where m.business_id = b.business_id and m.uid = b.owner_uid);
  get diagnostics v_added = row_count;
  update ops.business_members m set role = 'admin'
    from ops.businesses b
   where b.business_id = m.business_id and b.owner_uid = m.uid and m.role <> 'admin';
  return v_added;
end;
$$;

select ops.backfill_business_members();

create function ops.business_can(p_business_id text, p_uid text, p_action text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from ops.business_members m join ops.business_grants g on g.role = m.role
     where m.business_id = p_business_id and m.uid = p_uid and g.action = p_action);
$$;

create function ops.business_actions(p_role text)
returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(g.action order by g.action), '[]'::jsonb) from ops.business_grants g where g.role = p_role;
$$;

create function ops.business_profile_json(b ops.businesses)
returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('businessId', b.business_id, 'name', b.name, 'legalName', b.legal_name, 'category', b.category, 'city', b.city,
    'supportEmail', b.support_email, 'prefix', b.prefix, 'ownerAccount', b.owner_account, 'since', to_char(b.created_at, 'YYYY-MM-DD'));
$$;

create function ops.my_businesses()
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('business', ops.business_profile_json(b), 'role', m.role, 'owner', b.owner_uid = v_me,
                                        'actions', ops.business_actions(m.role)) order by lower(b.name), b.business_id)
      from ops.business_members m join ops.businesses b on b.business_id = m.business_id
     where m.uid = v_me), '[]'::jsonb);
end;
$$;

create function ops.business_members_view(p_business_id text)
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if not ops.business_can(p_business_id, v_me, 'members.view') then raise exception 'BUSINESS_FORBIDDEN'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('uid', m.uid, 'displayName', u.display_name, 'handle', u.handle, 'role', m.role,
                                        'owner', b.owner_uid = m.uid, 'addedAt', m.added_at) order by (b.owner_uid = m.uid) desc, lower(u.display_name), m.uid)
      from ops.business_members m join identity.users u on u.uid = m.uid join ops.businesses b on b.business_id = m.business_id
     where m.business_id = p_business_id), '[]'::jsonb);
end;
$$;

create function ops.set_business_member(p_business_id text, p_handle text, p_role text)
returns table(uid text, display_name text, previous_role text, business_name text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare
  v_me text := ops.current_uid();
  v_business ops.businesses;
  v_target identity.users;
  v_current text;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if p_role is not null and p_role not in ('admin', 'payroll_maker', 'payroll_checker', 'treasury_operator', 'viewer') then raise exception 'BUSINESS_ROLE_INVALID'; end if;
  select * into v_business from ops.businesses b where b.business_id = p_business_id for update;
  if v_business.business_id is null or not ops.business_can(p_business_id, v_me, 'members.manage') then raise exception 'BUSINESS_FORBIDDEN'; end if;
  select * into v_target from identity.users u where u.handle = lower(p_handle);
  if v_target.uid is null then raise exception 'BUSINESS_MEMBER_UNKNOWN'; end if;
  select m.role into v_current from ops.business_members m where m.business_id = p_business_id and m.uid = v_target.uid for update;
  if v_target.uid = v_business.owner_uid and p_role is distinct from 'admin' then raise exception 'BUSINESS_OWNER_ADMIN'; end if;
  if v_current = 'admin' and p_role is distinct from 'admin'
     and (select count(*) from ops.business_members m where m.business_id = p_business_id and m.role = 'admin') <= 1 then
    raise exception 'BUSINESS_LAST_ADMIN';
  end if;
  if p_role is null then
    delete from ops.business_members m where m.business_id = p_business_id and m.uid = v_target.uid;
  else
    if v_target.status <> 'active' then raise exception 'BUSINESS_MEMBER_INACTIVE'; end if;
    insert into ops.business_members(business_id, uid, role, added_by) values (p_business_id, v_target.uid, p_role, v_me)
    on conflict (business_id, uid) do update set role = excluded.role;
  end if;
  return query select v_target.uid, v_target.display_name, v_current, v_business.name;
end;
$$;

drop function ops.create_business(text, text, text, text, text, text, text);

create function ops.create_business(p_business_id text, p_creation_key text, p_name text, p_legal_name text, p_category text, p_city text, p_support_email text, p_prefix text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_account text;
  v_existing text;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  perform pg_advisory_xact_lock(hashtext('ops.create_business:' || v_me));
  select b.business_id into v_existing from ops.businesses b where b.owner_uid = v_me and b.creation_key = p_creation_key;
  if v_existing is not null then return v_existing; end if;
  select a.account_id into v_account from chain.accounts a where a.uid = v_me and a.status = 'active';
  if v_account is null then raise exception 'COMMERCE_NO_ACCOUNT'; end if;
  if (select count(*) from ops.businesses b where b.owner_uid = v_me) >= 5 then raise exception 'BUSINESS_LIMIT'; end if;
  insert into ops.businesses(business_id, owner_uid, owner_account, name, legal_name, category, city, support_email, prefix, creation_key)
  values (p_business_id, v_me, v_account, p_name, p_legal_name, p_category, p_city, p_support_email, p_prefix, p_creation_key);
  insert into ops.business_members(business_id, uid, role, added_by) values (p_business_id, v_me, 'admin', v_me);
  return p_business_id;
end;
$$;

create function ops.business_overview(p_business_id text)
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_b ops.businesses;
  v_payments boolean;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  select * into v_b from ops.businesses b where b.business_id = p_business_id;
  if v_b.business_id is null or not ops.business_can(p_business_id, v_me, 'business.view') then raise exception 'BUSINESS_FORBIDDEN'; end if;
  v_payments := ops.business_can(p_business_id, v_me, 'payments.view');
  return jsonb_build_object(
    'business', ops.business_profile_json(v_b),
    'links', case when v_payments then coalesce((select jsonb_agg(ops.commerce_checkout_json(c) order by c.created_at desc) from ops.checkouts c where c.business_id = p_business_id), '[]'::jsonb) else null end,
    'payments', case when v_payments then coalesce((select jsonb_agg(ops.commerce_payment_json(p, v_me) order by p.created_at desc) from ops.checkout_payments p where p.business_id = p_business_id), '[]'::jsonb) else null end);
end;
$$;

create or replace function ops.my_commerce()
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  return jsonb_build_object(
    'requests', coalesce((select jsonb_agg(ops.commerce_checkout_json(c) order by c.expires_at) from ops.checkouts c where c.requested_uid = v_me and c.status = 'OPEN' and c.expires_at > now()), '[]'::jsonb),
    'purchases', coalesce((select jsonb_agg(ops.commerce_payment_json(p, v_me) order by p.created_at desc) from ops.checkout_payments p where p.payer_uid = v_me), '[]'::jsonb),
    'merchants', coalesce((select jsonb_agg(ops.commerce_business_json(b)) from ops.businesses b
                            where b.business_id in (select p.business_id from ops.checkout_payments p where p.payer_uid = v_me
                                                    union select c.business_id from ops.checkouts c where c.requested_uid = v_me and c.status = 'OPEN')), '[]'::jsonb));
end;
$$;

drop function ops.create_checkout(text, text, text, text, jsonb, numeric, numeric, numeric, timestamptz, text);

create function ops.create_checkout(p_business_id text, p_checkout_id text, p_code text, p_reference text, p_note text, p_items jsonb, p_amount numeric, p_rate numeric, p_usdc numeric, p_expires_at timestamptz, p_customer_uid text)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  if not ops.business_can(p_business_id, v_me, 'links.manage') then raise exception 'BUSINESS_FORBIDDEN'; end if;
  if p_customer_uid is not null and (p_customer_uid = v_me or not exists (
       select 1 from identity.users u join chain.accounts a on a.uid = u.uid where u.uid = p_customer_uid and u.status = 'active' and a.status = 'active')) then
    raise exception 'CHECKOUT_CUSTOMER_INVALID';
  end if;
  if exists (select 1 from ops.checkouts c where c.business_id = p_business_id and c.reference = p_reference and c.status = 'OPEN' and c.expires_at > now()) then
    raise exception 'CHECKOUT_REFERENCE_TAKEN';
  end if;
  update ops.checkouts set status = 'CANCELED' where business_id = p_business_id and reference = p_reference and status = 'OPEN' and expires_at <= now();
  insert into ops.checkouts(checkout_id, code, business_id, reference, note, items, amount, rate, usdc, expires_at, requested_uid)
  values (p_checkout_id, p_code, p_business_id, p_reference, p_note, p_items, p_amount, p_rate, p_usdc, p_expires_at, p_customer_uid);
end;
$$;

create or replace function ops.close_checkout(p_checkout_id text, p_action text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_c ops.checkouts;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  select * into v_c from ops.checkouts c where c.checkout_id = p_checkout_id for update;
  if v_c.checkout_id is null then raise exception 'CHECKOUT_NOT_FOUND'; end if;
  if p_action = 'CANCEL' and not ops.business_can(v_c.business_id, v_me, 'links.manage') then raise exception 'CHECKOUT_NOT_FOUND'; end if;
  if p_action = 'DECLINE' and v_c.requested_uid is distinct from v_me then raise exception 'CHECKOUT_NOT_FOUND'; end if;
  if v_c.status <> 'OPEN' or v_c.expires_at <= now() then return null; end if;
  update ops.checkouts set status = case when p_action = 'CANCEL' then 'CANCELED' else 'DECLINED' end where checkout_id = p_checkout_id;
  return case when p_action = 'CANCEL' then 'CANCELED' else 'DECLINED' end;
end;
$$;

create or replace function ops.refund_checkout_payment(p_refund_id text, p_payment_id text, p_amount numeric, p_reason text, p_complete_seconds integer)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_p ops.checkout_payments;
  v_refunded numeric;
begin
  if v_me is null then raise exception 'COMMERCE_UNAUTHENTICATED'; end if;
  select * into v_p from ops.checkout_payments p where p.payment_id = p_payment_id for update;
  if v_p.payment_id is null then return 'NOT_FOUND'; end if;
  if not ops.business_can(v_p.business_id, v_me, 'payments.refund') then return 'NOT_FOUND'; end if;
  if v_p.settles_at > now() then return 'PROCESSING'; end if;
  if p_amount <= 0 then return 'INVALID'; end if;
  select coalesce(sum(r.amount), 0) into v_refunded from ops.checkout_refunds r where r.payment_id = p_payment_id;
  if v_refunded + p_amount > v_p.amount then return 'TOO_MUCH'; end if;
  insert into ops.checkout_refunds(refund_id, payment_id, amount, usdc, reason, created_by, completes_at)
  values (p_refund_id, p_payment_id, p_amount, ceil((p_amount / v_p.amount) * v_p.usdc), p_reason, v_me, now() + make_interval(secs => p_complete_seconds));
  return 'OK';
end;
$$;

create or replace function ops.commerce_payment(p_payment_id text)
returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select ops.commerce_payment_json(p, ops.current_uid())
    from ops.checkout_payments p
   where p.payment_id = p_payment_id
     and ((ops.current_uid() is not null and (p.payer_uid = ops.current_uid() or ops.business_can(p.business_id, ops.current_uid(), 'payments.view')))
          or (p.payer_uid is null and p.created_at > now() - interval '10 minutes'));
$$;

create or replace function ops.public_checkout(p_key text)
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_c ops.checkouts;
  v_b ops.businesses;
  v_p ops.checkout_payments;
begin
  if p_key ~ '^[0-9a-f]{24}$' then
    select * into v_c from ops.checkouts c where c.checkout_id = p_key;
  elsif upper(p_key) ~ '^[A-HJ-NP-Z2-9]{6}$' then
    select * into v_c from ops.checkouts c where c.code = upper(p_key);
  end if;
  if v_c.checkout_id is null then return null; end if;
  select * into v_b from ops.businesses b where b.business_id = v_c.business_id;
  if v_c.payment_id is not null then select * into v_p from ops.checkout_payments p where p.payment_id = v_c.payment_id; end if;
  return jsonb_build_object(
    'checkout', ops.commerce_checkout_json(v_c),
    'business', ops.commerce_business_json(v_b),
    'own', v_me is not null and v_b.owner_uid = v_me,
    'forMe', v_c.requested_uid is null or v_c.requested_uid = v_me,
    'payment', case when v_p.payment_id is not null and v_me is not null
                     and (v_p.payer_uid = v_me or ops.business_can(v_b.business_id, v_me, 'payments.view'))
                    then ops.commerce_payment_json(v_p, v_me) else null end);
end;
$$;

create function bridge.business(p_business_id text)
returns table(name text, owner_uid text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select b.name, b.owner_uid from ops.businesses b where b.business_id = p_business_id;
$$;

create function bridge.business_access(p_business_id text, p_uid text)
returns table(role text, actions text[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.role, coalesce(array_agg(g.action order by g.action) filter (where g.action is not null), '{}')
    from ops.business_members m left join ops.business_grants g on g.role = m.role
   where m.business_id = p_business_id and m.uid = p_uid
   group by m.role;
$$;

create function bridge.business_members(p_business_id text)
returns table(uid text, role text, display_name text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.uid, m.role, u.display_name
    from ops.business_members m join identity.users u on u.uid = m.uid
   where m.business_id = p_business_id
   order by m.uid;
$$;

revoke all on function ops.business_owner_stays_admin(), ops.backfill_business_members(), ops.business_can(text, text, text), ops.business_actions(text),
  ops.business_profile_json(ops.businesses), ops.my_businesses(), ops.business_members_view(text), ops.set_business_member(text, text, text),
  ops.create_business(text, text, text, text, text, text, text, text), ops.business_overview(text),
  ops.create_checkout(text, text, text, text, text, jsonb, numeric, numeric, numeric, timestamptz, text) from public;
grant execute on function ops.my_businesses(), ops.business_members_view(text), ops.set_business_member(text, text, text),
  ops.create_business(text, text, text, text, text, text, text, text), ops.business_overview(text),
  ops.create_checkout(text, text, text, text, text, jsonb, numeric, numeric, numeric, timestamptz, text) to obiba_app;

revoke all on function bridge.business(text), bridge.business_access(text, text), bridge.business_members(text) from public;
grant execute on function bridge.business(text), bridge.business_access(text, text), bridge.business_members(text) to obiba_confidential_bridge;
