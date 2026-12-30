alter table ops.deposits
  drop constraint deposits_business_target,
  add constraint deposits_business_target check (
    business_id is null
    or (checkout_id is null
        and destination_chain in ('stellar', 'starknet', 'near')
        and coalesce(privacy_mode, 'public') = 'public'
        and not coalesce(requires_shielding, false)));
