create table ops.employer_reviews (
  id bigserial primary key,
  business_id text not null references ops.businesses(business_id),
  decision text not null check (decision in ('VERIFIED', 'WITHDRAWN')),
  name text not null,
  legal_name text not null,
  note text not null check (length(note) between 8 and 300 and note !~ '[\r\n<>]'),
  staff text not null check (length(staff) between 3 and 254),
  created_at timestamptz not null default now()
);
create index employer_reviews_latest on ops.employer_reviews(business_id, id desc);

create table ops.business_controllers (
  id bigserial primary key,
  business_id text not null references ops.businesses(business_id),
  uid text not null references identity.users(uid),
  since timestamptz not null,
  until timestamptz,
  check (until is null or until >= since)
);
create unique index business_controllers_open on ops.business_controllers(business_id, uid) where until is null;
create index business_controllers_by_uid on ops.business_controllers(uid, business_id);

insert into ops.business_controllers(business_id, uid, since)
select m.business_id, m.uid, least(m.added_at, b.created_at)
  from ops.business_members m join ops.businesses b on b.business_id = m.business_id
 where m.role = 'admin';

create function ops.track_business_controllers()
returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op <> 'INSERT' and old.role = 'admin' and (tg_op = 'DELETE' or new.role <> 'admin') then
    update ops.business_controllers set until = greatest(now(), since)
     where business_id = old.business_id and uid = old.uid and until is null;
  end if;
  if tg_op <> 'DELETE' and new.role = 'admin' and (tg_op = 'INSERT' or old.role <> 'admin') then
    insert into ops.business_controllers(business_id, uid, since) values (new.business_id, new.uid, now())
    on conflict (business_id, uid) where until is null do nothing;
  end if;
  return null;
end $$;
create trigger business_members_control after insert or update of role or delete on ops.business_members
  for each row execute function ops.track_business_controllers();

create function ops.append_only()
returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = 'check_violation';
end $$;
create trigger employer_reviews_append_only before update or delete on ops.employer_reviews
  for each row execute function ops.append_only();

create function ops.employer_verified(p_business_id text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((
    select r.decision = 'VERIFIED' and r.name = b.name and r.legal_name = b.legal_name
      from ops.employer_reviews r join ops.businesses b on b.business_id = r.business_id
     where r.business_id = p_business_id
     order by r.id desc limit 1), false);
$$;

create function ops.payroll_settlement_problem(p ops.payroll_payouts)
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
    when p.rail <> 'PUBLIC_ACCOUNT' and (p.tx_hash is null or not exists (
      select 1 from ledger.entries e join ledger.accounts a on a.id = e.account_id
       where e.journal_id = p.settle_journal_id and a.ref = 'payroll_escrow' and e.currency = 'USDC'
      having sum(e.amount) <= -p.units)) then 'ledger'
    when p.rail = 'CONFIDENTIAL' and p.shield_batch is null then 'ledger'
    when p.rail = 'EXTERNAL_WALLET' and not exists (
      select 1 from ops.personal_withdrawals w
       where w.payroll_payout_id = p.payout_id and w.state = 'COMPLETED' and w.refund_journal_id is null) then 'ledger'
  end;
$$;

create function ops.salary_evidence_for(p_uid text, p_wallets text[])
returns table(payout_id uuid, run_id uuid, employee_id uuid, business_id text, rail text, network text, destination text, units numeric, settled_at timestamptz, problem text, employer text, employer_legal text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with mine as (
    select p.* from ops.payroll_payouts p where p.recipient_uid = p_uid
    union all
    select p.* from ops.payroll_payouts p
     where p.rail = 'EXTERNAL_WALLET' and p.network in ('starknet-sepolia', 'starknet')
       and exists (select 1 from starknet.accounts a
                    where a.owner_uid = p_uid and a.account_class = 'PERSONAL' and a.business_id is null and a.created_at <= p.created_at
                      and '0x' || lpad(substr(a.smart_account_address, 3), 64, '0') = p.destination)
    union all
    select p.* from ops.payroll_payouts p
     where p.rail = 'EXTERNAL_WALLET' and p.network in ('stellar-testnet', 'stellar-mainnet')
       and p.destination = any(coalesce(p_wallets, '{}'::text[]))
  )
  select m.payout_id, m.run_id, m.employee_id, m.business_id, m.rail, m.network, m.destination, m.units, m.completed_at,
         coalesce(
           ops.payroll_settlement_problem(row(m.*)::ops.payroll_payouts),
           case
             when not ops.employer_verified(m.business_id) then 'employer_unverified'
             when exists (select 1 from ops.businesses b where b.business_id = m.business_id and b.owner_uid = p_uid)
               or exists (select 1 from ops.business_controllers c where c.business_id = m.business_id and c.uid = p_uid
                            and c.since <= m.completed_at and (c.until is null or c.until > m.completed_at - interval '180 days')) then 'own_business'
             when exists (select 1 from ops.treasury_fundings f where f.business_id = m.business_id and f.created_by = p_uid
                            and f.state = 'COMPLETED' and f.created_at between m.completed_at - interval '180 days' and m.completed_at) then 'self_funded'
           end),
         employer.name, employer.legal_name
    from mine m join ops.businesses employer on employer.business_id = m.business_id
   where coalesce(m.completed_at, m.created_at) > now() - interval '400 days'
   order by m.completed_at nulls last, m.payout_id;
$$;

create function ops.my_salary_evidence(p_wallets text[])
returns table(payout_id uuid, run_id uuid, employee_id uuid, business_id text, rail text, network text, destination text, units numeric, settled_at timestamptz, problem text, employer text, employer_legal text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select * from ops.salary_evidence_for(ops.current_uid(), p_wallets) where ops.current_uid() is not null;
$$;

create table ops.financial_proofs (
  proof_id uuid primary key,
  uid text not null references identity.users(uid),
  claim_type text not null check (claim_type ~ '^[A-Z_]{4,40}$'),
  payload text not null check (length(payload) between 100 and 40000),
  signature text not null check (signature ~ '^[A-Za-z0-9_-]{86}$'),
  key_id text not null check (key_id ~ '^[0-9a-f]{16}$'),
  link_hash bytea not null unique check (length(link_hash) = 32),
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  views integer not null default 0 check (views >= 0),
  last_viewed_at timestamptz,
  check (expires_at > issued_at and expires_at <= issued_at + interval '91 days')
);
create index financial_proofs_by_uid on ops.financial_proofs(uid, issued_at desc);

create table ops.financial_proof_evidence (
  proof_id uuid not null references ops.financial_proofs(proof_id),
  payout_id uuid not null references ops.payroll_payouts(payout_id),
  primary key (proof_id, payout_id)
);

create table ops.financial_proof_events (
  id bigserial primary key,
  proof_id uuid not null references ops.financial_proofs(proof_id),
  kind text not null check (kind in ('ISSUED', 'VIEWED', 'REVOKED')),
  created_at timestamptz not null default now()
);
create index financial_proof_events_by_proof on ops.financial_proof_events(proof_id, id desc);

create trigger financial_proof_evidence_append_only before update or delete on ops.financial_proof_evidence
  for each row execute function ops.append_only();
create trigger financial_proof_events_append_only before update or delete on ops.financial_proof_events
  for each row execute function ops.append_only();

create function ops.financial_proof_frozen()
returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' then raise exception 'financial proofs are permanent' using errcode = 'check_violation'; end if;
  if (new.proof_id, new.uid, new.claim_type, new.payload, new.signature, new.key_id, new.link_hash, new.issued_at, new.expires_at)
     is distinct from (old.proof_id, old.uid, old.claim_type, old.payload, old.signature, old.key_id, old.link_hash, old.issued_at, old.expires_at)
     or (old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at) then
    raise exception 'a signed financial proof cannot change' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger financial_proofs_frozen before update or delete on ops.financial_proofs
  for each row execute function ops.financial_proof_frozen();

create function ops.financial_proof_state(p ops.financial_proofs)
returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case
    when p.revoked_at is not null then 'REVOKED'
    when p.expires_at <= now() then 'EXPIRED'
    when not exists (select 1 from identity.users u where u.uid = p.uid and u.status = 'active') then 'WITHDRAWN'
    when not exists (select 1 from ops.financial_proof_evidence e where e.proof_id = p.proof_id) then 'WITHDRAWN'
    when exists (select 1 from ops.financial_proof_evidence e join ops.payroll_payouts x on x.payout_id = e.payout_id
                  where e.proof_id = p.proof_id
                    and (ops.payroll_settlement_problem(x) is not null or not ops.employer_verified(x.business_id))) then 'WITHDRAWN'
    else 'ACTIVE'
  end;
$$;

create function ops.issue_financial_proof(p_proof_id uuid, p_claim_type text, p_payload text, p_signature text, p_key_id text, p_link_hash bytea,
  p_issued_at timestamptz, p_expires_at timestamptz, p_payouts uuid[], p_wallets text[])
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
begin
  if v_me is null then return 'FORBIDDEN'; end if;
  if coalesce(cardinality(p_payouts), 0) = 0 or abs(extract(epoch from now() - p_issued_at)) > 300 then return 'INVALID'; end if;
  perform pg_advisory_xact_lock(hashtextextended('financial_proof:' || v_me, 0));
  if (select count(*) from ops.financial_proofs f where f.uid = v_me and f.revoked_at is null and f.expires_at > now()) >= 20 then return 'LIMIT'; end if;
  if exists (select 1 from unnest(p_payouts) x(id)
              where not exists (select 1 from ops.salary_evidence_for(v_me, p_wallets) s where s.payout_id = x.id and s.problem is null)) then
    return 'EVIDENCE';
  end if;
  insert into ops.financial_proofs(proof_id, uid, claim_type, payload, signature, key_id, link_hash, issued_at, expires_at)
  values (p_proof_id, v_me, p_claim_type, p_payload, p_signature, p_key_id, p_link_hash, p_issued_at, p_expires_at);
  insert into ops.financial_proof_evidence(proof_id, payout_id) select distinct p_proof_id, x.id from unnest(p_payouts) x(id);
  insert into ops.financial_proof_events(proof_id, kind) values (p_proof_id, 'ISSUED');
  return 'OK';
end $$;

create function ops.revoke_financial_proof(p_proof_id uuid)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_me text := ops.current_uid();
  v_row ops.financial_proofs;
begin
  select * into v_row from ops.financial_proofs f where f.proof_id = p_proof_id and f.uid = v_me for update;
  if v_row.proof_id is null then return 'NOT_FOUND'; end if;
  if v_row.revoked_at is not null then return 'OK'; end if;
  update ops.financial_proofs set revoked_at = now() where proof_id = p_proof_id;
  insert into ops.financial_proof_events(proof_id, kind) values (p_proof_id, 'REVOKED');
  return 'OK';
end $$;

create function ops.my_financial_proofs()
returns table(proof_id uuid, claim_type text, payload text, state text, issued_at timestamptz, expires_at timestamptz, revoked_at timestamptz, views integer, recent_views timestamptz[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select f.proof_id, f.claim_type, f.payload, ops.financial_proof_state(f), f.issued_at, f.expires_at, f.revoked_at, f.views,
         array(select v.created_at from ops.financial_proof_events v where v.proof_id = f.proof_id and v.kind = 'VIEWED' order by v.id desc limit 5)
    from ops.financial_proofs f
   where f.uid = ops.current_uid()
   order by f.issued_at desc
   limit 200;
$$;

create function ops.open_financial_proof(p_link_hash bytea)
returns table(proof_id uuid, payload text, signature text, key_id text, issued_at timestamptz, expires_at timestamptz, state text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select f.proof_id, f.payload, f.signature, f.key_id, f.issued_at, f.expires_at, ops.financial_proof_state(f)
    from ops.financial_proofs f where f.link_hash = p_link_hash;
$$;

create function ops.record_financial_proof_view(p_link_hash bytea)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_row ops.financial_proofs;
begin
  select * into v_row from ops.financial_proofs f where f.link_hash = p_link_hash for update;
  if v_row.proof_id is null or (v_row.last_viewed_at is not null and v_row.last_viewed_at > now() - interval '1 minute') then return; end if;
  update ops.financial_proofs set views = views + 1, last_viewed_at = now() where proof_id = v_row.proof_id;
  insert into ops.financial_proof_events(proof_id, kind) values (v_row.proof_id, 'VIEWED');
end $$;

create function ops.employers_for_review()
returns table(business_id text, name text, legal_name text, category text, city text, support_email text, owner_uid text, owner_name text, created_at timestamptz,
  people bigint, payments bigint, last_paid_at timestamptz, verified boolean, decision text, decided_by text, decided_at timestamptz, note text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select b.business_id, b.name, b.legal_name, b.category, b.city, b.support_email, b.owner_uid, u.display_name, b.created_at,
         x.people, x.payments, x.last_paid_at, ops.employer_verified(b.business_id), r.decision, r.staff, r.created_at, r.note
    from ops.businesses b
    join identity.users u on u.uid = b.owner_uid
    cross join lateral (select count(distinct p.employee_id) as people, count(*) as payments, max(p.completed_at) as last_paid_at
                          from ops.payroll_payouts p where p.business_id = b.business_id and p.status = 'COMPLETED') x
    left join lateral (select * from ops.employer_reviews e where e.business_id = b.business_id order by e.id desc limit 1) r on true
   where x.payments > 0 or r.id is not null
   order by ops.employer_verified(b.business_id), x.last_paid_at desc nulls last
   limit 200;
$$;

create function ops.review_employer(p_business_id text, p_decision text, p_note text, p_staff text)
returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_b ops.businesses;
begin
  if p_decision is null or p_decision not in ('VERIFIED', 'WITHDRAWN') then return 'INVALID'; end if;
  select * into v_b from ops.businesses b where b.business_id = p_business_id for update;
  if v_b.business_id is null then return 'NOT_FOUND'; end if;
  if ops.employer_verified(p_business_id) = (p_decision = 'VERIFIED') then return 'UNCHANGED'; end if;
  insert into ops.employer_reviews(business_id, decision, name, legal_name, note, staff)
  values (p_business_id, p_decision, v_b.name, v_b.legal_name, p_note, p_staff);
  return 'OK';
end $$;

alter table ops.employer_reviews enable row level security;
alter table ops.business_controllers enable row level security;
alter table ops.financial_proofs enable row level security;
alter table ops.financial_proof_evidence enable row level security;
alter table ops.financial_proof_events enable row level security;

revoke all on function ops.track_business_controllers(), ops.append_only(), ops.employer_verified(text), ops.payroll_settlement_problem(ops.payroll_payouts),
  ops.salary_evidence_for(text, text[]), ops.my_salary_evidence(text[]), ops.financial_proof_frozen(), ops.financial_proof_state(ops.financial_proofs),
  ops.issue_financial_proof(uuid, text, text, text, text, bytea, timestamptz, timestamptz, uuid[], text[]), ops.revoke_financial_proof(uuid),
  ops.my_financial_proofs(), ops.open_financial_proof(bytea), ops.record_financial_proof_view(bytea), ops.employers_for_review(),
  ops.review_employer(text, text, text, text) from public;
grant execute on function ops.my_salary_evidence(text[]), ops.issue_financial_proof(uuid, text, text, text, text, bytea, timestamptz, timestamptz, uuid[], text[]),
  ops.revoke_financial_proof(uuid), ops.my_financial_proofs(), ops.open_financial_proof(bytea), ops.record_financial_proof_view(bytea) to obiba_app;
grant execute on function ops.employers_for_review(), ops.review_employer(text, text, text, text) to obiba_ops;
