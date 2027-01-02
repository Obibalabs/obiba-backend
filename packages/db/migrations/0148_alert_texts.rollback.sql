drop function ops.security_texts_due(integer);
alter table ops.security_alerts drop column texted_at;
drop index chain.events_observed;
drop index chain.events_to_account;
drop index chain.events_from_account;
drop index ops.invoices_paid_by;
drop index ops.checkout_payments_recent;
drop index chain.events_tx;
alter table chain.events drop column block_at;
