create function starknet.resolve_savings_recipient(p_account text)
returns table(savings_account_id uuid, display_name text, handle text, account_address text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select s.id, u.display_name, u.handle, s.smart_account_address
    from chain.accounts a
    join identity.users u on u.uid = a.uid
    join starknet.accounts s on s.owner_uid = a.uid
   where a.account_id = p_account
     and a.status = 'active'
     and u.status = 'active'
     and s.account_class = 'PERSONAL'
     and s.business_id is null
     and s.gateway_admitted
     and s.can_receive
     and not s.frozen
     and ops.current_uid() is not null
     and s.owner_uid <> ops.current_uid()
   limit 1;
$$;

grant execute on function starknet.resolve_savings_recipient(text) to obiba_app;
