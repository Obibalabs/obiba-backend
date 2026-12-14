create table ops.sms_deliveries (
  message_id text primary key check (length(message_id) between 1 and 100),
  status text not null check (status in ('sent', 'delivered', 'failed', 'expired')),
  recipient_hash text check (recipient_hash ~ '^[0-9a-f]{64}$'),
  event_at timestamptz not null,
  updated_at timestamptz not null default now()
);
alter table ops.sms_deliveries enable row level security;

create function ops.record_sms_event(p_message_id text, p_status text, p_recipient_hash text, p_event_at timestamptz)
returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_status not in ('sent', 'delivered', 'failed', 'expired') or length(p_message_id) not between 1 and 100 then
    raise exception 'invalid sms event';
  end if;
  insert into ops.sms_deliveries(message_id, status, recipient_hash, event_at)
  values (p_message_id, p_status, nullif(p_recipient_hash, ''), p_event_at)
  on conflict (message_id) do update
     set status = excluded.status, event_at = excluded.event_at, updated_at = now(),
         recipient_hash = coalesce(ops.sms_deliveries.recipient_hash, excluded.recipient_hash)
   where excluded.event_at > ops.sms_deliveries.event_at;
end;
$$;
revoke all on function ops.record_sms_event(text, text, text, timestamptz) from public;
grant execute on function ops.record_sms_event(text, text, text, timestamptz) to obiba_app;
