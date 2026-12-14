export const SCHEMA = `
CREATE TABLE IF NOT EXISTS relay_jobs (
  operation_id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  request JSONB NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'submitted', 'confirmed', 'failed')),
  attempt INT NOT NULL DEFAULT 0,
  tx_hash TEXT,
  max_time BIGINT,
  last_error TEXT,
  next_run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS relay_jobs_ready ON relay_jobs (state, next_run_at);
ALTER TABLE relay_jobs ADD COLUMN IF NOT EXISTS error_code INT;
ALTER TABLE relay_jobs ADD COLUMN IF NOT EXISTS caller_kind TEXT CHECK (caller_kind IN ('user', 'business'));
ALTER TABLE relay_jobs ADD COLUMN IF NOT EXISTS caller_id TEXT;
ALTER TABLE relay_jobs ADD COLUMN IF NOT EXISTS caller_account TEXT;
ALTER TABLE relay_jobs ADD COLUMN IF NOT EXISTS post_processed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS relay_jobs_by_caller ON relay_jobs (caller_kind, caller_id, created_at);
CREATE TABLE IF NOT EXISTS failed_invocations (
  tx_hash TEXT PRIMARY KEY,
  stream TEXT NOT NULL,
  ledger BIGINT NOT NULL,
  closed_at BIGINT NOT NULL,
  fn TEXT NOT NULL,
  code INT,
  source TEXT NOT NULL,
  inserted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS failed_invocations_time ON failed_invocations (stream, closed_at);
CREATE TABLE IF NOT EXISTS relay_attempts (
  operation_id TEXT NOT NULL REFERENCES relay_jobs (operation_id),
  attempt INT NOT NULL,
  tx_hash TEXT NOT NULL UNIQUE,
  max_time BIGINT NOT NULL,
  submitted_by TEXT NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (operation_id, attempt)
);
ALTER TABLE relay_attempts ADD COLUMN IF NOT EXISTS send_error TEXT;
CREATE TABLE IF NOT EXISTS index_cursor (
  stream TEXT PRIMARY KEY,
  ledger BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS chain_events (
  id TEXT PRIMARY KEY,
  stream TEXT NOT NULL,
  ledger BIGINT NOT NULL,
  contract TEXT NOT NULL,
  topics JSONB NOT NULL,
  value TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  closed_at BIGINT NOT NULL,
  source TEXT NOT NULL,
  inserted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chain_events_ledger ON chain_events (stream, ledger, id);
CREATE OR REPLACE FUNCTION chain_events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'chain_events is append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS chain_events_no_change ON chain_events;
CREATE TRIGGER chain_events_no_change BEFORE UPDATE OR DELETE ON chain_events
  FOR EACH ROW EXECUTE FUNCTION chain_events_append_only();
CREATE TABLE IF NOT EXISTS chain_event_parties (
  account TEXT NOT NULL,
  event_id TEXT NOT NULL,
  PRIMARY KEY (account, event_id)
);
CREATE TABLE IF NOT EXISTS chain_event_parties_done (
  event_id TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS monitor_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS archive_days (
  stream TEXT NOT NULL,
  day DATE NOT NULL,
  first_ledger BIGINT NOT NULL,
  last_ledger BIGINT NOT NULL,
  event_count INT NOT NULL,
  events_hash TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  chain_hash TEXT NOT NULL,
  PRIMARY KEY (stream, day)
);
`;
