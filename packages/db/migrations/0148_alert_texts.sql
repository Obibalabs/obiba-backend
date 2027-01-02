create index events_from_account on chain.events(from_account, observed_at);
create index events_to_account on chain.events(to_account);
create index events_observed on chain.events(observed_at);

alter table ops.security_alerts add column texted_at timestamptz;
grant update (texted_at) on ops.security_alerts to obiba_worker;

create function ops.security_texts_due(p_limit integer)
returns table(dedupe_key text, incident_id uuid, title text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select a.dedupe_key, i.id, i.title
    from ops.security_alerts a join ops.incidents i on i.id = a.incident_id
   where a.texted_at is null and i.severity = 'CRITICAL' and i.status = 'OPEN' and a.created_at > now() - interval '6 hours'
   order by a.created_at limit p_limit;
$$;

alter table chain.events add column block_at timestamptz;
create index invoices_paid_by on ops.invoices((paid_event->>'payer')) where paid_event is not null;
create index checkout_payments_recent on ops.checkout_payments(created_at) where payer_uid is not null;
create index events_tx on chain.events(tx_hash) where tx_hash is not null;

revoke all on function ops.security_texts_due(integer) from public;
grant execute on function ops.security_texts_due(integer) to obiba_worker;
