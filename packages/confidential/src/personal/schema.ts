import { FAUCET_SCHEMA } from './faucet';
import { WALLET_SCHEMA } from './wallet';

export const PERSONAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS auditor_key_pool (
  auditor_id BIGINT PRIMARY KEY CHECK (auditor_id >= 2 AND auditor_id < 4294967296),
  point TEXT NOT NULL UNIQUE CHECK (point ~ '^[0-9a-f]{128}$'),
  uid TEXT UNIQUE,
  assigned_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS personal_accounts (
  uid TEXT PRIMARY KEY,
  account TEXT NOT NULL UNIQUE CHECK (account ~ '^G[A-Z2-7]{55}$'),
  spending_key TEXT NOT NULL UNIQUE CHECK (spending_key ~ '^[0-9a-f]{128}$'),
  viewing_key TEXT NOT NULL UNIQUE CHECK (viewing_key ~ '^[0-9a-f]{128}$'),
  auditor_id BIGINT NOT NULL UNIQUE REFERENCES auditor_key_pool(auditor_id),
  state TEXT NOT NULL CHECK (state IN ('awaiting_registration', 'provisioning', 'registering', 'active', 'failed')),
  register_request JSONB,
  register_operation TEXT UNIQUE,
  attempts INT NOT NULL DEFAULT 0,
  failure TEXT,
  next_run_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS personal_accounts_due ON personal_accounts (state, next_run_at);
ALTER TABLE personal_accounts ADD COLUMN IF NOT EXISTS prepared_at TIMESTAMPTZ;
ALTER TABLE personal_accounts ADD COLUMN IF NOT EXISTS registered_at TIMESTAMPTZ;
ALTER TABLE personal_accounts ADD COLUMN IF NOT EXISTS active_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS personal_payments (
  operation_id TEXT PRIMARY KEY,
  sender_uid TEXT NOT NULL,
  client_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('transfer', 'merge', 'withdraw')),
  recipient_uid TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (sender_uid, client_id),
  CHECK ((kind = 'transfer') = (recipient_uid IS NOT NULL))
);
ALTER TABLE personal_payments DROP CONSTRAINT IF EXISTS personal_payments_kind_check;
ALTER TABLE personal_payments ADD CONSTRAINT personal_payments_kind_check CHECK (kind IN ('transfer', 'merge', 'withdraw'));
ALTER TABLE personal_payments ADD COLUMN IF NOT EXISTS request_id TEXT;
ALTER TABLE personal_payments ADD COLUMN IF NOT EXISTS request_closed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS personal_payments_open_requests ON personal_payments (created_at) WHERE request_id IS NOT NULL AND request_closed_at IS NULL;
CREATE INDEX IF NOT EXISTS chain_events_topics ON chain_events USING gin (topics);
CREATE TABLE IF NOT EXISTS device_reports (
  id BIGSERIAL PRIMARY KEY,
  uid TEXT NOT NULL,
  report JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS personal_key_backups (
  uid TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  account TEXT NOT NULL CHECK (account ~ '^G[A-Z2-7]{55}$'),
  wrapped_secret TEXT NOT NULL,
  iv TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (uid, credential_id)
);
CREATE INDEX IF NOT EXISTS personal_key_backups_uid ON personal_key_backups (uid, updated_at DESC);
${FAUCET_SCHEMA}
${WALLET_SCHEMA}`;
