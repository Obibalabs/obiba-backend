create or replace function ops.money_request_in_flight(p_request_id text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from ops.prepared_ops p where p.money_request_id = p_request_id and p.status in ('SUBMITTED', 'RELAYED', 'UNKNOWN', 'SETTLED'))
      or ops.money_request_private_live(p_request_id);
$$;
drop function if exists ops.pay_from_personal_account(uuid, text, uuid, text, numeric, text);
drop function if exists ops.obiba_account_owner(text);
drop function if exists ops.party_label(text);
drop table if exists ops.personal_payments;
