import { CONTACTS_SCHEMA } from './contacts';
import { PAYROLL_SCHEMA } from './payroll';
import { RECIPIENT_SCHEMA } from './recipients';
import { TREASURY_SCHEMA } from './treasury';
export const BUSINESS_SCHEMA = `
CREATE TABLE IF NOT EXISTS businesses (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 2 AND 80 AND name !~ '[\\r\\n]'),
  treasury_account TEXT UNIQUE,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS payroll_drafts (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES businesses(id),
  author TEXT NOT NULL,
  pay_date TEXT NOT NULL,
  lines JSONB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS payroll_drafts_owner ON payroll_drafts(business_id, author, updated_at DESC);
CREATE TABLE IF NOT EXISTS business_members (
  business_id UUID NOT NULL REFERENCES businesses (id),
  uid TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'payroll_maker', 'payroll_checker', 'treasury_operator', 'viewer')),
  display_name TEXT NOT NULL,
  added_by TEXT NOT NULL,
  added_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, uid)
);
CREATE TABLE IF NOT EXISTS employees (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES businesses (id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80 AND name !~ '[\\r\\n]'),
  contact_kind TEXT NOT NULL CHECK (contact_kind = 'email'),
  contact TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('invited', 'linked', 'removed')),
  uid TEXT,
  handle TEXT,
  former_uid TEXT,
  linked_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (business_id, contact_kind, contact),
  CHECK ((state = 'linked') = (uid IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS employees_one_link ON employees (business_id, uid) WHERE uid IS NOT NULL;
CREATE TABLE IF NOT EXISTS employee_invitations (
  id UUID PRIMARY KEY,
  employee_id UUID NOT NULL REFERENCES employees (id),
  token_hash BYTEA NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'superseded', 'cancelled', 'revoked', 'expired')),
  mismatches INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS employee_invitations_one_pending ON employee_invitations (employee_id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS employee_invitations_recent ON employee_invitations (employee_id, created_at);
CREATE TABLE IF NOT EXISTS payout_accounts (
  uid TEXT PRIMARY KEY,
  account TEXT NOT NULL UNIQUE,
  bound_operation TEXT NOT NULL,
  bound_at TIMESTAMPTZ NOT NULL,
  keys_updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS business_audit (
  id BIGSERIAL PRIMARY KEY,
  business_id UUID REFERENCES businesses (id),
  actor_uid TEXT,
  action TEXT NOT NULL,
  subject TEXT,
  at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS business_audit_by_business ON business_audit (business_id, id);
CREATE OR REPLACE FUNCTION business_audit_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'business_audit is append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS business_audit_no_change ON business_audit;
CREATE TRIGGER business_audit_no_change BEFORE UPDATE OR DELETE ON business_audit
  FOR EACH ROW EXECUTE FUNCTION business_audit_append_only();
CREATE TABLE IF NOT EXISTS email_handoffs (
  dedupe_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  job JSONB NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'handed_off', 'dead')),
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  handed_off_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS email_handoffs_due ON email_handoffs (next_attempt_at) WHERE state = 'pending';
CREATE TABLE IF NOT EXISTS compensation (
  business_id UUID NOT NULL REFERENCES businesses (id),
  employee_id UUID NOT NULL REFERENCES employees (id),
  units NUMERIC(39, 0) NOT NULL CHECK (units > 0),
  currency TEXT NOT NULL CHECK (currency = 'USDC'),
  set_by TEXT NOT NULL,
  set_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, employee_id)
);
CREATE TABLE IF NOT EXISTS payroll_runs (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES businesses (id),
  period TEXT NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  state TEXT NOT NULL CHECK (state IN ('pending_approval', 'rejected', 'approved', 'executing', 'blocked', 'settled', 'partially_failed', 'failed')),
  instruction_hash TEXT NOT NULL CHECK (instruction_hash ~ '^[0-9a-f]{64}$'),
  payees INT NOT NULL CHECK (payees > 0),
  prepared_by TEXT NOT NULL,
  prepared_at TIMESTAMPTZ NOT NULL,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  blocked_reason TEXT,
  finished_at TIMESTAMPTZ,
  CHECK (decided_by IS NULL OR decided_by <> prepared_by)
);
CREATE TABLE IF NOT EXISTS payroll_items (
  run_id UUID NOT NULL REFERENCES payroll_runs (id),
  employee_id UUID NOT NULL REFERENCES employees (id),
  uid TEXT NOT NULL,
  account TEXT NOT NULL,
  units NUMERIC(39, 0) NOT NULL CHECK (units > 0),
  batch INT,
  operation_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'submitted', 'settled', 'failed')),
  tx_hash TEXT,
  PRIMARY KEY (run_id, employee_id)
);
CREATE TABLE IF NOT EXISTS payroll_entitlements (
  business_id UUID NOT NULL REFERENCES businesses (id),
  employee_id UUID NOT NULL REFERENCES employees (id),
  period TEXT NOT NULL,
  run_id UUID NOT NULL REFERENCES payroll_runs (id),
  PRIMARY KEY (business_id, employee_id, period)
);
CREATE OR REPLACE FUNCTION payment_privacy_permanent() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'payment privacy is permanent';
END;
$$ LANGUAGE plpgsql;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS privacy_mode TEXT NOT NULL DEFAULT 'confidential' CHECK (privacy_mode IN ('confidential', 'public'));
ALTER TABLE businesses ALTER COLUMN privacy_mode DROP DEFAULT;
DROP TRIGGER IF EXISTS businesses_privacy_mode_permanent ON businesses;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS privacy TEXT NOT NULL DEFAULT 'confidential' CHECK (privacy IN ('confidential', 'public'));
ALTER TABLE payroll_runs ALTER COLUMN privacy DROP DEFAULT;
CREATE UNIQUE INDEX IF NOT EXISTS payroll_runs_privacy ON payroll_runs (id, privacy);
DROP TRIGGER IF EXISTS payroll_runs_privacy_permanent ON payroll_runs;
CREATE TRIGGER payroll_runs_privacy_permanent BEFORE UPDATE OF privacy ON payroll_runs
  FOR EACH ROW WHEN (NEW.privacy IS DISTINCT FROM OLD.privacy) EXECUTE FUNCTION payment_privacy_permanent();
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS privacy TEXT NOT NULL DEFAULT 'confidential';
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS route TEXT NOT NULL DEFAULT 'stellar_confidential';
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS recipient_kind TEXT NOT NULL DEFAULT 'obiba_account';
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS asset TEXT NOT NULL DEFAULT 'USDC';
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
UPDATE payroll_items i SET verified_at = r.prepared_at FROM payroll_runs r WHERE r.id = i.run_id AND i.verified_at IS NULL;
ALTER TABLE payroll_items ALTER COLUMN verified_at SET NOT NULL;
ALTER TABLE payroll_items ALTER COLUMN privacy DROP DEFAULT, ALTER COLUMN route DROP DEFAULT, ALTER COLUMN recipient_kind DROP DEFAULT, ALTER COLUMN asset DROP DEFAULT;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_items_supported_route') THEN
    ALTER TABLE payroll_items ADD CONSTRAINT payroll_items_supported_route
      CHECK ((privacy, route, recipient_kind, asset) IN (('confidential', 'stellar_confidential', 'obiba_account', 'USDC')));
  END IF;
END;
$$;
DROP TRIGGER IF EXISTS payroll_items_route_permanent ON payroll_items;
CREATE TRIGGER payroll_items_route_permanent BEFORE UPDATE OF privacy, route, recipient_kind, asset, verified_at ON payroll_items
  FOR EACH ROW WHEN ((NEW.privacy, NEW.route, NEW.recipient_kind, NEW.asset, NEW.verified_at) IS DISTINCT FROM (OLD.privacy, OLD.route, OLD.recipient_kind, OLD.asset, OLD.verified_at))
  EXECUTE FUNCTION payment_privacy_permanent();
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS canonical_id TEXT CHECK (canonical_id ~ '^[0-9a-f]{24}$');
CREATE UNIQUE INDEX IF NOT EXISTS businesses_canonical_id ON businesses (canonical_id);
CREATE OR REPLACE FUNCTION business_identity_permanent() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'business identity is permanent';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS businesses_canonical_id_permanent ON businesses;
CREATE TRIGGER businesses_canonical_id_permanent BEFORE UPDATE OF canonical_id ON businesses
  FOR EACH ROW WHEN (OLD.canonical_id IS NOT NULL AND NEW.canonical_id IS DISTINCT FROM OLD.canonical_id) EXECUTE FUNCTION business_identity_permanent();
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Africa/Accra';
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS pay_date DATE;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS scheduled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_period_check;
ALTER TABLE payroll_runs ADD CONSTRAINT payroll_runs_period_check CHECK (
  period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' OR (pay_date IS NOT NULL AND period = to_char(pay_date, 'YYYY-MM-DD'))
);
CREATE TABLE IF NOT EXISTS payroll_schedules (
  business_id UUID PRIMARY KEY REFERENCES businesses (id),
  frequency TEXT NOT NULL CHECK (frequency IN ('weekly', 'biweekly', 'monthly')),
  first_pay_date DATE NOT NULL,
  month_last BOOLEAN NOT NULL,
  timezone TEXT NOT NULL,
  prepare_days SMALLINT NOT NULL CHECK (prepare_days BETWEEN 0 AND 14),
  approve_days SMALLINT NOT NULL CHECK (approve_days BETWEEN 0 AND 14),
  ends_on DATE,
  max_payments INT CHECK (max_payments BETWEEN 1 AND 520),
  state TEXT NOT NULL CHECK (state IN ('active', 'paused')),
  version INT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK (approve_days <= prepare_days),
  CHECK (ends_on IS NULL OR max_payments IS NULL),
  CHECK (ends_on IS NULL OR ends_on >= first_pay_date),
  CHECK (frequency = 'monthly' OR NOT month_last)
);
ALTER TABLE payroll_schedules ADD COLUMN IF NOT EXISTS interval_count SMALLINT;
ALTER TABLE payroll_schedules ADD COLUMN IF NOT EXISTS interval_unit TEXT;
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'payroll_schedules'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '(frequency|month_last|interval_)' LOOP
    EXECUTE format('ALTER TABLE payroll_schedules DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE payroll_schedules ADD CONSTRAINT payroll_schedules_frequency_check
  CHECK (frequency IN ('daily', 'weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'custom'));
ALTER TABLE payroll_schedules ADD CONSTRAINT payroll_schedules_interval_check CHECK (
  (frequency = 'custom') = (interval_count IS NOT NULL AND interval_unit IS NOT NULL)
  AND (frequency = 'custom' OR (interval_count IS NULL AND interval_unit IS NULL))
  AND (interval_unit IS NULL OR (interval_unit = 'day' AND interval_count BETWEEN 1 AND 365) OR (interval_unit = 'week' AND interval_count BETWEEN 1 AND 52) OR (interval_unit = 'month' AND interval_count BETWEEN 1 AND 24) OR (interval_unit = 'year' AND interval_count BETWEEN 1 AND 10))
);
ALTER TABLE payroll_schedules ADD CONSTRAINT payroll_schedules_month_last_check
  CHECK (NOT month_last OR frequency IN ('monthly', 'quarterly', 'yearly') OR (frequency = 'custom' AND interval_unit IN ('month', 'year')));
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS payroll_approvals SMALLINT NOT NULL DEFAULT 1 CHECK (payroll_approvals IN (1, 2));
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS self_approved BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_check;
ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_decider_check;
ALTER TABLE payroll_runs ADD CONSTRAINT payroll_runs_decider_check CHECK (decided_by IS NULL OR decided_by <> prepared_by OR self_approved);
ALTER TABLE payroll_schedules ADD COLUMN IF NOT EXISTS privacy TEXT CHECK (privacy IN ('confidential', 'public'));
ALTER TABLE payroll_schedules ADD COLUMN IF NOT EXISTS public_confirmed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE payroll_schedules ADD COLUMN IF NOT EXISTS schedule_hash TEXT;
ALTER TABLE payroll_schedules ADD COLUMN IF NOT EXISTS approved_hash TEXT;
ALTER TABLE payroll_schedules ADD COLUMN IF NOT EXISTS approved_by TEXT;
ALTER TABLE payroll_schedules ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE payroll_schedules ADD COLUMN IF NOT EXISTS approved_public BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE payroll_schedules ADD COLUMN IF NOT EXISTS required_approvals SMALLINT NOT NULL DEFAULT 1 CHECK (required_approvals BETWEEN 1 AND 10);
ALTER TABLE payroll_schedules ADD COLUMN IF NOT EXISTS approver_uids TEXT[] NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS payroll_schedule_approvals (
  business_id UUID NOT NULL REFERENCES payroll_schedules (business_id) ON DELETE CASCADE,
  schedule_hash TEXT NOT NULL,
  approver_uid TEXT NOT NULL,
  approved_public BOOLEAN NOT NULL DEFAULT false,
  approved_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, schedule_hash, approver_uid)
);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS required_approvals SMALLINT NOT NULL DEFAULT 1 CHECK (required_approvals BETWEEN 1 AND 10);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS approver_uids TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS prepare_on DATE;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS approve_by DATE;
CREATE TABLE IF NOT EXISTS payroll_run_approvals (
  run_id UUID NOT NULL REFERENCES payroll_runs (id) ON DELETE CASCADE,
  approver_uid TEXT NOT NULL,
  approved_public BOOLEAN NOT NULL DEFAULT false,
  approved_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (run_id, approver_uid)
);
CREATE TABLE IF NOT EXISTS payroll_schedule_lines (
  business_id UUID NOT NULL REFERENCES payroll_schedules (business_id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees (id),
  units NUMERIC(39, 0) NOT NULL CHECK (units > 0),
  expected_account TEXT,
  PRIMARY KEY (business_id, employee_id)
);
CREATE TABLE IF NOT EXISTS payroll_schedule_runs (
  business_id UUID NOT NULL REFERENCES businesses (id),
  pay_date DATE NOT NULL,
  run_id UUID,
  outcome TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, pay_date)
);

${RECIPIENT_SCHEMA}
${TREASURY_SCHEMA}
${CONTACTS_SCHEMA}
${PAYROLL_SCHEMA}
`;
