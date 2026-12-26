import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { BusinessError } from './errors';
import { normalizeEmail, type VerifiedCaller } from './identity';
import { validateExternalPayout } from './payout-networks';
import type { Team } from './team';

export interface RecipientInput {
  name: string;
  tag?: string | null;
  wallet?: string | null;
  network?: string | null;
  asset?: string | null;
  email?: string | null;
  payrollId?: string | null;
  department?: string | null;
}

export interface RecipientPreview extends RecipientInput {
  row: number;
  uid: string | null;
  recipientKind: string;
  privacy: string;
  payoutReady: boolean;
  accountStatus: string;
  duplicate: boolean;
  error: string | null;
}

export const RECIPIENT_SCHEMA = `
ALTER TABLE employees ADD COLUMN IF NOT EXISTS recipient_kind TEXT NOT NULL DEFAULT 'obiba_account';
ALTER TABLE employees ADD COLUMN IF NOT EXISTS wallet TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS network TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS asset TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS payroll_id TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS department TEXT;
ALTER TABLE employees DROP CONSTRAINT IF EXISTS employees_contact_kind_check;
ALTER TABLE employees ADD CONSTRAINT employees_contact_kind_check CHECK (contact_kind IN ('email', 'tag', 'wallet'));
ALTER TABLE employees DROP CONSTRAINT IF EXISTS employees_check;
ALTER TABLE employees ADD CONSTRAINT employees_check CHECK (
  (recipient_kind = 'obiba_account' AND ((state = 'linked') = (uid IS NOT NULL)) AND wallet IS NULL)
  OR (
    recipient_kind = 'external_wallet' AND uid IS NULL AND contact_kind = 'wallet' AND asset = 'USDC' AND (
      (network IN ('stellar-testnet', 'stellar-mainnet') AND wallet ~ '^G[A-Z2-7]{55}$')
      OR (network IN ('starknet-sepolia', 'starknet') AND wallet ~ '^0x[0-9a-f]{64}$')
      OR (network IN ('base-sepolia', 'ethereum-sepolia', 'arbitrum-sepolia', 'bsc-testnet', 'aurora-testnet', 'base', 'ethereum', 'arbitrum', 'bsc') AND wallet ~ '^0x[0-9a-fA-F]{40}$')
      OR (network IN ('solana-devnet', 'solana') AND wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$')
      OR (network IN ('near-testnet', 'near') AND wallet ~ '^[a-z0-9._-]{2,64}$')
    )
  )
);
ALTER TABLE payroll_items ALTER COLUMN uid DROP NOT NULL;
ALTER TABLE payroll_items ADD COLUMN IF NOT EXISTS network TEXT NOT NULL DEFAULT 'stellar-testnet';
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS public_confirmed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS public_approved BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE payroll_items DROP CONSTRAINT IF EXISTS payroll_items_run_privacy;
ALTER TABLE payroll_items DROP CONSTRAINT IF EXISTS payroll_items_supported_route;
ALTER TABLE payroll_items ADD CONSTRAINT payroll_items_supported_route CHECK (
  (privacy = 'confidential' AND route = 'stellar_confidential' AND recipient_kind = 'obiba_account' AND uid IS NOT NULL AND asset = 'USDC' AND network IN ('stellar-testnet', 'stellar-mainnet'))
  OR (privacy = 'public' AND route = 'stellar_public' AND recipient_kind = 'external_wallet' AND uid IS NULL AND asset = 'USDC' AND network IN ('stellar-testnet', 'stellar-mainnet') AND account ~ '^G[A-Z2-7]{55}$')
  OR (privacy = 'confidential' AND route = 'shield_desk' AND recipient_kind = 'obiba_account' AND uid IS NOT NULL AND asset = 'USDC' AND network IN ('stellar-testnet', 'stellar-mainnet') AND account = 'personal:confidential')
  OR (privacy = 'public' AND route = 'treasury_public' AND recipient_kind = 'obiba_account' AND uid IS NOT NULL AND asset = 'USDC' AND network IN ('stellar-testnet', 'stellar-mainnet') AND account = 'personal:public')
  OR (privacy = 'public' AND route = 'stellar_withdrawal' AND recipient_kind = 'external_wallet' AND uid IS NULL AND asset = 'USDC' AND network IN ('stellar-testnet', 'stellar-mainnet') AND account ~ '^G[A-Z2-7]{55}$')
  OR (privacy = 'public' AND route = 'starknet_withdrawal' AND recipient_kind = 'external_wallet' AND uid IS NULL AND asset = 'USDC' AND network IN ('starknet-sepolia', 'starknet') AND account ~ '^0x[0-9a-f]{64}$')
  OR (privacy = 'public' AND route = 'intents_withdrawal' AND recipient_kind = 'external_wallet' AND uid IS NULL AND asset = 'USDC' AND network IN ('base-sepolia', 'ethereum-sepolia', 'arbitrum-sepolia', 'bsc-testnet', 'aurora-testnet', 'solana-devnet', 'near-testnet', 'base', 'ethereum', 'arbitrum', 'bsc', 'solana', 'near'))
);
CREATE OR REPLACE FUNCTION payroll_item_run_privacy() RETURNS trigger AS $$
BEGIN
  IF NEW.recipient_kind = 'obiba_account' AND NEW.privacy IS DISTINCT FROM (SELECT privacy FROM payroll_runs WHERE id = NEW.run_id) THEN
    RAISE EXCEPTION 'payroll_items_run_privacy';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS payroll_items_run_privacy ON payroll_items;
CREATE TRIGGER payroll_items_run_privacy BEFORE INSERT OR UPDATE OF run_id, privacy, recipient_kind ON payroll_items
  FOR EACH ROW EXECUTE FUNCTION payroll_item_run_privacy();
DROP TRIGGER IF EXISTS payroll_items_route_permanent ON payroll_items;
CREATE TRIGGER payroll_items_route_permanent BEFORE UPDATE OF privacy, route, recipient_kind, asset, network, verified_at ON payroll_items
  FOR EACH ROW WHEN ((NEW.privacy, NEW.route, NEW.recipient_kind, NEW.asset, NEW.network, NEW.verified_at) IS DISTINCT FROM (OLD.privacy, OLD.route, OLD.recipient_kind, OLD.asset, OLD.network, OLD.verified_at))
  EXECUTE FUNCTION payment_privacy_permanent();
DROP INDEX IF EXISTS employees_one_wallet;
CREATE UNIQUE INDEX IF NOT EXISTS employees_one_wallet ON employees (business_id, network, asset, wallet) WHERE wallet IS NOT NULL AND state <> 'removed';
CREATE UNIQUE INDEX IF NOT EXISTS employees_one_network_wallet ON employees (business_id, network, wallet) WHERE wallet IS NOT NULL AND state <> 'removed';
CREATE UNIQUE INDEX IF NOT EXISTS employees_one_payroll_id ON employees (business_id, lower(payroll_id)) WHERE payroll_id IS NOT NULL AND state <> 'removed';
`;

const clean = (value: string | null | undefined) => value?.normalize('NFKC').trim() || null;
const validText = (value: string | null, max: number) => value === null || (value.length <= max && !/[\r\n<>\x00-\x1f]/.test(value));

interface ExistingRecipient {
  id: string;
  uid: string | null;
  wallet: string | null;
  network: string | null;
  payroll_id: string | null;
}

function identityKey(uid: string | null, network: string | null, wallet: string | null): string | null {
  if (uid) return `uid:${uid}`;
  if (network && wallet) return `wallet:${network}:${wallet}`;
  return null;
}

export class Recipients {
  constructor(private readonly team: Team, private readonly anyAccount = false) {}

  async preview(caller: VerifiedCaller, businessId: string, input: RecipientInput[]): Promise<RecipientPreview[]> {
    const business = await this.team.provision(caller, businessId);
    return this.team.tx(async (c) => {
      await this.team.require(c, business.id, caller, 'employees.invite');
      return this.resolve(c, business.id, input);
    });
  }

  async save(caller: VerifiedCaller, businessId: string, input: RecipientInput[], publicConfirmed: boolean): Promise<string[]> {
    const business = await this.team.provision(caller, businessId);
    return this.team.tx(async (c) => {
      await this.team.require(c, business.id, caller, 'employees.invite');
      await c.query('SELECT id FROM businesses WHERE id = $1 FOR UPDATE', [business.id]);
      const rows = await this.resolve(c, business.id, input);
      if (rows.some((r) => r.error)) throw new BusinessError('INVALID_INPUT', 'Correct the recipient rows before saving');
      if (rows.some((r) => r.recipientKind === 'external_wallet') && !publicConfirmed) throw new BusinessError('INVALID_INPUT', 'Confirm the public payout recipients');
      const ids: string[] = [];
      for (const row of rows) {
        const kind = row.recipientKind === 'external_wallet' ? 'wallet' : 'tag';
        const contact = row.uid ?? `${row.network}:${row.asset}:${row.wallet}`;
        const existing = await c.query(
          "SELECT id FROM employees WHERE business_id = $1 AND state <> 'removed' AND ((uid IS NOT NULL AND uid = $2) OR (wallet IS NOT NULL AND network = $3 AND wallet = $4) OR (contact_kind = $5 AND contact = $6))",
          [business.id, row.uid, row.network, row.wallet, kind, contact],
        );
        if (existing.rows[0]) {
          ids.push(existing.rows[0].id);
          continue;
        }
        if (row.payrollId) {
          const payrollMatch = await c.query(
            "SELECT id FROM employees WHERE business_id = $1 AND state <> 'removed' AND lower(payroll_id) = lower($2)",
            [business.id, row.payrollId],
          );
          if (payrollMatch.rows[0]) throw new BusinessError('DUPLICATE_RECIPIENT', 'Payroll ID is already assigned to another recipient');
        }
        const removed = await c.query(
          "SELECT id FROM employees WHERE business_id = $1 AND state = 'removed' AND contact_kind = $2 AND contact = $3",
          [business.id, kind, contact],
        );
        if (removed.rows[0]) {
          const restoredId = String(removed.rows[0].id);
          await c.query(
            `UPDATE employees
                SET name = $3, state = 'linked', uid = $4, handle = $5, linked_at = to_timestamp($6),
                    recipient_kind = $7, wallet = $8, network = $9, asset = $10, email = $11, payroll_id = $12, department = $13
              WHERE id = $1 AND business_id = $2`,
            [restoredId, business.id, row.name, row.uid, row.tag?.replace(/^@/, '') ?? null, this.team.now(), row.recipientKind, row.wallet, row.network, row.asset, row.email, row.payrollId, row.department],
          );
          ids.push(restoredId);
          continue;
        }
        const id = randomUUID();
        try {
          await c.query(`INSERT INTO employees (id, business_id, name, contact_kind, contact, state, uid, handle, linked_at, created_by, created_at, recipient_kind, wallet, network, asset, email, payroll_id, department)
            VALUES ($1, $2, $3, $4, $5, 'linked', $6, $7, to_timestamp($8), $9, to_timestamp($8), $10, $11, $12, $13, $14, $15, $16)`,
          [id, business.id, row.name, kind, contact, row.uid, row.tag?.replace(/^@/, '') ?? null, this.team.now(), caller.uid, row.recipientKind, row.wallet, row.network, row.asset, row.email, row.payrollId, row.department]);
        } catch (err: unknown) {
          if ((err as { code?: string })?.code === '23505') {
            throw new BusinessError('DUPLICATE_RECIPIENT', 'A recipient with these details already exists');
          }
          throw err;
        }
        ids.push(id);
      }
      await this.team.audit(c, business.id, caller.uid, 'employees.imported');
      return [...new Set(ids)];
    });
  }

  private async resolve(c: PoolClient, businessId: string, input: RecipientInput[]): Promise<RecipientPreview[]> {
    if (!input.length || input.length > 500) throw new BusinessError('INVALID_INPUT', 'Choose between 1 and 500 recipients');
    const existingRows = (await c.query<ExistingRecipient>(
      "SELECT id, uid, wallet, network, payroll_id FROM employees WHERE business_id = $1 AND state <> 'removed'",
      [businessId],
    )).rows;
    const existingByIdentity = new Map<string, ExistingRecipient>();
    const existingByPayrollId = new Map<string, ExistingRecipient>();
    for (const item of existingRows) {
      const key = identityKey(item.uid, item.network, item.wallet);
      if (key) existingByIdentity.set(key, item);
      if (item.payroll_id) existingByPayrollId.set(item.payroll_id.toLowerCase(), item);
    }
    const seenIdentity = new Map<string, number>();
    const seenPayrollId = new Map<string, { row: number; identity: string | null }>();
    const rows: RecipientPreview[] = [];
    for (const [index, value] of input.entries()) {
      const row: RecipientPreview = {
        row: index + 1, name: clean(value.name) ?? '', tag: clean(value.tag)?.replace(/^@/, '').toLowerCase() ?? null,
        wallet: clean(value.wallet), network: clean(value.network)?.toLowerCase() ?? null, asset: clean(value.asset)?.toUpperCase() ?? null,
        email: clean(value.email), payrollId: clean(value.payrollId), department: clean(value.department),
        uid: null, recipientKind: 'invalid', privacy: 'none', payoutReady: false, accountStatus: 'unknown', duplicate: false, error: null,
      };
      if (row.tag) {
        row.recipientKind = 'obiba_account';
        row.privacy = 'confidential';
        if (row.wallet) row.error = 'Choose an Obiba tag or an external wallet';
        else if (!/^[a-z0-9_]{3,24}$/.test(row.tag)) row.error = 'Invalid Obiba tag';
        else {
          const profile = await this.team.resolveHandle(row.tag);
          if (!profile) row.error = 'Unknown Obiba tag';
          else {
            row.uid = profile.uid;
            row.tag = profile.handle;
            row.name = profile.displayName;
            row.accountStatus = profile.active ? 'active' : 'inactive';
            row.payoutReady = profile.active && (this.anyAccount || (await c.query('SELECT 1 FROM payout_accounts WHERE uid = $1', [profile.uid])).rowCount === 1);
            if (!profile.active) row.error = 'Obiba account is inactive';
          }
        }
        row.network = 'stellar-testnet';
        row.asset = 'USDC';
      } else {
        row.recipientKind = 'external_wallet';
        row.privacy = 'public';
        row.accountStatus = 'external';
        const validated = validateExternalPayout(row.network, row.wallet);
        if (!validated.ok) row.error = validated.error;
        else if (row.asset !== 'USDC') row.error = 'Unsupported asset';
        else {
          row.wallet = validated.address;
          row.network = validated.spec.network;
        }
        row.payoutReady = row.error === null;
      }
      if (!row.name || !validText(row.name, 80) || !validText(row.payrollId ?? null, 80) || !validText(row.department ?? null, 80)) row.error = 'Enter valid employee details';
      if (row.email && !normalizeEmail(row.email)) row.error = 'Enter a valid email address';
      const key = identityKey(row.uid, row.network ?? null, row.wallet ?? null);
      const matchedExisting = key ? existingByIdentity.get(key) : undefined;
      if (key && (seenIdentity.has(key) || matchedExisting)) {
        row.duplicate = true;
      }
      if (row.payrollId) {
        const pid = row.payrollId.toLowerCase();
        const existingPid = existingByPayrollId.get(pid);
        const seenPid = seenPayrollId.get(pid);
        if (existingPid && existingPid.id !== matchedExisting?.id) {
          row.duplicate = true;
          if (!row.error) row.error = 'Payroll ID is already assigned to another recipient';
        } else if (seenPid && seenPid.identity !== key) {
          row.duplicate = true;
          if (!row.error) row.error = 'Duplicate payroll ID in this import';
        } else if (seenPid) {
          row.duplicate = true;
        }
        if (!seenPid) seenPayrollId.set(pid, { row: index + 1, identity: key });
      }
      if (key && !seenIdentity.has(key)) seenIdentity.set(key, index + 1);
      rows.push(row);
    }
    return rows;
  }
}
