alter table ops.savings_earn_signers
  add column earn_on boolean not null default false,
  add column empty_at timestamptz;

alter table ops.savings_earn_operations drop constraint savings_earn_operations_verb_check;
alter table ops.savings_earn_operations add constraint savings_earn_operations_verb_check
  check (verb in ('ADD', 'WITHDRAW', 'EARN_ON', 'EARN_OFF'));

create function ops.my_passkey_opens_private_money(p_device text)
returns boolean
language sql
stable
security invoker
set search_path = pg_catalog
as $$
  select exists (
    select 1
      from identity.passkeys p
      join ops.savings_earn_key_copies k on k.uid = p.uid and k.kind = 'passkey' and k.ref_id = p.credential_id
      join ops.savings_earn_signers s on s.uid = p.uid
     where p.uid = ops.current_uid()
       and p.device_public_key = p_device
       and s.empty_at is null
       and exists (
         select 1 from ops.savings_earn_operations o
          where o.uid = p.uid and o.verb = 'ADD' and o.state not in ('FAILED', 'EXPIRED', 'SUPERSEDED'))
       and not exists (
         select 1
           from ops.savings_earn_key_copies other
           join identity.passkeys q on q.uid = other.uid and q.credential_id = other.ref_id and q.status = 'active'
          where other.uid = p.uid and other.kind = 'passkey' and other.ref_id <> p.credential_id)
  );
$$;

revoke all on function ops.my_passkey_opens_private_money(text) from public;
grant execute on function ops.my_passkey_opens_private_money(text) to obiba_app;
