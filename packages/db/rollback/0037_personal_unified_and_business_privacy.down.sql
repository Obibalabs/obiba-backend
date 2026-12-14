drop function if exists ops.business_privacy_context(text, boolean, boolean);
drop function if exists ops.set_business_privacy_mode(text, text, text);
drop table if exists ops.business_privacy_transitions;
drop function if exists ops.create_business(text, text, text, text, text, text, text, text, text);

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

grant execute on function ops.create_business(text, text, text, text, text, text, text, text) to obiba_app;

create or replace function ops.business_profile_json(b ops.businesses)
returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('businessId', b.business_id, 'name', b.name, 'legalName', b.legal_name, 'category', b.category, 'city', b.city,
    'supportEmail', b.support_email, 'prefix', b.prefix, 'ownerAccount', b.owner_account, 'since', to_char(b.created_at, 'YYYY-MM-DD'));
$$;

alter table ops.businesses
  drop column if exists confidential_account_ref,
  drop column if exists privacy_mode;

drop function if exists ledger.personal_unified_activity(integer, timestamptz, text);
drop function if exists ledger.personal_account_balances_for_user();
drop index if exists ops.personal_account_transfers_uid_cursor;
