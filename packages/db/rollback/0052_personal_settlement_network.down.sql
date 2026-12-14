update identity.personal_accounts pa
   set network = c.old_value, updated_at = now()
  from ops.personal_network_corrections c
 where c.table_name = 'personal_accounts' and c.column_name = 'network' and c.row_id = pa.id;

update identity.personal_accounts pa
   set network_name = c.old_value
  from ops.personal_network_corrections c
 where c.table_name = 'personal_accounts' and c.column_name = 'network_name' and c.row_id = pa.id;

update ops.personal_account_transfers t
   set source_network = c.old_value
  from ops.personal_network_corrections c
 where c.table_name = 'personal_account_transfers' and c.column_name = 'source_network' and c.row_id = t.id;

update ops.personal_account_transfers t
   set destination_network = c.old_value
  from ops.personal_network_corrections c
 where c.table_name = 'personal_account_transfers' and c.column_name = 'destination_network' and c.row_id = t.id;

drop table if exists ops.personal_network_corrections;
