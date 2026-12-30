import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { emailJob } from '@obiba/domain';
import { BusinessError, forbidden } from './errors';
import { queueEmail } from './handoff';
import type { LiveDirectory, VerifiedCaller } from './identity';
import { maxFeeUnits6For, moveFeeCeilingUnits6, validateExternalPayout } from './payout-networks';
import { defaultTreasuryAccount, type Team } from './team';

export type TreasuryTransferKind = 'personal_to_business' | 'business_to_personal' | 'business_to_recipient' | 'business_to_external' | 'commerce_to_business' | 'deposit_to_business' | 'checkout_refund';
export type TreasuryTransferDirection = 'in' | 'out';
export type TreasuryTransferState = 'pending_approval' | 'processing' | 'completed' | 'rejected' | 'failed';

export interface TreasuryTransferView {
  id: string;
  clientId: string;
  kind: TreasuryTransferKind;
  direction: TreasuryTransferDirection;
  asset: string;
  units: string;
  state: TreasuryTransferState;
  instructionHash: string;
  sourceLabel: string;
  destinationLabel: string;
  recipientHandle: string | null;
  recipientName: string | null;
  network: string | null;
  destinationAddress: string | null;
  executionRoute: string | null;
  maxFeeUnits: string;
  feeUnits: string | null;
  txHash: string | null;
  note: string | null;
  createdBy: string;
  createdAt: number;
  decidedBy: string | null;
  decidedAt: number | null;
  completedAt: number | null;
  failureReason: string | null;
}

export interface BusinessTreasuryView {
  asset: string;
  decimals: number;
  availableUnits: string;
  reservedUnits: string;
  pendingCount: number;
  maxTransferUnits: string;
  requiresApproval: boolean;
  canFund: boolean;
  canTransfer: boolean;
  canApprove: boolean;
  transfers: TreasuryTransferView[];
}

export const TREASURY_ASSET = 'USDC';
export const TREASURY_DECIMALS = 6;
export const DEFAULT_MAX_TREASURY_TRANSFER_UNITS = 100_000_000_000n;

export const TREASURY_SCHEMA = `
CREATE TABLE IF NOT EXISTS business_treasury_accounts (
  business_id UUID PRIMARY KEY REFERENCES businesses (id),
  asset TEXT NOT NULL DEFAULT 'USDC' CHECK (asset = 'USDC'),
  available_units NUMERIC(39, 0) NOT NULL DEFAULT 0 CHECK (available_units >= 0),
  reserved_units NUMERIC(39, 0) NOT NULL DEFAULT 0 CHECK (reserved_units >= 0),
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS business_treasury_transfers (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES businesses (id),
  client_id TEXT NOT NULL CHECK (length(client_id) BETWEEN 8 AND 128 AND client_id !~ '[\\r\\n]'),
  kind TEXT NOT NULL CHECK (kind IN ('personal_to_business', 'business_to_personal', 'business_to_recipient')),
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  asset TEXT NOT NULL CHECK (asset = 'USDC'),
  units NUMERIC(39, 0) NOT NULL CHECK (units > 0),
  state TEXT NOT NULL CHECK (state IN ('pending_approval', 'processing', 'completed', 'rejected', 'failed')),
  instruction_hash TEXT NOT NULL CHECK (instruction_hash ~ '^[0-9a-f]{64}$'),
  source_label TEXT NOT NULL,
  destination_label TEXT NOT NULL,
  recipient_uid TEXT,
  recipient_handle TEXT,
  recipient_name TEXT,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  failure_reason TEXT,
  UNIQUE (business_id, client_id),
  CHECK (decided_by IS NULL OR decided_by <> created_by)
);
CREATE INDEX IF NOT EXISTS business_treasury_transfers_recent ON business_treasury_transfers (business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS business_treasury_transfers_state ON business_treasury_transfers (business_id, state);
ALTER TABLE business_treasury_transfers DROP CONSTRAINT IF EXISTS business_treasury_transfers_kind_check;
ALTER TABLE business_treasury_transfers ADD CONSTRAINT business_treasury_transfers_kind_check
  CHECK (kind IN ('personal_to_business', 'business_to_personal', 'business_to_recipient', 'business_to_external', 'commerce_to_business', 'deposit_to_business', 'checkout_refund'));
ALTER TABLE business_treasury_transfers ADD COLUMN IF NOT EXISTS funding_id UUID UNIQUE;
ALTER TABLE business_treasury_transfers ADD COLUMN IF NOT EXISTS network TEXT;
ALTER TABLE business_treasury_transfers ADD COLUMN IF NOT EXISTS destination_address TEXT;
ALTER TABLE business_treasury_transfers ADD COLUMN IF NOT EXISTS execution_route TEXT;
ALTER TABLE business_treasury_transfers ADD COLUMN IF NOT EXISTS max_fee_units NUMERIC(39, 0) NOT NULL DEFAULT 0 CHECK (max_fee_units >= 0);
ALTER TABLE business_treasury_transfers ADD COLUMN IF NOT EXISTS fee_units NUMERIC(39, 0);
ALTER TABLE business_treasury_transfers ADD COLUMN IF NOT EXISTS tx_hash TEXT;
ALTER TABLE business_treasury_transfers ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
`;

const UNITS = /^[1-9]\d{0,38}$/;
const CLIENT_ID = /^[A-Za-z0-9_.:-]{8,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const APPROVER_ROLES = new Set(['admin', 'payroll_checker', 'treasury_operator']);
const mayApprove = (b: { role: string; actions: string[] }) =>
  APPROVER_ROLES.has(b.role) && (b.actions.includes('treasury.manage') || b.actions.includes('payroll.approve'));

function parseUnits(raw: string, maxUnits: bigint): bigint {
  const value = raw.trim();
  if (!UNITS.test(value)) throw new BusinessError('INVALID_INPUT', 'Enter a valid transfer amount');
  const units = BigInt(value);
  if (units <= 0n) throw new BusinessError('INVALID_INPUT', 'Enter an amount greater than zero');
  if (units > maxUnits) throw new BusinessError('LIMIT_EXCEEDED', 'Transfer exceeds the business limit');
  return units;
}

function cleanClientId(raw: string): string {
  const value = raw.trim();
  if (!CLIENT_ID.test(value)) throw new BusinessError('INVALID_INPUT', 'Missing transfer reference');
  return value;
}

function cleanNote(raw: string | null | undefined): string | null {
  const value = raw?.normalize('NFKC').trim().replace(/\s+/g, ' ') ?? '';
  if (!value) return null;
  if (value.length > 140 || /[\r\n<>]/.test(value)) throw new BusinessError('INVALID_INPUT', 'Keep the note under 140 characters');
  return value;
}

function transferInstructionHash(input: {
  businessId: string;
  kind: TreasuryTransferKind;
  asset: string;
  units: string;
  recipientUid: string | null;
  destinationLabel: string;
  network?: string | null;
  destinationAddress?: string | null;
  maxFeeUnits?: string | null;
}): string {
  const payload: Record<string, unknown> = {
    v: 1,
    businessId: input.businessId,
    kind: input.kind,
    asset: input.asset,
    units: input.units,
    recipientUid: input.recipientUid,
    destinationLabel: input.destinationLabel,
  };
  if (input.kind === 'business_to_external') {
    payload.network = input.network ?? null;
    payload.destinationAddress = input.destinationAddress ?? null;
    payload.maxFeeUnits = input.maxFeeUnits ?? '0';
  }
  return createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}

const seconds = (d: Date | null): number | null => (d ? d.getTime() / 1000 : null);

function toView(r: Record<string, any>): TreasuryTransferView {
  return {
    id: r.id,
    clientId: r.client_id,
    kind: r.kind,
    direction: r.direction,
    asset: r.asset,
    units: String(r.units),
    state: r.state,
    instructionHash: r.instruction_hash,
    sourceLabel: r.source_label,
    destinationLabel: r.destination_label,
    recipientHandle: r.recipient_handle ?? null,
    recipientName: r.recipient_name ?? null,
    network: r.network ?? null,
    destinationAddress: r.destination_address ?? null,
    executionRoute: r.execution_route ?? null,
    maxFeeUnits: String(r.max_fee_units ?? '0'),
    feeUnits: r.fee_units !== null && r.fee_units !== undefined ? String(r.fee_units) : null,
    txHash: r.tx_hash ?? null,
    note: r.note ?? null,
    createdBy: r.created_by,
    createdAt: seconds(r.created_at)!,
    decidedBy: r.decided_by ?? null,
    decidedAt: seconds(r.decided_at),
    completedAt: seconds(r.completed_at),
    failureReason: r.failure_reason ?? null,
  };
}

export class BusinessTreasuryService {
  constructor(
    private readonly team: Team,
    private readonly maxUnits: bigint = DEFAULT_MAX_TREASURY_TRANSFER_UNITS,
  ) {}

  private async ensureAccount(c: PoolClient, businessId: string): Promise<{ available: bigint; reserved: bigint }> {
    const now = this.team.now();
    await c.query(
      `INSERT INTO business_treasury_accounts (business_id, asset, available_units, reserved_units, updated_at)
       VALUES ($1, $2, 0, 0, to_timestamp($3))
       ON CONFLICT (business_id) DO NOTHING`,
      [businessId, TREASURY_ASSET, now],
    );
    const { rows } = await c.query(
      'SELECT available_units::text AS available, reserved_units::text AS reserved FROM business_treasury_accounts WHERE business_id = $1 FOR UPDATE',
      [businessId],
    );
    return { available: BigInt(rows[0].available), reserved: BigInt(rows[0].reserved) };
  }

  private async hasOtherApprover(canonicalId: string, callerUid: string): Promise<boolean> {
    const members = await this.team.membersOf(canonicalId);
    return members.some((m) => m.uid !== callerUid && APPROVER_ROLES.has(m.role));
  }

  async summary(caller: VerifiedCaller, businessId: string): Promise<BusinessTreasuryView> {
    const ctx = await this.team.provision(caller, businessId);
    const canView =
      ctx.actions.includes('treasury.manage') ||
      ctx.actions.includes('payroll.view') ||
      ctx.actions.includes('payments.view');
    if (!canView) {
      await this.team.audit(this.team.db, ctx.id, caller.uid, 'denied:treasury.view');
      throw forbidden();
    }
    const info = await this.team.businessInfo(ctx.canonicalId);
    const isOwner = info?.ownerUid === caller.uid;
    const otherApprover = await this.hasOtherApprover(ctx.canonicalId, caller.uid);
    const canTransfer = ctx.actions.includes('treasury.manage');
    const canApprove = mayApprove(ctx);

    return this.team.tx(async (c) => {
      const account = await this.ensureAccount(c, ctx.id);
      const { rows } = await c.query(
        'SELECT * FROM business_treasury_transfers WHERE business_id = $1 ORDER BY created_at DESC LIMIT 200',
        [ctx.id],
      );
      const transfers = rows.map(toView);
      const pendingCount = transfers.filter((x) => x.state === 'pending_approval' || x.state === 'processing').length;
      return {
        asset: TREASURY_ASSET,
        decimals: TREASURY_DECIMALS,
        availableUnits: account.available.toString(),
        reservedUnits: account.reserved.toString(),
        pendingCount,
        maxTransferUnits: this.maxUnits.toString(),
        requiresApproval: otherApprover || !isOwner,
        canFund: isOwner,
        canTransfer,
        canApprove,
        transfers,
      };
    });
  }

  async fund(
    caller: VerifiedCaller,
    businessId: string,
    input: { units: string; clientId: string; note?: string | null; sourceAccountId?: string | null },
  ): Promise<TreasuryTransferView> {
    const ctx = await this.team.provision(caller, businessId);
    const info = await this.team.businessInfo(ctx.canonicalId);
    if (!info || info.ownerUid !== caller.uid) {
      await this.team.audit(this.team.db, ctx.id, caller.uid, 'denied:treasury.fund');
      throw forbidden();
    }
    const units = parseUnits(input.units, this.maxUnits);
    const clientId = cleanClientId(input.clientId);
    const note = cleanNote(input.note);
    const sourceAccountId = input.sourceAccountId?.trim().toLowerCase() ?? '';
    if (!UUID.test(sourceAccountId)) throw new BusinessError('INVALID_INPUT', 'Choose the account to add funds from');

    const prior = await this.team.db.query(
      'SELECT * FROM business_treasury_transfers WHERE business_id = $1 AND client_id = $2',
      [ctx.id, clientId],
    );
    if (prior.rows[0]) {
      const row = prior.rows[0];
      if (row.kind !== 'personal_to_business' || !row.funding_id || String(row.units) !== units.toString()) {
        throw new BusinessError('CONFLICT', 'This transfer reference was already used');
      }
      await this.settleMain(String(row.funding_id), String(row.id));
      return toView(row);
    }

    const begun = await this.team.funding.beginTreasuryFunding({
      fundingId: randomUUID(),
      uid: caller.uid,
      businessId: ctx.canonicalId,
      sourceAccountId,
      clientId,
      units: units.toString(),
      note,
    });
    if (begun.status === 'FORBIDDEN') {
      await this.team.audit(this.team.db, ctx.id, caller.uid, 'denied:treasury.fund');
      throw forbidden();
    }
    if (begun.status === 'INSUFFICIENT_FUNDS') throw new BusinessError('INSUFFICIENT_FUNDS', 'Not enough available balance in that account');
    if (begun.status === 'CONFLICT') throw new BusinessError('CONFLICT', 'This transfer reference was already used');
    if (begun.status.startsWith('SOURCE_') || begun.status === 'ASSET_UNSUPPORTED') {
      throw new BusinessError('SOURCE_UNAVAILABLE', 'You cannot add funds from that account');
    }
    if (begun.status !== 'OK' || !begun.fundingId) throw new BusinessError('INVALID_INPUT', 'Enter a valid transfer amount');
    if (begun.state === 'FAILED') throw new BusinessError('FAILED', 'This transfer did not go through');

    const callerProfile = await this.team.profile(caller.uid);
    const view = await this.creditFunding({
      fundingId: begun.fundingId,
      businessId: ctx.id,
      businessName: ctx.name,
      clientId,
      units: units.toString(),
      note,
      createdBy: caller.uid,
      sourceLabel: callerProfile?.handle ? `Personal (@${callerProfile.handle})` : 'Personal account',
    });
    await this.settleMain(begun.fundingId, view.id);
    return view;
  }

  private async settleMain(fundingId: string, transferId: string): Promise<void> {
    const out = await this.team.funding.completeTreasuryFunding(fundingId, transferId);
    if (out !== 'OK') throw new BusinessError('PROCESSING', 'Your transfer is still processing');
  }

  private async creditFunding(f: {
    fundingId: string;
    businessId: string;
    businessName: string;
    clientId: string;
    units: string;
    note: string | null;
    createdBy: string;
    sourceLabel: string;
  }): Promise<TreasuryTransferView> {
    return this.team.tx(async (c) => {
      await this.ensureAccount(c, f.businessId);
      const existing = await c.query('SELECT * FROM business_treasury_transfers WHERE funding_id = $1', [f.fundingId]);
      if (existing.rows[0]) return toView(existing.rows[0]);

      const now = this.team.now();
      const id = randomUUID();
      const destinationLabel = `${f.businessName} Treasury`;
      const hash = transferInstructionHash({
        businessId: f.businessId,
        kind: 'personal_to_business',
        asset: TREASURY_ASSET,
        units: f.units,
        recipientUid: null,
        destinationLabel,
      });
      const { rows } = await c.query(
        `INSERT INTO business_treasury_transfers (
          id, business_id, client_id, kind, direction, asset, units, state, instruction_hash,
          source_label, destination_label, recipient_uid, recipient_handle, recipient_name, note,
          created_by, created_at, completed_at, funding_id
        ) VALUES ($1,$2,$3,'personal_to_business','in',$4,$5,'completed',$6,$7,$8,NULL,NULL,NULL,$9,$10,to_timestamp($11),to_timestamp($11),$12)
        RETURNING *`,
        [id, f.businessId, f.clientId, TREASURY_ASSET, f.units, hash, f.sourceLabel, destinationLabel, f.note, f.createdBy, now, f.fundingId],
      );
      await c.query(
        'UPDATE business_treasury_accounts SET available_units = available_units + $2, updated_at = to_timestamp($3) WHERE business_id = $1',
        [f.businessId, f.units, now],
      );
      await this.team.audit(c, f.businessId, f.createdBy, 'treasury.funded', id);
      await queueEmail(
        c,
        emailJob('TREASURY_FUNDED', { uid: f.createdBy }, `confidential:treasury:${id}:funded`, {
          businessName: f.businessName.slice(0, 80),
          units: f.units,
          decimals: TREASURY_DECIMALS,
          currency: TREASURY_ASSET,
          transferId: id,
          at: new Date(now * 1000).toISOString(),
        }),
        now,
      );
      return toView(rows[0]);
    });
  }

  async settlePendingFundings(limit = 20, minAgeSeconds = 30): Promise<number> {
    let done = 0;
    for (const f of await this.team.funding.pendingTreasuryFundings(limit, minAgeSeconds)) {
      if (!UNITS.test(f.units) || !/^[0-9a-f]{24}$/.test(f.businessId) || !CLIENT_ID.test(f.clientId)) {
        await this.team.funding.failTreasuryFunding(f.fundingId, 'invalid_funding');
        continue;
      }
      const { rows } = await this.team.db.query('SELECT id, name FROM businesses WHERE canonical_id = $1', [f.businessId]);
      if (!rows[0]) {
        await this.team.funding.failTreasuryFunding(f.fundingId, 'business_missing');
        continue;
      }
      const profile = await this.team.profile(f.createdBy);
      const view = await this.creditFunding({
        fundingId: f.fundingId,
        businessId: rows[0].id,
        businessName: rows[0].name,
        clientId: f.clientId,
        units: f.units,
        note: f.note,
        createdBy: f.createdBy,
        sourceLabel: profile?.handle ? `Personal (@${profile.handle})` : 'Personal account',
      });
      if ((await this.team.funding.completeTreasuryFunding(f.fundingId, view.id)) === 'OK') done++;
    }
    return done;
  }

  async createTransfer(
    caller: VerifiedCaller,
    businessId: string,
    input: {
      kind: 'business_to_personal' | 'business_to_recipient' | 'business_to_external';
      units: string;
      clientId: string;
      recipientTag?: string | null;
      network?: string | null;
      destinationAddress?: string | null;
      note?: string | null;
    },
  ): Promise<TreasuryTransferView> {
    const ctx = await this.team.provision(caller, businessId);
    if (!ctx.actions.includes('treasury.manage')) {
      await this.team.audit(this.team.db, ctx.id, caller.uid, 'denied:treasury.manage');
      throw forbidden();
    }
    const info = await this.team.businessInfo(ctx.canonicalId);
    const isOwner = info?.ownerUid === caller.uid;
    if (input.kind === 'business_to_personal' && !isOwner) {
      await this.team.audit(this.team.db, ctx.id, caller.uid, 'denied:treasury.withdraw_personal');
      throw forbidden();
    }

    const units = parseUnits(input.units, this.maxUnits);
    const clientId = cleanClientId(input.clientId);
    const note = cleanNote(input.note);

    let recipientUid: string | null = null;
    let recipientHandle: string | null = null;
    let recipientName: string | null = null;
    let destinationLabel: string;
    let network: string | null = null;
    let destinationAddress: string | null = null;
    let executionRoute: string | null = null;
    let maxFeeUnits = 0n;

    if (input.kind === 'business_to_personal') {
      const ownerProfile = await this.team.profile(caller.uid);
      recipientUid = caller.uid;
      recipientHandle = ownerProfile?.handle ?? null;
      recipientName = ownerProfile?.displayName ?? 'Personal account';
      destinationLabel = ownerProfile?.handle ? `Personal (@${ownerProfile.handle})` : 'Personal account';
    } else if (input.kind === 'business_to_recipient') {
      const cleanTag = input.recipientTag?.normalize('NFKC').trim().replace(/^@/, '').toLowerCase() ?? '';
      if (!/^[a-z0-9_]{3,24}$/.test(cleanTag)) throw new BusinessError('INVALID_INPUT', 'Enter a valid Obiba @tag');
      const profile = await this.team.resolveHandle(cleanTag);
      if (!profile || !profile.active) throw new BusinessError('NOT_FOUND', 'No active Obiba account matches that @tag');
      recipientUid = profile.uid;
      recipientHandle = profile.handle;
      recipientName = profile.displayName;
      destinationLabel = profile.handle ? `${profile.displayName} (@${profile.handle})` : profile.displayName;
    } else {
      const checked = validateExternalPayout(input.network, input.destinationAddress);
      if (!checked.ok) throw new BusinessError('INVALID_INPUT', checked.error);
      if (units * 10n < checked.spec.minUnits7) {
        throw new BusinessError('INVALID_INPUT', `Minimum payout for ${checked.spec.networkName} is $${Number(checked.spec.minUnits7) / 10_000_000}`);
      }
      network = checked.spec.network;
      destinationAddress = checked.address;
      executionRoute = checked.spec.route === 'starknet_withdrawal' ? 'starknet_direct' : checked.spec.route === 'stellar_withdrawal' ? 'direct' : 'intents';
      maxFeeUnits = maxFeeUnits6For(units, network);
      const shortAddr = destinationAddress.length > 14 ? `${destinationAddress.slice(0, 6)}…${destinationAddress.slice(-4)}` : destinationAddress;
      destinationLabel = `${checked.spec.networkName} (${shortAddr})`;
    }

    const members = await this.team.membersOf(ctx.canonicalId);
    const otherApprovers = members.filter((m) => m.uid !== caller.uid && APPROVER_ROLES.has(m.role));
    const otherApprover = otherApprovers.length > 0;
    const needsApproval = otherApprover || !isOwner;
    const sourceLabel = `${ctx.name} Treasury`;
    let reserveUnits = units + maxFeeUnits;
    const moveCeiling = moveFeeCeilingUnits6(units, network);

    const view = await this.team.tx(async (c) => {
      const account = await this.ensureAccount(c, ctx.id);
      const existing = await c.query(
        'SELECT * FROM business_treasury_transfers WHERE business_id = $1 AND client_id = $2',
        [ctx.id, clientId],
      );
      if (existing.rows[0]) {
        const prior = existing.rows[0];
        if (
          prior.kind !== input.kind ||
          String(prior.units) !== units.toString() ||
          (prior.recipient_uid ?? null) !== recipientUid ||
          (prior.network ?? null) !== network ||
          (prior.destination_address ?? null) !== destinationAddress
        ) {
          throw new BusinessError('CONFLICT', 'That transfer reference was already used for different details');
        }
        return toView(prior);
      }

      if (moveCeiling > 0n && account.available >= reserveUnits + moveCeiling) {
        maxFeeUnits = moveCeiling;
        reserveUnits += moveCeiling;
      } else if (moveCeiling > 0n && network) {
        const fee = await this.team.funding.payoutFeeNeeded?.(network, units.toString()).catch(() => null);
        if (fee && BigInt(fee) > 0n) throw new BusinessError('INSUFFICIENT_FUNDS', 'Not enough available balance to cover the fee');
      }
      if (account.available < reserveUnits) {
        throw new BusinessError('INSUFFICIENT_FUNDS', 'Not enough available balance in the business treasury');
      }

      const now = this.team.now();
      const id = randomUUID();
      const state: TreasuryTransferState = needsApproval ? 'pending_approval' : 'processing';
      const hash = transferInstructionHash({
        businessId: ctx.id,
        kind: input.kind,
        asset: TREASURY_ASSET,
        units: units.toString(),
        recipientUid,
        destinationLabel,
        network,
        destinationAddress,
        maxFeeUnits: maxFeeUnits.toString(),
      });

      await c.query(
        'UPDATE business_treasury_accounts SET available_units = available_units - $2, reserved_units = reserved_units + $2, updated_at = to_timestamp($3) WHERE business_id = $1',
        [ctx.id, reserveUnits.toString(), now],
      );

      const { rows } = await c.query(
        `INSERT INTO business_treasury_transfers (
          id, business_id, client_id, kind, direction, asset, units, state, instruction_hash,
          source_label, destination_label, recipient_uid, recipient_handle, recipient_name,
          network, destination_address, execution_route, max_fee_units, note,
          created_by, created_at, completed_at
        ) VALUES ($1,$2,$3,$4,'out',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,to_timestamp($20),$21)
        RETURNING *`,
        [
          id,
          ctx.id,
          clientId,
          input.kind,
          TREASURY_ASSET,
          units.toString(),
          state,
          hash,
          sourceLabel,
          destinationLabel,
          recipientUid,
          recipientHandle,
          recipientName,
          network,
          destinationAddress,
          executionRoute,
          maxFeeUnits.toString(),
          note,
          caller.uid,
          now,
          null,
        ],
      );

      await this.team.audit(c, ctx.id, caller.uid, needsApproval ? 'treasury.transfer.requested' : 'treasury.transfer.submitted', id);
      if (needsApproval) {
        for (const approver of otherApprovers) {
          await queueEmail(
            c,
            emailJob('TREASURY_APPROVAL_REQUIRED', { uid: approver.uid }, `confidential:treasury:${id}:approve:${approver.uid}`, {
              businessName: ctx.name.slice(0, 80),
              units: units.toString(),
              decimals: TREASURY_DECIMALS,
              currency: TREASURY_ASSET,
              destination: destinationLabel.slice(0, 80),
              transferId: id,
              at: new Date(now * 1000).toISOString(),
            }),
            now,
          );
        }
      }
      return toView(rows[0]);
    });
    return view.state === 'processing' ? this.payOut(view.id) : view;
  }

  async decideTransfer(
    caller: VerifiedCaller,
    businessId: string,
    transferId: string,
    decision: 'APPROVED' | 'REJECTED',
    instructionHash: string,
  ): Promise<TreasuryTransferView> {
    if (!UUID.test(transferId)) throw new BusinessError('NOT_FOUND', 'Transfer not found');
    const ctx = await this.team.provision(caller, businessId);
    const canApprove = mayApprove(ctx);
    if (!canApprove) {
      await this.team.audit(this.team.db, ctx.id, caller.uid, 'denied:treasury.approve');
      throw forbidden();
    }

    const view = await this.team.tx(async (c) => {
      await this.ensureAccount(c, ctx.id);
      const { rows } = await c.query(
        'SELECT * FROM business_treasury_transfers WHERE id = $1 AND business_id = $2 FOR UPDATE',
        [transferId, ctx.id],
      );
      const row = rows[0];
      if (!row) throw new BusinessError('NOT_FOUND', 'Transfer not found');
      if (row.state !== 'pending_approval') throw new BusinessError('NOT_PENDING', 'This transfer is no longer awaiting approval');
      if (row.created_by === caller.uid) throw new BusinessError('SELF_APPROVAL', 'Someone else must approve a transfer you created');
      const recomputed = transferInstructionHash({
        businessId: String(row.business_id),
        kind: row.kind,
        asset: String(row.asset),
        units: String(row.units),
        recipientUid: row.recipient_uid ? String(row.recipient_uid) : null,
        destinationLabel: String(row.destination_label),
        network: row.network ? String(row.network) : null,
        destinationAddress: row.destination_address ? String(row.destination_address) : null,
        maxFeeUnits: String(row.max_fee_units ?? '0'),
      });
      if (row.instruction_hash !== instructionHash || recomputed !== row.instruction_hash) {
        throw new BusinessError('STALE_REVIEW', 'Review the latest transfer details before deciding');
      }

      const now = this.team.now();
      const units = String(row.units);
      const reserveUnits = (BigInt(row.units) + BigInt(row.max_fee_units ?? '0')).toString();

      if (decision === 'APPROVED') {
        const updated = await c.query(
          `UPDATE business_treasury_transfers
              SET state = 'processing', decided_by = $3, decided_at = to_timestamp($4)
            WHERE id = $1 AND business_id = $2
          RETURNING *`,
          [transferId, ctx.id, caller.uid, now],
        );
        await this.team.audit(c, ctx.id, caller.uid, 'treasury.transfer.approved', transferId);
        await queueEmail(
          c,
          emailJob('TREASURY_TRANSFER_DECIDED', { uid: String(row.created_by) }, `confidential:treasury:${transferId}:approved`, {
            businessName: ctx.name.slice(0, 80),
            units,
            decimals: TREASURY_DECIMALS,
            currency: TREASURY_ASSET,
            destination: String(row.destination_label).slice(0, 80),
            transferId,
            decision: 'APPROVED',
            at: new Date(now * 1000).toISOString(),
          }),
          now,
        );
        return toView(updated.rows[0]);
      }

      await c.query(
        'UPDATE business_treasury_accounts SET reserved_units = reserved_units - $2, available_units = available_units + $2, updated_at = to_timestamp($3) WHERE business_id = $1',
        [ctx.id, reserveUnits, now],
      );
      const updated = await c.query(
        `UPDATE business_treasury_transfers
            SET state = 'rejected', decided_by = $3, decided_at = to_timestamp($4)
          WHERE id = $1 AND business_id = $2
        RETURNING *`,
        [transferId, ctx.id, caller.uid, now],
      );
      await this.team.audit(c, ctx.id, caller.uid, 'treasury.transfer.rejected', transferId);
      await queueEmail(
        c,
        emailJob('TREASURY_TRANSFER_DECIDED', { uid: String(row.created_by) }, `confidential:treasury:${transferId}:rejected`, {
          businessName: ctx.name.slice(0, 80),
          units,
          decimals: TREASURY_DECIMALS,
          currency: TREASURY_ASSET,
          destination: String(row.destination_label).slice(0, 80),
          transferId,
          decision: 'REJECTED',
          at: new Date(now * 1000).toISOString(),
        }),
        now,
      );
      return toView(updated.rows[0]);
    });
    return view.state === 'processing' ? this.payOut(view.id) : view;
  }

  async settleProcessingTransfers(limit = 20, minAgeSeconds = 30): Promise<number> {
    const { rows } = await this.team.db.query(
      `SELECT id, kind FROM business_treasury_transfers
        WHERE state = 'processing' AND (
          (kind IN ('business_to_personal', 'business_to_recipient') AND coalesce(decided_at, created_at) <= to_timestamp($2))
          OR kind = 'business_to_external'
        )
        ORDER BY created_at LIMIT $1`,
      [Math.min(Math.max(limit, 1), 100), this.team.now() - Math.max(minAgeSeconds, 0)],
    );
    let done = 0;
    for (const r of rows) {
      const view = r.kind === 'business_to_external'
        ? await this.reconcileExternalPayout(String(r.id)).catch(() => null)
        : await this.payOut(String(r.id)).catch(() => null);
      if (view && view.state !== 'processing') done++;
    }
    return done;
  }

  private async reconcileExternalPayout(transferId: string): Promise<TreasuryTransferView | null> {
    if (!this.team.funding.treasuryExternalPayoutStatus) return null;
    const status = await this.team.funding.treasuryExternalPayoutStatus(transferId);
    if (!status) {
      return this.payOut(transferId);
    }
    if (status.status === 'SENDING') {
      if (status.txHash || status.actualFeeUnits !== null) {
        await this.team.db.query(
          `UPDATE business_treasury_transfers
              SET tx_hash = coalesce($2, tx_hash),
                  fee_units = coalesce($3::numeric, fee_units),
                  execution_route = coalesce($4, execution_route)
            WHERE id = $1 AND state = 'processing'`,
          [transferId, status.txHash, status.actualFeeUnits, status.executionRoute],
        );
      }
      return null;
    }
    if (status.status === 'COMPLETED') {
      return this.closeExternalPayout(transferId, {
        state: 'completed',
        txHash: status.txHash,
        actualFeeUnits: status.actualFeeUnits !== null ? BigInt(status.actualFeeUnits) : 0n,
        executionRoute: status.executionRoute,
      });
    }
    return this.closeExternalPayout(transferId, {
      state: 'failed',
      failureReason: PAYOUT_FAILURES[status.failure ?? ''] ?? status.failure ?? PAYOUT_FAILURES.FAILED!,
      refundedUnits: status.refundedUnits !== null ? BigInt(status.refundedUnits) : null,
      spentFeeUnits: status.actualFeeUnits !== null ? BigInt(status.actualFeeUnits) : 0n,
      executionRoute: status.executionRoute,
    });
  }

  private async payOut(transferId: string): Promise<TreasuryTransferView> {
    const { rows } = await this.team.db.query(
      'SELECT t.*, b.canonical_id FROM business_treasury_transfers t JOIN businesses b ON b.id = t.business_id WHERE t.id = $1',
      [transferId],
    );
    const row = rows[0];
    if (!row) throw new BusinessError('NOT_FOUND', 'Transfer not found');
    if (row.state !== 'processing') return toView(row);
    if (row.kind === 'business_to_external') {
      if (!this.team.funding.openTreasuryExternalPayout || !row.canonical_id || !row.destination_address || !row.network) {
        return this.closeExternalPayout(transferId, { state: 'failed', failureReason: PAYOUT_FAILURES.FAILED!, refundedUnits: null });
      }
      let status: string;
      try {
        status = await this.team.funding.openTreasuryExternalPayout({
          transferId,
          businessId: String(row.canonical_id),
          units: String(row.units),
          destination: String(row.destination_address),
          network: String(row.network),
          maxFeeUnits: String(row.max_fee_units ?? '0'),
        });
      } catch {
        return toView(row);
      }
      if (status === 'OK' || status === 'RAIL_BUSY') return toView(row);
      const view = await this.closeExternalPayout(transferId, {
        state: 'failed',
        failureReason: PAYOUT_FAILURES[status] ?? PAYOUT_FAILURES.FAILED!,
        refundedUnits: null,
      });
      throw new BusinessError('TRANSFER_FAILED', view.failureReason ?? PAYOUT_FAILURES.FAILED!);
    }
    let status = 'RECIPIENT_UNAVAILABLE';
    if (row.recipient_uid && row.canonical_id) {
      try {
        status = await this.team.funding.treasuryPayout(transferId, String(row.canonical_id), String(row.recipient_uid), String(row.units));
      } catch {
        return toView(row);
      }
    }
    const view = await this.closePayout(transferId, status === 'OK' ? null : PAYOUT_FAILURES[status] ?? PAYOUT_FAILURES.FAILED!);
    if (view.state === 'failed') throw new BusinessError(status === 'RECIPIENT_UNAVAILABLE' ? 'RECIPIENT_UNAVAILABLE' : 'TRANSFER_FAILED', view.failureReason ?? PAYOUT_FAILURES.FAILED!);
    return view;
  }

  private async closeExternalPayout(
    transferId: string,
    outcome:
      | { state: 'completed'; txHash: string | null; actualFeeUnits: bigint; executionRoute?: string }
      | { state: 'failed'; failureReason: string; refundedUnits: bigint | null; spentFeeUnits?: bigint; executionRoute?: string },
  ): Promise<TreasuryTransferView> {
    return this.team.tx(async (c) => {
      const { rows } = await c.query(
        'SELECT t.*, b.name AS business_name FROM business_treasury_transfers t JOIN businesses b ON b.id = t.business_id WHERE t.id = $1 FOR UPDATE OF t',
        [transferId],
      );
      const row = rows[0];
      if (!row || row.state !== 'processing') return toView(row);
      const now = this.team.now();
      const baseUnits = BigInt(row.units);
      const maxFee = BigInt(row.max_fee_units ?? '0');
      const reserved = baseUnits + maxFee;
      if (outcome.state === 'failed') {
        const creditBack = moveFeeCeilingUnits6(baseUnits, row.network) > 0n
          ? reserved - (outcome.spentFeeUnits ?? 0n)
          : outcome.refundedUnits !== null
          ? (outcome.refundedUnits > reserved ? reserved : outcome.refundedUnits < 0n ? 0n : outcome.refundedUnits)
          : reserved;
        await c.query(
          'UPDATE business_treasury_accounts SET reserved_units = reserved_units - $2, available_units = available_units + $3, updated_at = to_timestamp($4) WHERE business_id = $1 AND reserved_units >= $2',
          [row.business_id, reserved.toString(), creditBack.toString(), now],
        );
        const updated = await c.query(
          `UPDATE business_treasury_transfers
              SET state = 'failed', failure_reason = $2, execution_route = coalesce($3, execution_route),
                  fee_units = $4, closed_at = to_timestamp($5)
            WHERE id = $1 RETURNING *`,
          [transferId, outcome.failureReason, outcome.executionRoute ?? null, (reserved - creditBack).toString(), now],
        );
        await this.team.audit(c, row.business_id, String(row.created_by), 'treasury.transfer.failed', transferId);
        return toView(updated.rows[0]);
      }
      const spentFee = outcome.actualFeeUnits < 0n ? 0n : outcome.actualFeeUnits > maxFee ? maxFee : outcome.actualFeeUnits;
      const unusedFee = maxFee - spentFee;
      await c.query(
        'UPDATE business_treasury_accounts SET reserved_units = reserved_units - $2, available_units = available_units + $3, updated_at = to_timestamp($4) WHERE business_id = $1 AND reserved_units >= $2',
        [row.business_id, reserved.toString(), unusedFee.toString(), now],
      );
      const updated = await c.query(
        `UPDATE business_treasury_transfers
            SET state = 'completed', tx_hash = coalesce($2, tx_hash), fee_units = $3,
                execution_route = coalesce($4, execution_route), completed_at = to_timestamp($5)
          WHERE id = $1 RETURNING *`,
        [transferId, outcome.txHash, spentFee.toString(), outcome.executionRoute ?? null, now],
      );
      await this.team.audit(c, row.business_id, String(row.created_by), 'treasury.transfer.completed', transferId);
      await queueEmail(
        c,
        emailJob('TREASURY_TRANSFER_DECIDED', { uid: String(row.created_by) }, `confidential:treasury:${transferId}:completed`, {
          businessName: String(row.business_name).slice(0, 80),
          units: String(row.units),
          decimals: TREASURY_DECIMALS,
          currency: TREASURY_ASSET,
          destination: String(row.destination_label).slice(0, 80),
          transferId,
          decision: 'COMPLETED',
          at: new Date(now * 1000).toISOString(),
        }),
        now,
      );
      return toView(updated.rows[0]);
    });
  }

  private async closePayout(transferId: string, failure: string | null): Promise<TreasuryTransferView> {
    return this.team.tx(async (c) => {
      const { rows } = await c.query(
        'SELECT t.*, b.name AS business_name FROM business_treasury_transfers t JOIN businesses b ON b.id = t.business_id WHERE t.id = $1 FOR UPDATE OF t',
        [transferId],
      );
      const row = rows[0];
      if (!row || row.state !== 'processing') return toView(row);
      const now = this.team.now();
      const units = String(row.units);
      if (failure) {
        await c.query(
          'UPDATE business_treasury_accounts SET reserved_units = reserved_units - $2, available_units = available_units + $2, updated_at = to_timestamp($3) WHERE business_id = $1',
          [row.business_id, units, now],
        );
        const updated = await c.query(
          "UPDATE business_treasury_transfers SET state = 'failed', failure_reason = $2 WHERE id = $1 RETURNING *",
          [transferId, failure],
        );
        await this.team.audit(c, row.business_id, String(row.created_by), 'treasury.transfer.failed', transferId);
        return toView(updated.rows[0]);
      }
      await c.query(
        'UPDATE business_treasury_accounts SET reserved_units = reserved_units - $2, updated_at = to_timestamp($3) WHERE business_id = $1',
        [row.business_id, units, now],
      );
      const updated = await c.query(
        "UPDATE business_treasury_transfers SET state = 'completed', completed_at = to_timestamp($2) WHERE id = $1 RETURNING *",
        [transferId, now],
      );
      await this.team.audit(c, row.business_id, String(row.created_by), 'treasury.transfer.completed', transferId);
      await queueEmail(
        c,
        emailJob('TREASURY_TRANSFER_DECIDED', { uid: String(row.created_by) }, `confidential:treasury:${transferId}:completed`, {
          businessName: String(row.business_name).slice(0, 80),
          units,
          decimals: TREASURY_DECIMALS,
          currency: TREASURY_ASSET,
          destination: String(row.destination_label).slice(0, 80),
          transferId,
          decision: 'COMPLETED',
          at: new Date(now * 1000).toISOString(),
        }),
        now,
      );
      return toView(updated.rows[0]);
    });
  }
}

const PAYOUT_FAILURES: Record<string, string> = {
  INSUFFICIENT_BACKING: 'The treasury does not hold enough settled funds',
  RECIPIENT_UNAVAILABLE: 'That account cannot receive money right now',
  FAILED: 'This transfer did not go through',
};

export interface PayoutBackfillReport {
  candidates: number;
  credited: number;
  outcomes: Record<string, number>;
  unresolved: string[];
}

export async function backfillTreasuryPayouts(
  db: Pool,
  live: Pick<LiveDirectory, 'treasuryPayout'>,
  apply: boolean,
): Promise<PayoutBackfillReport> {
  const { rows } = await db.query(
    `SELECT t.id, t.recipient_uid, t.units::text AS units, b.canonical_id
       FROM business_treasury_transfers t JOIN businesses b ON b.id = t.business_id
      WHERE t.state = 'completed' AND t.direction = 'out' AND t.kind IN ('business_to_personal', 'business_to_recipient')
      ORDER BY t.completed_at`,
  );
  const report: PayoutBackfillReport = { candidates: rows.length, credited: 0, outcomes: {}, unresolved: [] };
  if (!apply) return report;
  for (const r of rows) {
    const status = r.recipient_uid && r.canonical_id
      ? await live.treasuryPayout(String(r.id), String(r.canonical_id), String(r.recipient_uid), String(r.units)).catch(() => 'ERROR')
      : 'RECIPIENT_UNAVAILABLE';
    report.outcomes[status] = (report.outcomes[status] ?? 0) + 1;
    if (status === 'OK') report.credited++;
    else report.unresolved.push(String(r.id));
  }
  return report;
}

interface PendingPayout {
  payout_id: string;
  business_id: string;
  business_name: string;
  units: string;
  created_by: string;
}

interface PendingDeposit {
  deposit_id: string;
  business_id: string;
  business_name: string;
  units: string;
  tx_hash: string;
  created_by: string;
}

interface InboundCredit {
  canonicalId: string;
  businessName: string;
  createdBy: string;
  units: string;
  clientId: string;
  kind: 'commerce_to_business' | 'deposit_to_business';
  sourceLabel: string;
}

async function creditInbound(db: Pool, now: number, input: InboundCredit): Promise<string> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const name = input.businessName.replace(/[\r\n]/g, ' ').slice(0, 80);
    const { rows: biz } = await c.query(
      `INSERT INTO businesses (id, canonical_id, name, privacy_mode, treasury_account, created_by, created_at)
       VALUES ($1, $2, $3, 'confidential', $4, $5, to_timestamp($6))
       ON CONFLICT (canonical_id) DO UPDATE SET treasury_account = COALESCE(businesses.treasury_account, EXCLUDED.treasury_account)
       RETURNING id, name`,
      [randomUUID(), input.canonicalId, name, defaultTreasuryAccount(input.canonicalId), input.createdBy, now],
    );
    const businessId = biz[0].id as string;
    const existing = await c.query('SELECT id FROM business_treasury_transfers WHERE business_id = $1 AND client_id = $2', [businessId, input.clientId]);
    if (existing.rows[0]) {
      await c.query('COMMIT');
      return existing.rows[0].id as string;
    }
    await c.query(
      `INSERT INTO business_treasury_accounts (business_id, asset, available_units, reserved_units, updated_at)
       VALUES ($1, $2, 0, 0, to_timestamp($3)) ON CONFLICT (business_id) DO NOTHING`,
      [businessId, TREASURY_ASSET, now],
    );
    const id = randomUUID();
    const destinationLabel = `${biz[0].name} Treasury`;
    const hash = transferInstructionHash({ businessId, kind: input.kind, asset: TREASURY_ASSET, units: input.units, recipientUid: null, destinationLabel });
    await c.query(
      `INSERT INTO business_treasury_transfers (
        id, business_id, client_id, kind, direction, asset, units, state, instruction_hash,
        source_label, destination_label, recipient_uid, recipient_handle, recipient_name, note,
        created_by, created_at, completed_at
      ) VALUES ($1,$2,$3,$4,'in',$5,$6,'completed',$7,$8,$9,NULL,NULL,NULL,NULL,$10,to_timestamp($11),to_timestamp($11))`,
      [id, businessId, input.clientId, input.kind, TREASURY_ASSET, input.units, hash, input.sourceLabel, destinationLabel, input.createdBy, now],
    );
    await c.query('UPDATE business_treasury_accounts SET available_units = available_units + $2, updated_at = to_timestamp($3) WHERE business_id = $1', [businessId, input.units, now]);
    await c.query('COMMIT');
    return id;
  } catch (error) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}

export class CommerceTreasuryInbound {
  constructor(
    private readonly db: Pool,
    private readonly live: Pool,
    private readonly now: () => number,
  ) {}

  async run(limit = 20): Promise<number> {
    const { rows } = await this.live.query<PendingPayout>('select * from bridge.pending_commerce_payouts($1)', [limit]);
    let done = 0;
    for (const row of rows) {
      if (!/^[1-9]\d{0,38}$/.test(row.units) || !/^[0-9a-f]{24}$/.test(row.business_id)) {
        await this.live.query('select bridge.fail_commerce_payout($1, $2)', [row.payout_id, 'invalid_payout']);
        continue;
      }
      const transferId = await this.credit(row);
      const { rows: out } = await this.live.query<{ s: string }>('select bridge.complete_commerce_payout($1, $2) as s', [row.payout_id, transferId]);
      if (out[0]?.s === 'OK') done++;
    }
    return done;
  }

  private credit(row: PendingPayout): Promise<string> {
    return creditInbound(this.db, this.now(), {
      canonicalId: row.business_id,
      businessName: row.business_name,
      createdBy: row.created_by,
      units: row.units,
      clientId: `commerce:${row.payout_id}`,
      kind: 'commerce_to_business',
      sourceLabel: 'Payment Link sales',
    });
  }
}

interface PendingRefund {
  refund_id: string;
  business_id: string;
  business_name: string;
  net_units: string;
  created_by: string;
}

const REFUND_FAILURES: Record<string, string> = {
  INSUFFICIENT_BACKING: 'treasury_low',
  METHOD_UNSUPPORTED: 'method_unsupported',
  NOT_FOUND: 'refund_missing',
  CONFLICT: 'refund_conflict',
  INVALID: 'refund_invalid',
  FAILED: 'refund_failed',
};

export class CommerceProceeds {
  constructor(
    private readonly db: Pool,
    private readonly live: Pool,
    private readonly now: () => number,
  ) {}

  async release(limit = 50): Promise<number> {
    const { rows } = await this.live.query<{ n: number }>('select bridge.release_due_commerce_proceeds($1) as n', [limit]);
    return Number(rows[0]?.n ?? 0);
  }

  async refunds(limit = 20): Promise<number> {
    let done = await this.settle(limit);
    const { rows } = await this.live.query<PendingRefund>('select * from bridge.pending_treasury_refunds($1)', [limit]);
    for (const row of rows) {
      if (!/^[0-9a-f]{24}$/.test(row.business_id) || !/^\d{1,39}$/.test(row.net_units)) {
        await this.fail(row.refund_id, 'refund_invalid');
        continue;
      }
      if (BigInt(row.net_units) === 0n) {
        if ((await this.complete(row.refund_id, randomUUID())) === 'OK') done++;
        continue;
      }
      const held = await this.hold(row);
      if (!held) {
        await this.fail(row.refund_id, 'treasury_low');
        continue;
      }
      if (held.state === 'failed') {
        await this.fail(row.refund_id, 'treasury_low');
        continue;
      }
      const status = await this.complete(row.refund_id, held.id);
      if (status === 'OK') {
        await this.close(held.id, null);
        done++;
      } else if (REFUND_FAILURES[status]) {
        await this.close(held.id, 'Refund could not be paid');
        await this.fail(row.refund_id, REFUND_FAILURES[status]!);
      }
    }
    return done;
  }

  async settle(limit = 20, minAgeSeconds = 60): Promise<number> {
    const { rows } = await this.db.query(
      `SELECT id, client_id FROM business_treasury_transfers
        WHERE kind = 'checkout_refund' AND state = 'processing' AND created_at <= to_timestamp($2)
        ORDER BY created_at LIMIT $1`,
      [Math.min(Math.max(limit, 1), 100), this.now() - Math.max(minAgeSeconds, 0)],
    );
    let done = 0;
    for (const row of rows) {
      const refundId = String(row.client_id).replace(/^refund:/, '');
      const status = await this.complete(refundId, String(row.id));
      if (status === 'OK') {
        await this.close(String(row.id), null);
        done++;
      } else if (REFUND_FAILURES[status]) {
        await this.close(String(row.id), 'Refund could not be paid');
        await this.fail(refundId, REFUND_FAILURES[status]!);
      }
    }
    return done;
  }

  private async complete(refundId: string, transferId: string): Promise<string> {
    const { rows } = await this.live.query<{ s: string }>('select bridge.complete_treasury_refund($1, $2) as s', [refundId, transferId]);
    return rows[0]?.s ?? 'NOT_FOUND';
  }

  private async fail(refundId: string, reason: string): Promise<void> {
    await this.live.query('select bridge.fail_treasury_refund($1, $2)', [refundId, reason]);
  }

  private async hold(row: PendingRefund): Promise<{ id: string; state: string } | null> {
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      const { rows: biz } = await c.query('SELECT id, name FROM businesses WHERE canonical_id = $1', [row.business_id]);
      if (!biz[0]) {
        await c.query('ROLLBACK');
        return null;
      }
      const businessId = biz[0].id as string;
      const clientId = `refund:${row.refund_id}`;
      const existing = await c.query('SELECT id, state FROM business_treasury_transfers WHERE business_id = $1 AND client_id = $2', [businessId, clientId]);
      if (existing.rows[0]) {
        await c.query('COMMIT');
        return { id: String(existing.rows[0].id), state: String(existing.rows[0].state) };
      }
      const { rows: acct } = await c.query('SELECT available_units::text AS available FROM business_treasury_accounts WHERE business_id = $1 FOR UPDATE', [businessId]);
      if (!acct[0] || BigInt(acct[0].available) < BigInt(row.net_units)) {
        await c.query('ROLLBACK');
        return null;
      }
      const id = randomUUID();
      const now = this.now();
      const destinationLabel = 'Customer refund';
      const hash = transferInstructionHash({ businessId, kind: 'checkout_refund', asset: TREASURY_ASSET, units: row.net_units, recipientUid: null, destinationLabel });
      await c.query(
        `INSERT INTO business_treasury_transfers (
          id, business_id, client_id, kind, direction, asset, units, state, instruction_hash,
          source_label, destination_label, recipient_uid, recipient_handle, recipient_name, note,
          created_by, created_at
        ) VALUES ($1,$2,$3,'checkout_refund','out',$4,$5,'processing',$6,$7,$8,NULL,NULL,NULL,NULL,$9,to_timestamp($10))`,
        [id, businessId, clientId, TREASURY_ASSET, row.net_units, hash, `${String(biz[0].name).slice(0, 80)} Treasury`, destinationLabel, row.created_by, now],
      );
      await c.query(
        'UPDATE business_treasury_accounts SET available_units = available_units - $2, reserved_units = reserved_units + $2, updated_at = to_timestamp($3) WHERE business_id = $1',
        [businessId, row.net_units, now],
      );
      await c.query('COMMIT');
      return { id, state: 'processing' };
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }

  private async close(transferId: string, failure: string | null): Promise<void> {
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query('SELECT business_id, units::text AS units, state FROM business_treasury_transfers WHERE id = $1 FOR UPDATE', [transferId]);
      const row = rows[0];
      if (!row || row.state !== 'processing') {
        await c.query('COMMIT');
        return;
      }
      const now = this.now();
      if (failure) {
        await c.query(
          'UPDATE business_treasury_accounts SET reserved_units = reserved_units - $2, available_units = available_units + $2, updated_at = to_timestamp($3) WHERE business_id = $1',
          [row.business_id, row.units, now],
        );
        await c.query("UPDATE business_treasury_transfers SET state = 'failed', failure_reason = $2 WHERE id = $1", [transferId, failure]);
      } else {
        await c.query('UPDATE business_treasury_accounts SET reserved_units = reserved_units - $2, updated_at = to_timestamp($3) WHERE business_id = $1', [row.business_id, row.units, now]);
        await c.query("UPDATE business_treasury_transfers SET state = 'completed', completed_at = to_timestamp($2) WHERE id = $1", [transferId, now]);
      }
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }
}

export class DepositTreasuryInbound {
  constructor(
    private readonly db: Pool,
    private readonly live: Pool,
    private readonly now: () => number,
  ) {}

  async run(limit = 20): Promise<number> {
    const { rows } = await this.live.query<PendingDeposit>('select * from bridge.pending_treasury_deposits($1)', [limit]);
    let done = 0;
    for (const row of rows) {
      if (!/^[1-9]\d{0,38}$/.test(row.units) || !/^[0-9a-f]{24}$/.test(row.business_id)) continue;
      const transferId = await creditInbound(this.db, this.now(), {
        canonicalId: row.business_id,
        businessName: row.business_name,
        createdBy: row.created_by,
        units: row.units,
        clientId: `deposit:${row.deposit_id}`,
        kind: 'deposit_to_business',
        sourceLabel: 'On-chain deposit',
      });
      const { rows: out } = await this.live.query<{ s: string }>('select bridge.complete_treasury_deposit($1, $2) as s', [row.deposit_id, transferId]);
      if (out[0]?.s === 'OK') done++;
    }
    return done;
  }
}
