create table ops.money_request_private_payments (
  operation_id text primary key check (operation_id ~ '^pt-[0-9a-f]{40}$'),
  request_id text not null references ops.money_requests(request_id),
  payer_uid text not null references identity.users(uid),
  transfer_commitment text not null check (transfer_commitment ~ '^[0-9a-f]{128}$'),
  status text not null default 'PENDING' check (status in ('PENDING', 'SETTLED', 'FAILED')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index money_request_private_payments_live on ops.money_request_private_payments(request_id) where status in ('PENDING', 'SETTLED');
create unique index money_request_private_payments_commitment on ops.money_request_private_payments(transfer_commitment) where status in ('PENDING', 'SETTLED');
alter table ops.money_request_private_payments enable row level security;
create policy ops_read on ops.money_request_private_payments for select to obiba_ops using (true);
grant select on ops.money_request_private_payments to obiba_ops;

create function ops.money_request_private_live(p_request_id text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.money_request_private_payments x where x.request_id = p_request_id and x.status in ('PENDING', 'SETTLED'));
$$;

create function ops.money_request_in_flight(p_request_id text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.prepared_ops p where p.money_request_id = p_request_id and p.status in ('SUBMITTED', 'RELAYED', 'UNKNOWN', 'SETTLED'))
      or ops.money_request_private_live(p_request_id);
$$;

revoke all on function ops.money_request_private_live(text), ops.money_request_in_flight(text) from public;

create or replace function ops.expire_money_requests()
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  pol ops.request_policy%rowtype;
  v_uid text;
begin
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

create or replace function ops.respond_money_request(p_request_id text, p_decision text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_row ops.money_requests%rowtype;
begin
  if v_me is null or p_decision not in ('ALLOW', 'ALLOW_ONCE', 'BLOCK') then raise exception 'invalid decision'; end if;
  perform ops.expire_money_requests();
  select * into v_row from ops.money_requests m where m.request_id = p_request_id for update;
  if not found or v_row.payer_uid <> v_me then raise exception 'REQUEST_NOT_FOUND'; end if;
  if v_row.status <> 'PENDING' then raise exception 'REQUEST_CLOSED'; end if;

  if p_decision = 'BLOCK' then
    if ops.money_request_in_flight(p_request_id) then
      raise exception 'REQUEST_PAYING';
    end if;
    insert into ops.request_blocks(blocker_uid, blocked_uid) values (v_me, v_row.requester_uid) on conflict do nothing;
    update ops.request_permissions p set status = 'REVOKED', revoked_by = v_me, revoked_at = now()
     where p.user_a = least(v_me, v_row.requester_uid) and p.user_b = greatest(v_me, v_row.requester_uid) and p.status = 'ALLOWED';
    update ops.money_requests m set status = 'DECLINED', permission = 'BLOCKED', updated_at = now()
     where m.requester_uid = v_row.requester_uid and m.payer_uid = v_me and m.status = 'PENDING'
       and not ops.money_request_in_flight(m.request_id);
    perform ops.request_audit(v_me, 'request.block', v_row.requester_uid, jsonb_build_object('request_id', p_request_id));
    perform ops.evaluate_requester(v_row.requester_uid);
    return 'BLOCKED';
  end if;

  if v_row.permission <> 'ASKING' then raise exception 'REQUEST_NOT_ASKING'; end if;

  if p_decision = 'ALLOW' then
    insert into ops.request_permissions(user_a, user_b, status, granted_by)
    values (least(v_me, v_row.requester_uid), greatest(v_me, v_row.requester_uid), 'ALLOWED', v_me)
    on conflict (user_a, user_b) do update set status = 'ALLOWED', granted_by = excluded.granted_by, granted_at = now(), revoked_by = null, revoked_at = null;
    update ops.money_requests set permission = 'ALLOWED', opened_at = now(), updated_at = now() where request_id = p_request_id;
    perform ops.request_audit(v_me, 'request_permission.grant', v_row.requester_uid, jsonb_build_object('request_id', p_request_id));
    return 'ALLOWED';
  end if;

  update ops.money_requests set permission = 'ALLOWED_ONCE', opened_at = now(), updated_at = now() where request_id = p_request_id;
  perform ops.request_audit(v_me, 'request_permission.allow_once', v_row.requester_uid, jsonb_build_object('request_id', p_request_id));
  return 'ALLOWED_ONCE';
end;
$$;

create or replace function ops.close_money_request(p_request_id text, p_action text)
returns table(status text, notify_uid text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_row ops.money_requests%rowtype;
begin
  perform ops.expire_money_requests();
  select * into v_row from ops.money_requests r where r.request_id = p_request_id for update;
  if not found or v_row.status <> 'PENDING' then return; end if;
  if ops.money_request_in_flight(p_request_id) then return; end if;
  if p_action = 'DECLINE' and v_row.payer_uid = v_me and v_row.permission in ('NOT_NEEDED', 'ALLOWED', 'ALLOWED_ONCE') then
    update ops.money_requests set status = 'DECLINED', updated_at = now() where request_id = p_request_id;
    insert into ops.notifications(uid, kind, ref) values (v_row.requester_uid, 'MONEY_REQUEST_DECLINED', p_request_id) on conflict do nothing;
    if v_row.permission <> 'NOT_NEEDED' then perform ops.evaluate_requester(v_row.requester_uid); end if;
    return query select 'DECLINED'::text, v_row.requester_uid;
  elsif p_action = 'CANCEL' and v_row.requester_uid = v_me then
    update ops.money_requests set status = 'CANCELLED', updated_at = now() where request_id = p_request_id;
    return query select 'CANCELLED'::text, v_row.payer_uid;
  end if;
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
     and v_req.permission in ('NOT_NEEDED', 'ALLOWED', 'ALLOWED_ONCE')
     and coalesce(v_req.opened_at, v_req.created_at) > now() - (select pol.payable_ttl from ops.request_policy pol limit 1)
     and v_op.receiver = v_req.requester_account
     and v_op.amount = v_req.amount
     and not exists (select 1 from ops.request_blocks b where b.blocker_uid = v_req.payer_uid and b.blocked_uid = v_req.requester_uid)
     and not exists (select 1 from ops.prepared_ops p where p.money_request_id = v_req.request_id and p.op_id <> p_op_id and p.status in ('SUBMITTED', 'RELAYED', 'UNKNOWN', 'SETTLED'))
     and not ops.money_request_private_live(v_req.request_id);
end;
$$;

create or replace function ops.my_money_requests(p_limit integer)
returns table(request_id text, direction text, counterparty_name text, counterparty_handle text, counterparty_account text, amount text, note text, status text, permission text, paying boolean, created_at timestamptz, updated_at timestamptz, earlier_requests integer)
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
           where e.requester_uid = r.requester_uid and e.payer_uid = r.payer_uid and e.created_at < r.created_at)
    from ops.money_requests r
    join identity.users u on u.uid = case when r.requester_uid = ops.current_uid() then r.payer_uid else r.requester_uid end
   where r.requester_uid = ops.current_uid() or r.payer_uid = ops.current_uid()
   order by r.created_at desc
   limit least(greatest(p_limit, 1), 100);
end;
$$;

create function bridge.private_request_terms(p_request_id text, p_payer_uid text)
returns table(requester_uid text, amount text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.requester_uid, m.amount::text
    from ops.money_requests m, ops.request_policy pol
   where m.request_id = p_request_id
     and m.payer_uid = p_payer_uid
     and m.status = 'PENDING'
     and m.permission in ('NOT_NEEDED', 'ALLOWED', 'ALLOWED_ONCE')
     and coalesce(m.opened_at, m.created_at) > now() - pol.payable_ttl
     and not exists (select 1 from ops.request_blocks b where b.blocker_uid = m.payer_uid and b.blocked_uid = m.requester_uid)
     and not ops.money_request_in_flight(m.request_id);
$$;

create function bridge.begin_private_request_payment(p_request_id text, p_payer_uid text, p_operation_id text, p_requester_uid text, p_amount text, p_commitment text)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_req ops.money_requests%rowtype;
begin
  perform ops.expire_money_requests();
  select * into v_req from ops.money_requests m where m.request_id = p_request_id for update;
  if not found or v_req.payer_uid <> p_payer_uid or v_req.requester_uid <> p_requester_uid or v_req.amount::text <> p_amount then return false; end if;
  if exists (select 1 from ops.money_request_private_payments x
              where x.operation_id = p_operation_id and x.request_id = p_request_id and x.payer_uid = p_payer_uid
                and x.transfer_commitment = p_commitment and x.status = 'PENDING') then
    return true;
  end if;
  if not exists (select 1 from bridge.private_request_terms(p_request_id, p_payer_uid))
     or exists (select 1 from ops.money_request_private_payments x where x.operation_id = p_operation_id)
     or exists (select 1 from ops.money_request_private_payments x where x.transfer_commitment = p_commitment and x.status in ('PENDING', 'SETTLED')) then
    return false;
  end if;
  insert into ops.money_request_private_payments(operation_id, request_id, payer_uid, transfer_commitment) values (p_operation_id, p_request_id, p_payer_uid, p_commitment);
  perform ops.request_audit(p_payer_uid, 'request.private_payment_started', p_request_id, jsonb_build_object('operation_id', p_operation_id));
  return true;
end;
$$;

create function bridge.fail_private_request_payment(p_operation_id text)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_request text;
begin
  update ops.money_request_private_payments set status = 'FAILED', updated_at = now()
   where operation_id = p_operation_id and status = 'PENDING'
  returning request_id into v_request;
  if v_request is null then return false; end if;
  perform ops.request_audit('system', 'request.private_payment_failed', v_request, jsonb_build_object('operation_id', p_operation_id));
  return true;
end;
$$;

create function bridge.settle_private_request_payment(p_operation_id text)
returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_pay ops.money_request_private_payments%rowtype;
  v_req ops.money_requests%rowtype;
begin
  select * into v_pay from ops.money_request_private_payments x where x.operation_id = p_operation_id for update;
  if not found then return false; end if;
  if v_pay.status = 'SETTLED' then return true; end if;
  select * into v_req from ops.money_requests m where m.request_id = v_pay.request_id for update;
  if v_pay.status <> 'PENDING' or v_req.status <> 'PENDING' or v_req.payer_uid <> v_pay.payer_uid then
    perform ops.request_audit('system', 'request.settle_rejected', v_req.request_id, jsonb_build_object('operation_id', p_operation_id, 'reason', 'private payment does not match request'));
    return false;
  end if;
  update ops.money_requests set status = 'PAID', paid_op_id = p_operation_id, updated_at = now() where ops.money_requests.request_id = v_req.request_id;
  update ops.money_request_private_payments set status = 'SETTLED', updated_at = now() where operation_id = p_operation_id;
  insert into ops.notifications(uid, kind, ref) values (v_req.requester_uid, 'MONEY_REQUEST_PAID', v_req.request_id) on conflict do nothing;
  perform ops.request_audit('system', 'request.private_payment_settled', v_req.request_id, jsonb_build_object('operation_id', p_operation_id));
  insert into infra.outbox(topic, payload)
  select 'notify.email', jsonb_build_object('uid', v_req.requester_uid, 'kind', 'MONEY_REQUEST_PAID', 'ref', null,
           'dedupe', 'money-request:' || v_req.request_id || ':paid',
           'data', jsonb_build_object('requestId', v_req.request_id, 'name', u.display_name, 'handle', u.handle, 'units', v_req.amount::text,
                                      'decimals', 6, 'currency', 'USDC', 'note', v_req.note, 'firstTime', false,
                                      'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    from identity.users u where u.uid = v_req.payer_uid;
  return true;
end;
$$;

revoke all on function bridge.private_request_terms(text, text), bridge.begin_private_request_payment(text, text, text, text, text, text),
  bridge.fail_private_request_payment(text), bridge.settle_private_request_payment(text) from public;
grant execute on function bridge.private_request_terms(text, text), bridge.begin_private_request_payment(text, text, text, text, text, text),
  bridge.fail_private_request_payment(text), bridge.settle_private_request_payment(text) to obiba_confidential_bridge;
