import { randomUUID } from 'node:crypto';
import { BusinessError, forbidden } from './errors';
import { normalizeEmail, type VerifiedCaller } from './identity';
import { validateExternalPayout } from './payout-networks';
import type { Team } from './team';

export type ContactKind = 'obiba_account' | 'external_wallet';
export type BusinessContactCategory = 'employee' | 'contractor' | 'vendor' | 'recipient';

export interface PersonalContactInput {
  id?: string | null;
  kind: ContactKind;
  name: string;
  tag?: string | null;
  wallet?: string | null;
  network?: string | null;
  asset?: string | null;
  note?: string | null;
}

export interface PersonalContactView {
  id: string;
  kind: ContactKind;
  name: string;
  handle: string | null;
  wallet: string | null;
  network: string | null;
  asset: string | null;
  note: string | null;
  payoutReady: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BusinessContactInput {
  id?: string | null;
  kind: ContactKind;
  category?: string | null;
  name: string;
  tag?: string | null;
  wallet?: string | null;
  network?: string | null;
  asset?: string | null;
  email?: string | null;
  department?: string | null;
  payrollId?: string | null;
  note?: string | null;
}

export interface BusinessContactView {
  id: string;
  kind: ContactKind;
  category: BusinessContactCategory;
  name: string;
  handle: string | null;
  wallet: string | null;
  network: string | null;
  asset: string | null;
  email: string | null;
  department: string | null;
  payrollId: string | null;
  note: string | null;
  payoutReady: boolean;
  inPayroll: boolean;
  sourcePersonalContactId: string | null;
  createdAt: number;
  updatedAt: number;
}

export const CONTACTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS personal_contacts (
  id UUID PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('obiba_account', 'external_wallet')),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80 AND name !~ '[\\r\\n<>]'),
  target_uid TEXT,
  handle TEXT,
  wallet TEXT,
  network TEXT,
  asset TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK (
    (kind = 'obiba_account' AND target_uid IS NOT NULL AND wallet IS NULL)
    OR (kind = 'external_wallet' AND target_uid IS NULL AND wallet IS NOT NULL AND network IS NOT NULL AND asset IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS personal_contacts_one_uid ON personal_contacts (owner_uid, target_uid) WHERE target_uid IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS personal_contacts_one_wallet ON personal_contacts (owner_uid, lower(network), wallet) WHERE wallet IS NOT NULL;
CREATE INDEX IF NOT EXISTS personal_contacts_owner ON personal_contacts (owner_uid, name);

CREATE TABLE IF NOT EXISTS business_contacts (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES businesses (id),
  kind TEXT NOT NULL CHECK (kind IN ('obiba_account', 'external_wallet')),
  category TEXT NOT NULL DEFAULT 'recipient' CHECK (category IN ('employee', 'contractor', 'vendor', 'recipient')),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80 AND name !~ '[\\r\\n<>]'),
  target_uid TEXT,
  handle TEXT,
  wallet TEXT,
  network TEXT,
  asset TEXT,
  email TEXT,
  department TEXT,
  payroll_id TEXT,
  note TEXT,
  source_personal_contact_id UUID,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK (
    (kind = 'obiba_account' AND target_uid IS NOT NULL AND wallet IS NULL)
    OR (kind = 'external_wallet' AND target_uid IS NULL AND wallet IS NOT NULL AND network IS NOT NULL AND asset IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS business_contacts_one_uid ON business_contacts (business_id, target_uid) WHERE target_uid IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS business_contacts_one_wallet ON business_contacts (business_id, lower(network), wallet) WHERE wallet IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS business_contacts_one_payroll_id ON business_contacts (business_id, lower(payroll_id)) WHERE payroll_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS business_contacts_business ON business_contacts (business_id, name);
`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OBIBA_TAG = /^[a-z0-9_]{3,24}$/;
const NEAR_ACCOUNT = /^(?:(?:[a-z0-9_-]+\.)*[a-z0-9_-]{2,64}|[0-9a-f]{64})$/;
const CATEGORIES = new Set<BusinessContactCategory>(['employee', 'contractor', 'vendor', 'recipient']);

function cleanText(raw: string | null | undefined, max: number, label: string): string | null {
  const value = raw?.normalize('NFKC').trim().replace(/\s+/g, ' ') ?? '';
  if (!value) return null;
  if (value.length > max || /[\r\n<>\x00-\x1f]/.test(value)) throw new BusinessError('INVALID_INPUT', `Enter a valid ${label}`);
  return value;
}

function cleanCategory(raw: string | null | undefined): BusinessContactCategory {
  const value = (raw ?? 'recipient').trim().toLowerCase() as BusinessContactCategory;
  if (!CATEGORIES.has(value)) throw new BusinessError('INVALID_INPUT', 'Choose a valid contact category');
  return value;
}

function validateExternal(walletRaw: string | null | undefined, networkRaw: string | null | undefined, assetRaw: string | null | undefined, allowNear: boolean) {
  const wallet = walletRaw?.normalize('NFKC').trim() ?? '';
  const network = (networkRaw?.normalize('NFKC').trim().toLowerCase() || 'stellar-testnet');
  const asset = (assetRaw?.normalize('NFKC').trim().toUpperCase() || 'USDC');
  if (asset !== 'USDC') throw new BusinessError('INVALID_INPUT', 'Only USDC is supported');
  if (allowNear && network === 'near') {
    const nearWallet = wallet.toLowerCase();
    if (!NEAR_ACCOUNT.test(nearWallet)) throw new BusinessError('INVALID_INPUT', 'Enter a valid NEAR account address');
    return { wallet: nearWallet, network, asset };
  }
  const checked = validateExternalPayout(network, wallet);
  if (!checked.ok) throw new BusinessError('INVALID_INPUT', checked.error);
  return { wallet: checked.address, network: checked.spec.network, asset };
}

const sec = (d: Date): number => d.getTime() / 1000;

function toPersonalView(r: Record<string, any>): PersonalContactView {
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    handle: r.handle ?? null,
    wallet: r.wallet ?? null,
    network: r.network ?? null,
    asset: r.asset ?? null,
    note: r.note ?? null,
    payoutReady: r.kind === 'external_wallet' || r.payout_ready === true,
    createdAt: sec(r.created_at),
    updatedAt: sec(r.updated_at),
  };
}

function toBusinessView(r: Record<string, any>): BusinessContactView {
  return {
    id: r.id,
    kind: r.kind,
    category: r.category,
    name: r.name,
    handle: r.handle ?? null,
    wallet: r.wallet ?? null,
    network: r.network ?? null,
    asset: r.asset ?? null,
    email: r.email ?? null,
    department: r.department ?? null,
    payrollId: r.payroll_id ?? null,
    note: r.note ?? null,
    payoutReady: r.kind === 'external_wallet' || r.payout_ready === true,
    inPayroll: r.in_payroll === true,
    sourcePersonalContactId: r.source_personal_contact_id ?? null,
    createdAt: sec(r.created_at),
    updatedAt: sec(r.updated_at),
  };
}

export class ContactsService {
  constructor(private readonly team: Team) {}

  async listPersonal(caller: VerifiedCaller): Promise<PersonalContactView[]> {
    const { rows } = await this.team.db.query(
      `SELECT c.*, (p.uid IS NOT NULL) AS payout_ready
         FROM personal_contacts c
         LEFT JOIN payout_accounts p ON p.uid = c.target_uid
        WHERE c.owner_uid = $1
        ORDER BY lower(c.name), c.created_at DESC`,
      [caller.uid],
    );
    return rows.map(toPersonalView);
  }

  async savePersonal(caller: VerifiedCaller, input: PersonalContactInput): Promise<PersonalContactView> {
    if (input.kind !== 'obiba_account' && input.kind !== 'external_wallet') {
      throw new BusinessError('INVALID_INPUT', 'Choose an Obiba user or external wallet');
    }
    const editId = input.id ? (UUID.test(input.id) ? input.id : null) : null;
    if (input.id && !editId) throw new BusinessError('NOT_FOUND', 'Contact not found');
    const note = cleanText(input.note, 140, 'note');

    let name = cleanText(input.name, 80, 'name');
    let targetUid: string | null = null;
    let handle: string | null = null;
    let wallet: string | null = null;
    let network: string | null = null;
    let asset: string | null = null;

    if (input.kind === 'obiba_account') {
      const cleanTag = input.tag?.normalize('NFKC').trim().replace(/^@/, '').toLowerCase() ?? '';
      if (!OBIBA_TAG.test(cleanTag)) throw new BusinessError('INVALID_INPUT', 'Enter a valid Obiba @tag');
      const profile = await this.team.resolveHandle(cleanTag);
      if (!profile || !profile.active) throw new BusinessError('NOT_FOUND', 'No active Obiba account matches that @tag');
      if (profile.uid === caller.uid) throw new BusinessError('INVALID_INPUT', 'You cannot save your own account as a contact');
      targetUid = profile.uid;
      handle = profile.handle;
      name = name ?? profile.displayName;
      network = 'stellar-testnet';
      asset = 'USDC';
    } else {
      if (!name) throw new BusinessError('INVALID_INPUT', 'Enter a contact name');
      const ext = validateExternal(input.wallet, input.network, input.asset, true);
      wallet = ext.wallet;
      network = ext.network;
      asset = ext.asset;
    }

    return this.team.tx(async (c) => {
      const now = this.team.now();
      if (targetUid) {
        const dup = await c.query(
          'SELECT id FROM personal_contacts WHERE owner_uid = $1 AND target_uid = $2 AND ($3::uuid IS NULL OR id <> $3)',
          [caller.uid, targetUid, editId],
        );
        if (dup.rowCount) throw new BusinessError('DUPLICATE_CONTACT', 'This Obiba user is already in your contacts');
      }
      if (wallet && network) {
        const dup = await c.query(
          'SELECT id FROM personal_contacts WHERE owner_uid = $1 AND lower(network) = lower($2) AND wallet = $3 AND ($4::uuid IS NULL OR id <> $4)',
          [caller.uid, network, wallet, editId],
        );
        if (dup.rowCount) throw new BusinessError('DUPLICATE_CONTACT', 'This wallet address is already in your contacts');
      }

      try {
        let contactId: string;
        if (editId) {
          const updated = await c.query(
            `UPDATE personal_contacts
                SET kind = $3, name = $4, target_uid = $5, handle = $6, wallet = $7, network = $8, asset = $9, note = $10, updated_at = to_timestamp($11)
              WHERE id = $1 AND owner_uid = $2
            RETURNING id`,
            [editId, caller.uid, input.kind, name, targetUid, handle, wallet, network, asset, note, now],
          );
          if (!updated.rowCount) throw new BusinessError('NOT_FOUND', 'Contact not found');
          contactId = editId;
        } else {
          contactId = randomUUID();
          await c.query(
            `INSERT INTO personal_contacts (id, owner_uid, kind, name, target_uid, handle, wallet, network, asset, note, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,to_timestamp($11),to_timestamp($11))`,
            [contactId, caller.uid, input.kind, name, targetUid, handle, wallet, network, asset, note, now],
          );
        }
        const { rows } = await c.query(
          `SELECT c.*, (p.uid IS NOT NULL) AS payout_ready
             FROM personal_contacts c
             LEFT JOIN payout_accounts p ON p.uid = c.target_uid
            WHERE c.id = $1`,
          [contactId],
        );
        return toPersonalView(rows[0]);
      } catch (err: unknown) {
        if ((err as { code?: string })?.code === '23505') {
          throw new BusinessError('DUPLICATE_CONTACT', 'This contact is already saved');
        }
        throw err;
      }
    });
  }

  async deletePersonal(caller: VerifiedCaller, contactId: string): Promise<boolean> {
    if (!UUID.test(contactId)) throw new BusinessError('NOT_FOUND', 'Contact not found');
    const result = await this.team.db.query('DELETE FROM personal_contacts WHERE id = $1 AND owner_uid = $2', [contactId, caller.uid]);
    if (!result.rowCount) throw new BusinessError('NOT_FOUND', 'Contact not found');
    return true;
  }

  async listBusiness(caller: VerifiedCaller, businessId: string): Promise<BusinessContactView[]> {
    const ctx = await this.team.provision(caller, businessId);
    const canView =
      ctx.actions.includes('employees.view') ||
      ctx.actions.includes('treasury.manage') ||
      ctx.actions.includes('payments.view') ||
      ctx.actions.includes('payroll.view');
    if (!canView) {
      await this.team.audit(this.team.db, ctx.id, caller.uid, 'denied:contacts.view');
      throw forbidden();
    }
    const { rows } = await this.team.db.query(
      `SELECT c.*,
              (p.uid IS NOT NULL) AS payout_ready,
              EXISTS (
                SELECT 1 FROM employees e
                 WHERE e.business_id = c.business_id
                   AND e.state <> 'removed'
                   AND ((c.target_uid IS NOT NULL AND e.uid = c.target_uid) OR (c.wallet IS NOT NULL AND e.wallet = c.wallet AND lower(coalesce(e.network, 'stellar-testnet')) = lower(coalesce(c.network, 'stellar-testnet'))))
              ) AS in_payroll
         FROM business_contacts c
         LEFT JOIN payout_accounts p ON p.uid = c.target_uid
        WHERE c.business_id = $1
        ORDER BY lower(c.name), c.created_at DESC`,
      [ctx.id],
    );
    return rows.map(toBusinessView);
  }

  async saveBusiness(caller: VerifiedCaller, businessId: string, input: BusinessContactInput): Promise<BusinessContactView> {
    const ctx = await this.team.provision(caller, businessId);
    const canManage = ctx.actions.includes('employees.invite') || ctx.actions.includes('treasury.manage');
    if (!canManage) {
      await this.team.audit(this.team.db, ctx.id, caller.uid, 'denied:contacts.manage');
      throw forbidden();
    }
    if (input.kind !== 'obiba_account' && input.kind !== 'external_wallet') {
      throw new BusinessError('INVALID_INPUT', 'Choose an Obiba user or external wallet');
    }
    const editId = input.id ? (UUID.test(input.id) ? input.id : null) : null;
    if (input.id && !editId) throw new BusinessError('NOT_FOUND', 'Contact not found');

    const category = cleanCategory(input.category);
    const department = cleanText(input.department, 80, 'department');
    const payrollId = cleanText(input.payrollId, 80, 'payroll ID');
    const note = cleanText(input.note, 140, 'note');
    const rawEmail = cleanText(input.email, 120, 'email');
    const email = rawEmail ? normalizeEmail(rawEmail) : null;
    if (rawEmail && !email) throw new BusinessError('INVALID_INPUT', 'Enter a valid email address');

    let name = cleanText(input.name, 80, 'name');
    let targetUid: string | null = null;
    let handle: string | null = null;
    let wallet: string | null = null;
    let network: string | null = null;
    let asset: string | null = null;

    if (input.kind === 'obiba_account') {
      const cleanTag = input.tag?.normalize('NFKC').trim().replace(/^@/, '').toLowerCase() ?? '';
      if (!OBIBA_TAG.test(cleanTag)) throw new BusinessError('INVALID_INPUT', 'Enter a valid Obiba @tag');
      const profile = await this.team.resolveHandle(cleanTag);
      if (!profile || !profile.active) throw new BusinessError('NOT_FOUND', 'No active Obiba account matches that @tag');
      targetUid = profile.uid;
      handle = profile.handle;
      name = name ?? profile.displayName;
      network = 'stellar-testnet';
      asset = 'USDC';
    } else {
      if (!name) throw new BusinessError('INVALID_INPUT', 'Enter a contact name');
      const ext = validateExternal(input.wallet, input.network, input.asset, false);
      wallet = ext.wallet;
      network = ext.network;
      asset = ext.asset;
    }

    return this.team.tx(async (c) => {
      await c.query('SELECT id FROM businesses WHERE id = $1 FOR UPDATE', [ctx.id]);
      const now = this.team.now();

      if (targetUid) {
        const dup = await c.query(
          'SELECT id FROM business_contacts WHERE business_id = $1 AND target_uid = $2 AND ($3::uuid IS NULL OR id <> $3)',
          [ctx.id, targetUid, editId],
        );
        if (dup.rowCount) throw new BusinessError('DUPLICATE_CONTACT', 'This Obiba user is already in this business directory');
      }
      if (wallet && network) {
        const dup = await c.query(
          'SELECT id FROM business_contacts WHERE business_id = $1 AND lower(network) = lower($2) AND wallet = $3 AND ($4::uuid IS NULL OR id <> $4)',
          [ctx.id, network, wallet, editId],
        );
        if (dup.rowCount) throw new BusinessError('DUPLICATE_CONTACT', 'This wallet address is already in this business directory');
      }
      if (payrollId) {
        const dup = await c.query(
          'SELECT id FROM business_contacts WHERE business_id = $1 AND lower(payroll_id) = lower($2) AND ($3::uuid IS NULL OR id <> $3)',
          [ctx.id, payrollId, editId],
        );
        if (dup.rowCount) throw new BusinessError('DUPLICATE_CONTACT', 'Payroll ID is already assigned to another business contact');
      }

      try {
        let contactId: string;
        if (editId) {
          const updated = await c.query(
            `UPDATE business_contacts
                SET kind = $3, category = $4, name = $5, target_uid = $6, handle = $7, wallet = $8, network = $9, asset = $10,
                    email = $11, department = $12, payroll_id = $13, note = $14, updated_at = to_timestamp($15)
              WHERE id = $1 AND business_id = $2
            RETURNING id`,
            [editId, ctx.id, input.kind, category, name, targetUid, handle, wallet, network, asset, email, department, payrollId, note, now],
          );
          if (!updated.rowCount) throw new BusinessError('NOT_FOUND', 'Contact not found');
          contactId = editId;
          await this.team.audit(c, ctx.id, caller.uid, 'contact.updated', contactId);

          if (targetUid || wallet) {
            const empMatch = await c.query(
              `SELECT id FROM employees
                WHERE business_id = $1 AND state <> 'removed'
                  AND (($2::text IS NOT NULL AND uid = $2) OR ($3::text IS NOT NULL AND wallet = $3 AND lower(coalesce(network, 'stellar-testnet')) = lower(coalesce($4, 'stellar-testnet'))))`,
              [ctx.id, targetUid, wallet, network],
            );
            if (empMatch.rows[0]) {
              const empId = empMatch.rows[0].id as string;
              const pidConflict = payrollId
                ? (await c.query("SELECT 1 FROM employees WHERE business_id = $1 AND id <> $2 AND state <> 'removed' AND lower(payroll_id) = lower($3)", [ctx.id, empId, payrollId])).rowCount ?? 0
                : 0;
              await c.query(
                `UPDATE employees
                    SET name = $3, department = $4, email = coalesce($5, email), payroll_id = CASE WHEN $7 = 0 THEN $6 ELSE payroll_id END
                  WHERE id = $1 AND business_id = $2`,
                [empId, ctx.id, name, department, email, payrollId, pidConflict],
              );
            }
          }
        } else {
          contactId = randomUUID();
          await c.query(
            `INSERT INTO business_contacts (
              id, business_id, kind, category, name, target_uid, handle, wallet, network, asset,
              email, department, payroll_id, note, created_by, created_at, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,to_timestamp($16),to_timestamp($16))`,
            [contactId, ctx.id, input.kind, category, name, targetUid, handle, wallet, network, asset, email, department, payrollId, note, caller.uid, now],
          );
          await this.team.audit(c, ctx.id, caller.uid, 'contact.created', contactId);
        }

        const { rows } = await c.query(
          `SELECT c.*,
                  (p.uid IS NOT NULL) AS payout_ready,
                  EXISTS (
                    SELECT 1 FROM employees e
                     WHERE e.business_id = c.business_id
                       AND e.state <> 'removed'
                       AND ((c.target_uid IS NOT NULL AND e.uid = c.target_uid) OR (c.wallet IS NOT NULL AND e.wallet = c.wallet AND lower(coalesce(e.network, 'stellar-testnet')) = lower(coalesce(c.network, 'stellar-testnet'))))
                  ) AS in_payroll
             FROM business_contacts c
             LEFT JOIN payout_accounts p ON p.uid = c.target_uid
            WHERE c.id = $1`,
          [contactId],
        );
        return toBusinessView(rows[0]);
      } catch (err: unknown) {
        if ((err as { code?: string })?.code === '23505') {
          throw new BusinessError('DUPLICATE_CONTACT', 'This contact is already in the business directory');
        }
        throw err;
      }
    });
  }

  async deleteBusiness(caller: VerifiedCaller, businessId: string, contactId: string): Promise<boolean> {
    if (!UUID.test(contactId)) throw new BusinessError('NOT_FOUND', 'Contact not found');
    const ctx = await this.team.provision(caller, businessId);
    const canManage = ctx.actions.includes('employees.invite') || ctx.actions.includes('treasury.manage');
    if (!canManage) {
      await this.team.audit(this.team.db, ctx.id, caller.uid, 'denied:contacts.manage');
      throw forbidden();
    }
    return this.team.tx(async (c) => {
      const result = await c.query('DELETE FROM business_contacts WHERE id = $1 AND business_id = $2', [contactId, ctx.id]);
      if (!result.rowCount) throw new BusinessError('NOT_FOUND', 'Contact not found');
      await this.team.audit(c, ctx.id, caller.uid, 'contact.deleted', contactId);
      return true;
    });
  }

  async addPersonalToBusiness(
    caller: VerifiedCaller,
    businessId: string,
    personalContactId: string,
    opts: { category?: string | null; department?: string | null; payrollId?: string | null },
  ): Promise<BusinessContactView> {
    if (!UUID.test(personalContactId)) throw new BusinessError('NOT_FOUND', 'Personal contact not found');
    const ctx = await this.team.provision(caller, businessId);
    const canManage = ctx.actions.includes('employees.invite') || ctx.actions.includes('treasury.manage');
    if (!canManage) {
      await this.team.audit(this.team.db, ctx.id, caller.uid, 'denied:contacts.manage');
      throw forbidden();
    }
    const category = cleanCategory(opts.category);
    const department = cleanText(opts.department, 80, 'department');
    const payrollId = cleanText(opts.payrollId, 80, 'payroll ID');

    return this.team.tx(async (c) => {
      await c.query('SELECT id FROM businesses WHERE id = $1 FOR UPDATE', [ctx.id]);
      const srcRows = await c.query('SELECT * FROM personal_contacts WHERE id = $1 AND owner_uid = $2', [personalContactId, caller.uid]);
      const src = srcRows.rows[0];
      if (!src) throw new BusinessError('NOT_FOUND', 'Personal contact not found');
      if (src.kind === 'external_wallet') {
        const checked = validateExternalPayout(src.network, src.wallet);
        if (!checked.ok || (src.asset ?? 'USDC') !== 'USDC') {
          throw new BusinessError('INVALID_INPUT', checked.ok ? 'Unsupported payout asset' : checked.error);
        }
      }

      if (src.target_uid) {
        const dup = await c.query('SELECT 1 FROM business_contacts WHERE business_id = $1 AND target_uid = $2', [ctx.id, src.target_uid]);
        if (dup.rowCount) throw new BusinessError('DUPLICATE_CONTACT', 'This Obiba user is already in this business directory');
      }
      if (src.wallet && src.network) {
        const dup = await c.query('SELECT 1 FROM business_contacts WHERE business_id = $1 AND lower(network) = lower($2) AND wallet = $3', [ctx.id, src.network, src.wallet]);
        if (dup.rowCount) throw new BusinessError('DUPLICATE_CONTACT', 'This wallet address is already in this business directory');
      }
      if (payrollId) {
        const dup = await c.query('SELECT 1 FROM business_contacts WHERE business_id = $1 AND lower(payroll_id) = lower($2)', [ctx.id, payrollId]);
        if (dup.rowCount) throw new BusinessError('DUPLICATE_CONTACT', 'Payroll ID is already assigned to another business contact');
      }

      const now = this.team.now();
      const id = randomUUID();
      try {
        await c.query(
          `INSERT INTO business_contacts (
            id, business_id, kind, category, name, target_uid, handle, wallet, network, asset,
            email, department, payroll_id, note, source_personal_contact_id, created_by, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,$11,$12,$13,$14,$15,to_timestamp($16),to_timestamp($16))`,
          [id, ctx.id, src.kind, category, src.name, src.target_uid, src.handle, src.wallet, src.network, src.asset, department, payrollId, src.note, src.id, caller.uid, now],
        );
      } catch (err: unknown) {
        if ((err as { code?: string })?.code === '23505') {
          throw new BusinessError('DUPLICATE_CONTACT', 'This contact is already in the business directory');
        }
        throw err;
      }

      await this.team.audit(c, ctx.id, caller.uid, 'contact.imported_from_personal', id);
      const { rows } = await c.query(
        `SELECT c.*,
                (p.uid IS NOT NULL) AS payout_ready,
                EXISTS (
                  SELECT 1 FROM employees e
                   WHERE e.business_id = c.business_id
                     AND e.state <> 'removed'
                     AND ((c.target_uid IS NOT NULL AND e.uid = c.target_uid) OR (c.wallet IS NOT NULL AND e.wallet = c.wallet AND lower(coalesce(e.network, 'stellar-testnet')) = lower(coalesce(c.network, 'stellar-testnet'))))
                ) AS in_payroll
           FROM business_contacts c
           LEFT JOIN payout_accounts p ON p.uid = c.target_uid
          WHERE c.id = $1`,
        [id],
      );
      return toBusinessView(rows[0]);
    });
  }
}
