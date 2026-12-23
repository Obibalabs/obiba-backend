grant insert, update on starknet.strk20_notes, starknet.strk20_note_snapshots to obiba_savings_indexer;

create policy indexer_write on starknet.strk20_notes for insert to obiba_savings_indexer with check (true);
create policy indexer_change on starknet.strk20_notes for update to obiba_savings_indexer using (true) with check (true);
create policy indexer_write on starknet.strk20_note_snapshots for insert to obiba_savings_indexer with check (true);
create policy indexer_change on starknet.strk20_note_snapshots for update to obiba_savings_indexer using (true) with check (true);

grant update (updated_at) on starknet.accounts to obiba_savings_indexer;
create policy indexer_lock on starknet.accounts for update to obiba_savings_indexer using (true) with check (true);
