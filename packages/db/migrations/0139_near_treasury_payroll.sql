create table ops.treasury_businesses (
  business_id text primary key references ops.businesses(business_id),
  chain_id text not null unique check (chain_id ~ '^[0-9a-f]{32}$'),
  founder_uid text not null references identity.users(uid),
  founder_key text not null check (founder_key ~ '^[A-Za-z0-9+/]{44}$'),
  salt text not null check (salt ~ '^[0-9a-f]{32}$'),
  state text not null default 'REGISTERING' check (state in ('REGISTERING', 'ACTIVE')),
  policy_version integer not null default 1,
  chain_units numeric(39, 0) not null default 0 check (chain_units >= 0),
  credits bigint not null default 0,
  short_since timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table ops.treasury_orders (
  order_id text primary key check (order_id ~ '^[0-9a-f]{32}$'),
  run_id uuid not null unique,
  business_id text not null references ops.treasury_businesses(business_id),
  instruction_hash text not null,
  body jsonb not null check (jsonb_typeof(body) = 'object'),
  digest text not null unique check (digest ~ '^[0-9a-f]{64}$'),
  salt text not null check (salt ~ '^[0-9a-f]{64}$'),
  total_units numeric(39, 0) not null check (total_units > 0),
  state text not null default 'DRAFT' check (state in ('DRAFT', 'READY', 'FUNDING', 'SHIELDING', 'PAYING', 'RETURNING', 'CLOSING', 'DONE', 'VOID', 'REVIEW')),
  funded boolean not null default false,
  returned_units numeric(39, 0) not null default 0 check (returned_units >= 0),
  attempts integer not null default 0,
  note text check (note is null or note ~ '^[a-z_]{2,48}$'),
  next_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index treasury_orders_open on ops.treasury_orders(next_at) where state in ('READY', 'FUNDING', 'SHIELDING', 'PAYING', 'RETURNING', 'CLOSING');

create table ops.treasury_order_approvals (
  order_id text not null references ops.treasury_orders(order_id) on delete cascade,
  uid text not null references identity.users(uid),
  key text not null check (key ~ '^[A-Za-z0-9+/]{44}$'),
  approval jsonb not null,
  approved_at timestamptz not null default now(),
  primary key (order_id, uid),
  unique (order_id, key)
);

create table ops.treasury_order_lines (
  order_id text not null references ops.treasury_orders(order_id) on delete cascade,
  line_index integer not null check (line_index between 0 and 1023),
  payout_id uuid not null unique,
  employee_id uuid not null,
  recipient_uid text not null references identity.users(uid),
  units numeric(39, 0) not null check (units > 0),
  line jsonb not null,
  state text not null default 'WAITING' check (state in ('WAITING', 'PAID', 'FAILED', 'SKIPPED')),
  primary key (order_id, line_index),
  unique (order_id, employee_id)
);

create table ops.treasury_moves (
  id uuid primary key,
  order_id text not null references ops.treasury_orders(order_id),
  kind text not null check (kind in ('shield', 'line', 'return')),
  line_index integer,
  state text not null default 'QUOTED' check (state in ('QUOTED', 'SIGNED', 'SENT', 'SETTLED', 'RELEASED')),
  quote jsonb not null,
  payload text not null,
  signed jsonb,
  deposit_address text not null unique,
  deposit_memo text,
  amount_in numeric(39, 0) not null check (amount_in > 0),
  amount_out numeric(39, 0) not null check (amount_out > 0),
  expires_at timestamptz not null,
  intent_hash text,
  reason text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((kind = 'line') = (line_index is not null)),
  check (state in ('QUOTED', 'RELEASED') or signed is not null),
  foreign key (order_id, line_index) references ops.treasury_order_lines(order_id, line_index)
);
create unique index treasury_moves_one_live on ops.treasury_moves(order_id, kind, coalesce(line_index, -1)) where state <> 'RELEASED';

alter table ops.treasury_businesses enable row level security;
alter table ops.treasury_orders enable row level security;
alter table ops.treasury_order_approvals enable row level security;
alter table ops.treasury_order_lines enable row level security;
alter table ops.treasury_moves enable row level security;
create policy worker_all on ops.treasury_businesses for all to obiba_worker using (true) with check (true);
create policy worker_all on ops.treasury_orders for all to obiba_worker using (true) with check (true);
create policy worker_read on ops.treasury_order_approvals for select to obiba_worker using (true);
create policy worker_all on ops.treasury_order_lines for all to obiba_worker using (true) with check (true);
create policy worker_all on ops.treasury_moves for all to obiba_worker using (true) with check (true);
create policy ops_read on ops.treasury_businesses for select to obiba_ops using (true);
create policy ops_read on ops.treasury_orders for select to obiba_ops using (true);
create policy ops_read on ops.treasury_moves for select to obiba_ops using (true);
grant select, update (state, policy_version, updated_at) on ops.treasury_businesses to obiba_worker;
grant select, update (state, funded, returned_units, attempts, note, next_at, updated_at) on ops.treasury_orders to obiba_worker;
grant select on ops.treasury_order_approvals to obiba_worker;
grant select, update (state) on ops.treasury_order_lines to obiba_worker;
grant select, insert, update on ops.treasury_moves to obiba_worker;
grant select (business_id, chain_id, state, chain_units, short_since, updated_at) on ops.treasury_businesses to obiba_ops;
grant select (order_id, business_id, state, funded, attempts, note, next_at, created_at, updated_at) on ops.treasury_orders to obiba_ops;
grant select (id, order_id, kind, state, reason, expires_at, created_at, updated_at) on ops.treasury_moves to obiba_ops;

create function ops.near_payout_account(p_uid text)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select s.signer_id from ops.savings_earn_signers s join identity.users u on u.uid = s.uid
   where s.uid = p_uid and u.status = 'active' and s.signer_id ~ '^[0-9a-f]{64}$'
     and not ops.savings_earn_key_due(p_uid) and not ops.recovery_open(p_uid);
$$;

create function bridge.near_payout_recipients(p_uids text[])
returns table(uid text, account text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select u.uid, a.account from unnest(p_uids[1:1000]) u(uid)
    cross join lateral (select ops.near_payout_account(u.uid) as account) a where a.account is not null;
$$;

create function bridge.near_treasury(p_business_id text)
returns table(chain_id text, state text, policy_version integer, available_units text, founder_uid text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select t.chain_id, t.state, t.policy_version,
         coalesce((select sum(greatest(b.posted - b.held, 0)) from ledger.accounts a join ledger.balances b on b.account_id = a.id
                    where a.domain = 'REAL' and a.kind = 'TREASURY' and a.currency = 'USDC'
                      and a.ref in ('business_treasury_personal:' || t.business_id, 'business_treasury:' || t.business_id)), 0)::text, t.founder_uid
    from ops.treasury_businesses t where t.business_id = p_business_id;
$$;

create function bridge.near_order_approved(p_run_id uuid, p_instruction_hash text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.treasury_orders o join ops.treasury_order_approvals a on a.order_id = o.order_id
                  join ops.treasury_businesses t on t.business_id = o.business_id and t.founder_key = a.key
                 where o.run_id = p_run_id and o.instruction_hash = p_instruction_hash and o.state = 'DRAFT');
$$;

create function ops.near_treasury_view(p_business_id text, p_uid text)
returns table(chain_id text, state text, founder boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select t.chain_id, t.state, t.founder_uid = p_uid from ops.treasury_businesses t
   where t.business_id = p_business_id and ops.business_can(p_business_id, p_uid, 'business.view');
$$;

create function ops.register_near_treasury(p_business_id text, p_uid text, p_chain_id text, p_key text, p_salt text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_t ops.treasury_businesses;
begin
  if not exists (select 1 from ops.businesses b where b.business_id = p_business_id and b.owner_uid = p_uid) then return 'NOT_FOUND'; end if;
  if ops.recovery_open(p_uid) then return 'HELD'; end if;
  insert into ops.treasury_businesses(business_id, chain_id, founder_uid, founder_key, salt)
  values (p_business_id, p_chain_id, p_uid, p_key, p_salt) on conflict (business_id) do nothing;
  select * into v_t from ops.treasury_businesses t where t.business_id = p_business_id;
  return case when v_t.chain_id = p_chain_id and v_t.founder_key = p_key and v_t.salt = p_salt then 'OK' else 'CONFLICT' end;
end $$;

create function bridge.draft_treasury_order(p_run_id uuid, p_business_id text, p_instruction_hash text, p_body jsonb, p_digest text, p_salt text, p_lines jsonb)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_o ops.treasury_orders;
  v_total numeric;
begin
  if p_run_id is null or p_body is null or jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) not between 1 and 1024 then return 'INVALID'; end if;
  if not exists (select 1 from ops.treasury_businesses t where t.business_id = p_business_id and t.state = 'ACTIVE') then return 'NOT_READY'; end if;
  perform pg_advisory_xact_lock(hashtextextended('treasury_order:' || p_run_id, 0));
  select * into v_o from ops.treasury_orders o where o.run_id = p_run_id;
  if v_o.order_id is not null then
    if v_o.business_id <> p_business_id or v_o.instruction_hash <> p_instruction_hash or v_o.state <> 'DRAFT' then return 'CONFLICT'; end if;
    if (v_o.body->>'end_at_ns')::numeric > extract(epoch from now() + interval '1 day') * 1000000000
       and v_o.body->>'policy_version' = p_body->>'policy_version'
       and not exists (select 1 from ops.treasury_order_lines l where l.order_id = v_o.order_id and l.line->>'recipient' is distinct from ops.near_payout_account(l.recipient_uid)) then
      return 'KEPT';
    end if;
    delete from ops.treasury_order_approvals a where a.order_id = v_o.order_id;
    delete from ops.treasury_order_lines l where l.order_id = v_o.order_id;
    delete from ops.treasury_orders o where o.order_id = v_o.order_id;
  end if;
  select sum((l->>'units')::numeric) into v_total from jsonb_array_elements(p_lines) l;
  if v_total is distinct from (p_body->>'total')::numeric or p_body->>'route' is distinct from 'intents' or (p_body->>'max_runs')::integer is distinct from 1 then return 'INVALID'; end if;
  if exists (select 1 from jsonb_array_elements(p_lines) l
              where l->'line'->>'recipient' is distinct from ops.near_payout_account(l->>'uid')
                 or l->'line'->>'recipientType' is distinct from 'CONFIDENTIAL_INTENTS'
                 or l->'line'->>'amount' is distinct from l->>'units') then return 'RECIPIENT_UNAVAILABLE'; end if;
  insert into ops.treasury_orders(order_id, run_id, business_id, instruction_hash, body, digest, salt, total_units)
  values (p_body->>'order_id', p_run_id, p_business_id, p_instruction_hash, p_body, p_digest, p_salt, v_total);
  insert into ops.treasury_order_lines(order_id, line_index, payout_id, employee_id, recipient_uid, units, line)
  select p_body->>'order_id', (e.n - 1)::integer, (e.l->>'payoutId')::uuid, (e.l->>'employeeId')::uuid, e.l->>'uid', (e.l->>'units')::numeric, e.l->'line'
    from jsonb_array_elements(p_lines) with ordinality e(l, n);
  return 'OK';
end $$;

create function ops.treasury_order_challenge(p_run_id uuid, p_uid text)
returns table(order_id text, digest text, instruction_hash text, founder_key text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.order_id, o.digest, o.instruction_hash, t.founder_key from ops.treasury_orders o
    join ops.treasury_businesses t on t.business_id = o.business_id and t.founder_uid = p_uid
   where o.run_id = p_run_id and o.state = 'DRAFT' and ops.business_can(o.business_id, p_uid, 'payroll.approve');
$$;

create function ops.approve_treasury_order(p_run_id uuid, p_uid text, p_digest text, p_key text, p_approval jsonb)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_o ops.treasury_orders;
begin
  select * into v_o from ops.treasury_orders o where o.run_id = p_run_id for update;
  if v_o.order_id is null or not ops.business_can(v_o.business_id, p_uid, 'payroll.approve') then return 'NOT_FOUND'; end if;
  if v_o.state <> 'DRAFT' or v_o.digest <> p_digest or p_approval->>'key' is distinct from p_key then return 'CONFLICT'; end if;
  insert into ops.treasury_order_approvals(order_id, uid, key, approval) values (v_o.order_id, p_uid, p_key, p_approval)
    on conflict (order_id, uid) do update set key = excluded.key, approval = excluded.approval, approved_at = now();
  return 'OK';
end $$;

create function bridge.open_near_payout(p_payout_id uuid, p_business_id text, p_run_id uuid, p_employee_id uuid, p_recipient_uid text, p_units numeric)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_o ops.treasury_orders;
  v_l ops.treasury_order_lines;
  v_biz ops.businesses;
  v_accounts bigint[];
  v_free numeric[] := '{0,0}';
  v_from numeric[];
  v_lines jsonb;
  v_journal bigint;
  v_escrow bigint;
  i integer;
begin
  select * into v_o from ops.treasury_orders o where o.run_id = p_run_id and o.business_id = p_business_id for update;
  select * into v_l from ops.treasury_order_lines l where l.order_id = v_o.order_id and l.payout_id = p_payout_id;
  if v_l.payout_id is null then return 'INVALID'; end if;
  if v_l.employee_id <> p_employee_id or v_l.recipient_uid <> p_recipient_uid or v_l.units <> p_units then return 'CONFLICT'; end if;
  if exists (select 1 from ops.payroll_payouts p where p.payout_id = p_payout_id) then return 'OK'; end if;
  if v_o.state = 'VOID' then return upper(coalesce(v_o.note, 'conflict')); end if;
  if v_o.state <> 'DRAFT' then return 'CONFLICT'; end if;
  if not exists (select 1 from ops.treasury_order_approvals a where a.order_id = v_o.order_id) then
    update ops.treasury_orders set state = 'VOID', note = 'not_approved', updated_at = now() where order_id = v_o.order_id;
    return 'NOT_APPROVED';
  end if;
  select * into v_biz from ops.businesses b where b.business_id = p_business_id;
  perform pg_advisory_xact_lock(hashtextextended('treasury_payout:' || p_business_id, 0));
  if (select t.chain_units from ops.treasury_businesses t where t.business_id = p_business_id)
     < v_o.total_units + coalesce((select sum(x.total_units) from ops.treasury_orders x where x.business_id = p_business_id and x.state = 'READY'), 0) then
    update ops.treasury_orders set state = 'VOID', note = 'insufficient_backing', updated_at = now() where order_id = v_o.order_id;
    return 'INSUFFICIENT_BACKING';
  end if;
  v_accounts := array[ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || p_business_id, 'USDC'),
                      ledger.ensure_account('REAL', 'TREASURY', 'business_treasury:' || p_business_id, 'USDC')];
  for i in 1..2 loop
    perform 1 from ledger.balances b where b.account_id = v_accounts[i] for update;
    v_free[i] := coalesce((select greatest(b.posted - b.held, 0) from ledger.balances b where b.account_id = v_accounts[i]), 0);
  end loop;
  if v_free[1] + v_free[2] < v_o.total_units then
    update ops.treasury_orders set state = 'VOID', note = 'insufficient_backing', updated_at = now() where order_id = v_o.order_id;
    return 'INSUFFICIENT_BACKING';
  end if;
  v_escrow := ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC');
  for v_l in select * from ops.treasury_order_lines l where l.order_id = v_o.order_id order by l.line_index loop
    v_from := array[least(v_free[1], v_l.units), v_l.units - least(v_free[1], v_l.units)];
    v_lines := jsonb_build_array(jsonb_build_object('account_id', v_escrow, 'amount', v_l.units::text, 'currency', 'USDC'));
    for i in 1..2 loop
      if v_from[i] > 0 then
        v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_accounts[i], 'amount', (-v_from[i])::text, 'currency', 'USDC'));
        v_free[i] := v_free[i] - v_from[i];
      end if;
    end loop;
    v_journal := ledger.post_journal_internal('REAL', 'payroll_payout:' || v_l.payout_id, 'PAYROLL_ESCROW', v_lines,
      jsonb_build_object('business_id', p_business_id, 'payout_id', v_l.payout_id::text, 'run_id', p_run_id::text,
                         'counterparty_label', left(v_biz.name, 48) || ' Payroll', 'source', 'BUSINESS_PAYROLL', 'network', null, 'max_fee_units', '0'));
    insert into ops.payroll_payouts(payout_id, business_id, run_id, employee_id, recipient_uid, rail, units, max_fee_units, status, escrow_journal_id, provider_id)
    values (v_l.payout_id, p_business_id, p_run_id, v_l.employee_id, v_l.recipient_uid, 'CONFIDENTIAL', v_l.units, 0, 'PENDING', v_journal, 'near-confidential');
  end loop;
  update ops.treasury_orders set state = 'READY', next_at = now(), updated_at = now() where order_id = v_o.order_id;
  return 'OK';
end $$;

create function ops.start_treasury_order(p_order_id text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_o ops.treasury_orders;
  v_l record;
begin
  select * into v_o from ops.treasury_orders where order_id = p_order_id for update;
  if v_o.order_id is null then return 'NOT_FOUND'; end if;
  if v_o.state <> 'READY' then return v_o.state; end if;
  for v_l in select l.line_index, l.line, p as payout from ops.treasury_order_lines l join ops.payroll_payouts p on p.payout_id = l.payout_id
              where l.order_id = p_order_id order by l.line_index for update of p loop
    if (v_l.payout).status <> 'PENDING' then
      update ops.treasury_order_lines set state = 'SKIPPED' where order_id = p_order_id and line_index = v_l.line_index;
    elsif ops.near_payout_account((v_l.payout).recipient_uid) is distinct from v_l.line->>'recipient' then
      perform ops.payroll_refund(v_l.payout, 'FAILED', 'recipient_changed');
      update ops.treasury_order_lines set state = 'SKIPPED' where order_id = p_order_id and line_index = v_l.line_index;
    else
      update ops.payroll_payouts set status = 'SHIELDING', shield_claimed_at = now(), wait_reason = null, updated_at = now() where payout_id = (v_l.payout).payout_id;
    end if;
  end loop;
  if not exists (select 1 from ops.treasury_order_lines l where l.order_id = p_order_id and l.state = 'WAITING') then
    update ops.treasury_orders set state = 'VOID', updated_at = now() where order_id = p_order_id;
    return 'VOID';
  end if;
  update ops.treasury_businesses set chain_units = chain_units - v_o.total_units, updated_at = now() where business_id = v_o.business_id;
  update ops.treasury_orders set state = 'FUNDING', attempts = 0, updated_at = now() where order_id = p_order_id;
  return 'FUNDING';
end $$;

create function ops.settle_treasury_line(p_order_id text, p_line_index integer)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_l ops.treasury_order_lines;
  v_m ops.treasury_moves;
  v_p ops.payroll_payouts;
  v_journal bigint;
begin
  select * into v_l from ops.treasury_order_lines where order_id = p_order_id and line_index = p_line_index for update;
  if v_l.state = 'PAID' then return 'OK'; end if;
  select * into v_m from ops.treasury_moves where order_id = p_order_id and kind = 'line' and line_index = p_line_index and state = 'SETTLED';
  if v_l.state is distinct from 'WAITING' or v_m.id is null or v_m.amount_out < v_l.units then return 'UNPROVEN'; end if;
  select * into v_p from ops.payroll_payouts where payout_id = v_l.payout_id for update;
  if v_p.status <> 'SHIELDING' or v_p.provider_id is distinct from 'near-confidential' then return 'CONFLICT'; end if;
  v_journal := ledger.post_journal_internal('REAL', 'payroll_shield:' || v_p.payout_id, 'PAYROLL_TO_PRIVATE',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'payroll_escrow', 'USDC'), 'amount', (-v_p.units)::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'near_settlement', 'USDC'), 'amount', v_p.units::text, 'currency', 'USDC')),
    jsonb_build_object('business_id', v_p.business_id, 'payout_id', v_p.payout_id::text, 'run_id', v_p.run_id::text));
  update ops.payroll_payouts set status = 'COMPLETED', settle_journal_id = v_journal, completed_at = now(), updated_at = now() where payout_id = v_p.payout_id;
  update ops.treasury_order_lines set state = 'PAID' where order_id = p_order_id and line_index = p_line_index;
  return 'OK';
end $$;

create function ops.finish_treasury_order(p_order_id text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_o ops.treasury_orders;
  v_p ops.payroll_payouts;
  v_back numeric;
  v_lost numeric := 0;
  v_account bigint;
begin
  select * into v_o from ops.treasury_orders where order_id = p_order_id for update;
  if v_o.state = 'DONE' then return 'OK'; end if;
  if v_o.state is distinct from 'CLOSING' then return 'CONFLICT'; end if;
  if v_o.funded and exists (select 1 from ops.treasury_order_lines l where l.order_id = p_order_id and l.state = 'WAITING') then return 'CONFLICT'; end if;
  for v_p in select p.* from ops.payroll_payouts p join ops.treasury_order_lines l on l.payout_id = p.payout_id
              where l.order_id = p_order_id and l.state <> 'PAID' and p.status = 'SHIELDING' for update of p loop
    perform ops.payroll_refund(v_p, 'FAILED', 'payment_not_sent');
  end loop;
  update ops.treasury_order_lines set state = 'FAILED' where order_id = p_order_id and state = 'WAITING';
  if v_o.funded then
    v_back := v_o.returned_units;
    select v_o.total_units - coalesce(sum(l.units), 0) - v_back into v_lost from ops.treasury_order_lines l where l.order_id = p_order_id and l.state = 'PAID';
  else
    v_back := v_o.total_units;
  end if;
  if v_lost < 0 then return 'CONFLICT'; end if;
  if v_lost > 0 then
    select a.id into v_account from (values (1, 'business_treasury_personal:'), (2, 'business_treasury:')) k(n, prefix)
      cross join lateral (select ledger.ensure_account('REAL', 'TREASURY', k.prefix || v_o.business_id, 'USDC') as id) a
      join ledger.balances b on b.account_id = a.id where b.posted - b.held >= v_lost order by k.n limit 1;
    if v_account is null then return 'SHORT'; end if;
    perform ledger.post_journal_internal('REAL', 'near_treasury_fee:' || p_order_id, 'TREASURY_PAYOUT',
      jsonb_build_array(
        jsonb_build_object('account_id', v_account, 'amount', (-v_lost)::text, 'currency', 'USDC'),
        jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'near_settlement', 'USDC'), 'amount', v_lost::text, 'currency', 'USDC')),
      jsonb_build_object('business_id', v_o.business_id, 'run_id', v_o.run_id::text, 'counterparty_label', 'Payroll return fee', 'source', 'BUSINESS_PAYROLL'));
  end if;
  update ops.treasury_businesses set chain_units = chain_units + v_back, updated_at = now() where business_id = v_o.business_id;
  update ops.treasury_orders set state = 'DONE', updated_at = now() where order_id = p_order_id;
  return 'OK';
end $$;

create function ops.credit_near_treasury(p_business_id text, p_expected numeric, p_observed numeric)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_t ops.treasury_businesses;
  v_new numeric;
begin
  if p_observed is null or p_observed < 0 or p_observed <> trunc(p_observed) then return 'INVALID'; end if;
  select * into v_t from ops.treasury_businesses where business_id = p_business_id for update;
  if v_t.state is distinct from 'ACTIVE' then return 'NOT_READY'; end if;
  if v_t.chain_units is distinct from p_expected then return 'STALE'; end if;
  if exists (select 1 from ops.treasury_orders o where o.business_id = p_business_id and o.state in ('FUNDING', 'SHIELDING', 'PAYING', 'RETURNING', 'CLOSING', 'REVIEW')) then return 'BUSY'; end if;
  v_new := p_observed - v_t.chain_units;
  if v_new < 0 then
    update ops.treasury_businesses set short_since = coalesce(short_since, now()), updated_at = now() where business_id = p_business_id;
    return 'SHORT';
  end if;
  update ops.treasury_businesses set chain_units = p_observed, credits = credits + (v_new > 0)::integer, short_since = null, updated_at = now() where business_id = p_business_id;
  if v_new = 0 then return 'SAME'; end if;
  perform ledger.post_journal_internal('REAL', 'near_treasury_deposit:' || p_business_id || ':' || (v_t.credits + 1), 'DEPOSIT',
    jsonb_build_array(
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'TREASURY', 'business_treasury_personal:' || p_business_id, 'USDC'), 'amount', v_new::text, 'currency', 'USDC'),
      jsonb_build_object('account_id', ledger.ensure_account('REAL', 'CLEARING', 'near_settlement', 'USDC'), 'amount', (-v_new)::text, 'currency', 'USDC')),
    jsonb_build_object('business_id', p_business_id, 'source', 'NEAR_TREASURY'));
  return 'CREDITED';
end $$;

do $$
declare
  v_def text := pg_get_functiondef('bridge.claim_payroll_shield(uuid)'::regprocedure);
  v_new text := replace(v_def, 'v_p.provider_id = ''starknet-strk20''', 'v_p.provider_id in (''starknet-strk20'', ''near-confidential'')');
begin
  if v_new = v_def then raise exception 'claim_payroll_shield changed'; end if;
  execute v_new;
end $$;

revoke all on function ops.near_payout_account(text), bridge.near_order_approved(uuid, text), ops.near_treasury_view(text, text), bridge.near_payout_recipients(text[]), bridge.near_treasury(text), ops.register_near_treasury(text, text, text, text, text),
  bridge.draft_treasury_order(uuid, text, text, jsonb, text, text, jsonb), ops.treasury_order_challenge(uuid, text), ops.approve_treasury_order(uuid, text, text, text, jsonb),
  bridge.open_near_payout(uuid, text, uuid, uuid, text, numeric), ops.start_treasury_order(text), ops.settle_treasury_line(text, integer), ops.finish_treasury_order(text),
  ops.credit_near_treasury(text, numeric, numeric) from public;
grant execute on function bridge.near_payout_recipients(text[]), bridge.near_order_approved(uuid, text), bridge.near_treasury(text), bridge.draft_treasury_order(uuid, text, text, jsonb, text, text, jsonb),
  bridge.open_near_payout(uuid, text, uuid, uuid, text, numeric) to obiba_confidential_bridge;
grant execute on function ops.near_treasury_view(text, text), ops.register_near_treasury(text, text, text, text, text), ops.treasury_order_challenge(uuid, text), ops.approve_treasury_order(uuid, text, text, text, jsonb) to obiba_app;
grant execute on function ops.start_treasury_order(text), ops.settle_treasury_line(text, integer), ops.finish_treasury_order(text), ops.credit_near_treasury(text, numeric, numeric) to obiba_worker;
