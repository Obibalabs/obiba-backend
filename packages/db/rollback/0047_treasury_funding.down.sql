drop function if exists bridge.fail_treasury_funding(uuid, text);
drop function if exists bridge.complete_treasury_funding(uuid, uuid);
drop function if exists bridge.pending_treasury_fundings(integer, integer);
drop function if exists bridge.begin_treasury_funding(uuid, text, text, uuid, text, numeric, text);
drop table if exists ops.treasury_fundings;
