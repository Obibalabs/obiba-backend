alter table ops.money_requests add column privacy text check (privacy in ('CONFIDENTIAL', 'PUBLIC'));

alter table ops.money_request_private_payments
  drop constraint money_request_private_payments_operation_id_check,
  alter column transfer_commitment drop not null,
  add column savings_operation_id uuid unique references starknet.strk20_operations(id),
  add constraint money_request_private_payments_operation_check check (
    case when savings_operation_id is null
      then operation_id ~ '^pt-[0-9a-f]{40}$' and transfer_commitment is not null
      else operation_id = 'sk-' || savings_operation_id::text and transfer_commitment is null end);

do $$
declare
  v_rel text;
begin
  if not exists (select 1 from pg_roles where rolname = 'obiba_migrator') then return; end if;
  foreach v_rel in array array['starknet.accounts', 'starknet.strk20_operations', 'starknet.strk20_note_reservations'] loop
    if (select pg_get_userbyid(c.relowner) from pg_class c where c.oid = v_rel::regclass) <> 'obiba_migrator' then
      execute format('grant select, update, delete on %s to obiba_migrator', v_rel);
      execute format('create policy request_payments on %s to obiba_migrator using (true) with check (true)', v_rel);
    end if;
  end loop;
end $$;

create function ops.release_lapsed_request_payments()
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_id uuid;
begin
  for v_id in
    select o.id from ops.money_request_private_payments x join starknet.strk20_operations o on o.id = x.savings_operation_id
     where x.status = 'PENDING' and o.state = 'PREPARED' and o.reservation_expires_at <= now()
     order by o.id for update of o skip locked
  loop
    update starknet.strk20_operations set state = 'EXPIRED', updated_at = now() where id = v_id;
    delete from starknet.strk20_note_reservations where operation_id = v_id;
  end loop;
end $$;
revoke all on function ops.release_lapsed_request_payments() from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'obiba_migrator') then
    grant execute on function ops.release_lapsed_request_payments() to obiba_migrator;
  end if;
end $$;

create or replace function ops.expire_money_requests()
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  pol ops.request_policy%rowtype;
  v_uid text;
begin
  perform ops.release_lapsed_request_payments();
  select * into pol from ops.request_policy limit 1;
  for v_uid in
    with expired as (
      update ops.money_requests m set status = 'EXPIRED', permission = 'EXPIRED', updated_at = now()
       where m.status = 'PENDING' and m.permission = 'ASKING' and m.created_at <= now() - pol.ask_ttl
      returning m.requester_uid
    )
    select distinct requester_uid from expired
  loop
    perform ops.evaluate_requester(v_uid);
  end loop;
  update ops.money_requests m set status = 'EXPIRED', updated_at = now()
   where m.status = 'PENDING' and m.permission in ('NOT_NEEDED', 'ALLOWED', 'ALLOWED_ONCE')
     and coalesce(m.opened_at, m.created_at) <= now() - pol.payable_ttl
     and not ops.money_request_in_flight(m.request_id);
end;
$$;

create function ops.create_money_request(p_request_id text, p_payer_uid text, p_amount numeric, p_note text, p_privacy text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_permission text;
begin
  v_permission := ops.create_money_request(p_request_id, p_payer_uid, p_amount, p_note);
  update ops.money_requests set privacy = p_privacy where request_id = p_request_id;
  return v_permission;
end;
$$;

create or replace function ops.payable_money_request(p_request_id text)
returns table(requester_account text, amount text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.requester_account, m.amount::text
    from ops.money_requests m, ops.request_policy pol
   where m.request_id = p_request_id
     and m.payer_uid = ops.current_uid()
     and m.status = 'PENDING'
     and m.privacy is distinct from 'CONFIDENTIAL'
     and m.permission in ('NOT_NEEDED', 'ALLOWED', 'ALLOWED_ONCE')
     and coalesce(m.opened_at, m.created_at) > now() - pol.payable_ttl
     and not exists (select 1 from ops.request_blocks b where b.blocker_uid = m.payer_uid and b.blocked_uid = m.requester_uid)
     and not ops.money_request_private_live(m.request_id);
$$;

create or replace function ops.money_request_submittable(p_op_id text)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_req ops.money_requests%rowtype;
  v_op ops.prepared_ops%rowtype;
begin
  select * into v_op from ops.prepared_ops p where p.op_id = p_op_id and p.uid = v_me;
  if not found then return false; end if;
  if v_op.money_request_id is null then return true; end if;
  select * into v_req from ops.money_requests m where m.request_id = v_op.money_request_id for update;
  return found
     and v_req.payer_uid = v_me
     and v_req.status = 'PENDING'
     and v_req.privacy is distinct from 'CONFIDENTIAL'
     and v_req.permission in ('NOT_NEEDED', 'ALLOWED', 'ALLOWED_ONCE')
     and coalesce(v_req.opened_at, v_req.created_at) > now() - (select pol.payable_ttl from ops.request_policy pol limit 1)
     and v_op.receiver = v_req.requester_account
     and v_op.amount = v_req.amount
     and not exists (select 1 from ops.request_blocks b where b.blocker_uid = v_req.payer_uid and b.blocked_uid = v_req.requester_uid)
     and not exists (select 1 from ops.prepared_ops p where p.money_request_id = v_req.request_id and p.op_id <> p_op_id and p.status in ('SUBMITTED', 'RELAYED', 'UNKNOWN', 'SETTLED'))
     and not ops.money_request_private_live(v_req.request_id);
end;
$$;

create function ops.guard_request_privacy()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if exists (select 1 from ops.money_requests m where m.request_id = new.money_request_id and m.privacy = 'CONFIDENTIAL') then
    raise exception 'REQUEST_PRIVACY';
  end if;
  return new;
end;
$$;
revoke all on function ops.guard_request_privacy() from public;
create trigger personal_payment_request_privacy before insert on ops.personal_payments
  for each row when (new.money_request_id is not null) execute function ops.guard_request_privacy();

create or replace function bridge.private_request_terms(p_request_id text, p_payer_uid text)
returns table(requester_uid text, amount text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.requester_uid, m.amount::text
    from ops.money_requests m, ops.request_policy pol
   where m.request_id = p_request_id
     and m.payer_uid = p_payer_uid
     and m.status = 'PENDING'
     and m.privacy is distinct from 'PUBLIC'
     and m.permission in ('NOT_NEEDED', 'ALLOWED', 'ALLOWED_ONCE')
     and coalesce(m.opened_at, m.created_at) > now() - pol.payable_ttl
     and not exists (select 1 from ops.request_blocks b where b.blocker_uid = m.payer_uid and b.blocked_uid = m.requester_uid)
     and not ops.money_request_in_flight(m.request_id);
$$;

create function ops.savings_request_payable(p_request_id text, p_recipient uuid, p_amount numeric)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if ops.current_uid() is null then return false; end if;
  perform ops.expire_money_requests();
  return exists (
    select 1 from bridge.private_request_terms(p_request_id, ops.current_uid()) t
      join starknet.accounts r on r.id = p_recipient and r.owner_uid = t.requester_uid
     where r.account_class = 'PERSONAL' and r.business_id is null and t.amount::numeric = p_amount);
end;
$$;

create function ops.begin_savings_request_payment(p_request_id text, p_operation_id uuid)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_op starknet.strk20_operations;
begin
  if v_me is null then return false; end if;
  perform 1 from ops.money_requests m where m.request_id = p_request_id and m.payer_uid = v_me for update;
  if not found then return false; end if;
  select o.* into v_op from starknet.strk20_operations o join starknet.accounts a on a.id = o.account_id
   where o.id = p_operation_id and a.owner_uid = v_me for update of o;
  if v_op.id is null or v_op.direction <> 'TRANSFER' then return false; end if;
  if exists (select 1 from ops.money_request_private_payments x
              where x.savings_operation_id = p_operation_id and x.request_id = p_request_id and x.payer_uid = v_me and x.status = 'PENDING') then
    return true;
  end if;
  if v_op.state <> 'PREPARED' or v_op.reservation_expires_at <= now()
     or exists (select 1 from ops.money_request_private_payments x where x.savings_operation_id = p_operation_id)
     or not ops.savings_request_payable(p_request_id, v_op.recipient_id, v_op.amount_units) then
    return false;
  end if;
  insert into ops.money_request_private_payments(operation_id, request_id, payer_uid, savings_operation_id)
  values ('sk-' || p_operation_id::text, p_request_id, v_me, p_operation_id);
  perform ops.request_audit(v_me, 'request.private_payment_started', p_request_id, jsonb_build_object('operation_id', 'sk-' || p_operation_id::text));
  return true;
end;
$$;

create function ops.follow_savings_request_payment()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.state in ('EXPIRED', 'REVERTED', 'SUPERSEDED') then
    perform bridge.fail_private_request_payment('sk-' || new.id::text);
  elsif new.state = 'RECONCILED' or new.l2_confirmed_at is not null then
    perform bridge.settle_private_request_payment('sk-' || new.id::text);
  end if;
  return null;
end;
$$;
revoke all on function ops.follow_savings_request_payment() from public;
create trigger money_request_savings_payment after update of state, l2_confirmed_at on starknet.strk20_operations
  for each row when (new.direction = 'TRANSFER') execute function ops.follow_savings_request_payment();

drop function ops.my_money_requests(integer);
create function ops.my_money_requests(p_limit integer)
returns table(request_id text, direction text, counterparty_name text, counterparty_handle text, counterparty_account text, amount text, note text, status text, permission text, paying boolean, created_at timestamptz, updated_at timestamptz, earlier_requests integer, privacy text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if ops.current_uid() is null then return; end if;
  perform ops.expire_money_requests();
  return query
  select r.request_id,
         case when r.requester_uid = ops.current_uid() then 'OUT' else 'IN' end,
         u.display_name, u.handle,
         case when r.requester_uid = ops.current_uid() then null else r.requester_account end,
         r.amount::text, r.note, r.status,
         case when r.requester_uid = ops.current_uid() and r.permission = 'BLOCKED' then 'NOT_ACCEPTED' else r.permission end,
         r.status = 'PENDING' and (
           exists (select 1 from ops.prepared_ops p where p.money_request_id = r.request_id and p.status in ('SUBMITTED', 'RELAYED', 'UNKNOWN'))
           or exists (select 1 from ops.money_request_private_payments x where x.request_id = r.request_id and x.status = 'PENDING')),
         r.created_at, r.updated_at,
         (select count(*)::integer from ops.money_requests e
           where e.requester_uid = r.requester_uid and e.payer_uid = r.payer_uid and e.created_at < r.created_at),
         r.privacy
    from ops.money_requests r
    join identity.users u on u.uid = case when r.requester_uid = ops.current_uid() then r.payer_uid else r.requester_uid end
   where r.requester_uid = ops.current_uid() or r.payer_uid = ops.current_uid()
   order by r.created_at desc
   limit least(greatest(p_limit, 1), 100);
end;
$$;

revoke all on function ops.create_money_request(text, text, numeric, text, text), ops.my_money_requests(integer),
  ops.savings_request_payable(text, uuid, numeric), ops.begin_savings_request_payment(text, uuid) from public;
grant execute on function ops.create_money_request(text, text, numeric, text, text), ops.my_money_requests(integer),
  ops.savings_request_payable(text, uuid, numeric), ops.begin_savings_request_payment(text, uuid) to obiba_app;
