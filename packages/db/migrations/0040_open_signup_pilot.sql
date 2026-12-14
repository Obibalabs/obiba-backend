-- Allow every new signup to proceed straight through device linking and account provisioning
-- without manual pilot allowlisting.
alter table identity.users alter column pilot_allowed set default true;
update identity.users set pilot_allowed = true, updated_at = now() where not pilot_allowed and status = 'active';
