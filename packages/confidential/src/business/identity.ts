import type { Pool } from 'pg';
import type { BusinessRole, TypedEmailJob } from '@obiba/domain';

export interface VerifiedCaller {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  authTime: number;
}

export class InvalidToken extends Error {}

export interface IdentityVerifier {
  verify(token: string): Promise<VerifiedCaller>;
}

export interface FirebaseAuthLike {
  verifyIdToken(token: string, checkRevoked: boolean): Promise<{ uid: string; email?: string; email_verified?: boolean; auth_time: number }>;
}

export class FirebaseVerifier implements IdentityVerifier {
  constructor(private readonly auth: FirebaseAuthLike) {}

  async verify(token: string): Promise<VerifiedCaller> {
    if (!token || token.length > 4096) throw new InvalidToken('invalid token');
    let decoded;
    try {
      decoded = await this.auth.verifyIdToken(token, true);
    } catch {
      throw new InvalidToken('invalid token');
    }
    return { uid: decoded.uid, email: decoded.email ?? null, emailVerified: decoded.email_verified === true, authTime: decoded.auth_time };
  }
}

export interface LiveProfile {
  uid: string;
  handle: string | null;
  displayName: string;
  active: boolean;
}

export interface CanonicalBusiness {
  name: string;
  ownerUid: string;
}

export interface BusinessAccess {
  role: BusinessRole;
  actions: string[];
}

export interface BusinessMember {
  uid: string;
  role: BusinessRole;
  displayName: string;
}

export interface ApproverStanding {
  uid: string;
  held: boolean;
  recoveredAt: number | null;
}

export interface TreasuryFundingStart {
  fundingId: string;
  uid: string;
  businessId: string;
  sourceAccountId: string;
  clientId: string;
  units: string;
  note: string | null;
}

export interface PendingTreasuryFunding {
  fundingId: string;
  businessId: string;
  businessName: string;
  clientId: string;
  units: string;
  note: string | null;
  createdBy: string;
}

export interface LiveDirectory {
  profile(uid: string): Promise<LiveProfile | null>;
  resolveHandle(handle: string): Promise<LiveProfile | null>;
  enqueueEmail(job: TypedEmailJob): Promise<void>;
  business(businessId: string): Promise<CanonicalBusiness | null>;
  access(businessId: string, uid: string): Promise<BusinessAccess | null>;
  members(businessId: string): Promise<BusinessMember[]>;
  approverStanding(businessId: string, uids: string[]): Promise<ApproverStanding[]>;
  beginTreasuryFunding(input: TreasuryFundingStart): Promise<{ status: string; fundingId: string | null; state: string | null }>;
  completeTreasuryFunding(fundingId: string, transferId: string): Promise<string>;
  failTreasuryFunding(fundingId: string, reason: string): Promise<string>;
  pendingTreasuryFundings(limit: number, minAgeSeconds: number): Promise<PendingTreasuryFunding[]>;
  treasuryPayout(transferId: string, businessId: string, recipientUid: string, units: string): Promise<string>;
  openTreasuryExternalPayout?(input: TreasuryExternalPayoutOpen): Promise<string>;
  treasuryExternalPayoutStatus?(transferId: string): Promise<TreasuryExternalPayoutState | null>;
  openPayrollPayout(input: PayrollPayoutOpen): Promise<string>;
  payoutFeeNeeded?(network: string, units: string): Promise<string | null>;
  privateFeeNeeded?(units: string): Promise<string | null>;
  privatePayoutRecipients?(uids: string[]): Promise<string[]>;
  setPayrollPayoutProvider(payoutId: string, providerId: string): Promise<string>;
  payrollPayoutStates(runId: string): Promise<PayrollPayoutState[]>;
  cancelPayrollPayout(payoutId: string): Promise<string>;
  nearPayoutAccounts?(uids: string[]): Promise<Map<string, string>>;
  nearTreasury?(businessId: string): Promise<NearTreasuryState | null>;
  draftNearOrder?(input: NearOrderDraft): Promise<string>;
  nearOrderApproved?(runId: string, instructionHash: string): Promise<boolean>;
}

export interface NearTreasuryState {
  chainId: string;
  state: string;
  policyVersion: number;
  availableUnits: string;
  founderUid: string;
}

export interface NearOrderDraft {
  runId: string;
  businessId: string;
  instructionHash: string;
  body: unknown;
  digest: string;
  salt: string;
  lines: unknown[];
}

export type PayrollRail = 'CONFIDENTIAL' | 'PUBLIC_ACCOUNT' | 'EXTERNAL_WALLET';

export interface PayrollPayoutOpen {
  payoutId: string;
  businessId: string;
  runId: string;
  employeeId: string;
  recipientUid: string | null;
  rail: PayrollRail;
  units: string;
  destination: string | null;
  network: string | null;
  maxFeeUnits?: string;
  providerId?: string | null;
}

export interface TreasuryExternalPayoutOpen {
  transferId: string;
  businessId: string;
  units: string;
  destination: string;
  network: string;
  maxFeeUnits: string;
}

export interface TreasuryExternalPayoutState {
  status: 'SENDING' | 'COMPLETED' | 'FAILED';
  executionRoute: 'direct' | 'starknet_direct' | 'intents';
  txHash: string | null;
  failure: string | null;
  withdrawalState: string | null;
  maxFeeUnits: string;
  actualFeeUnits: string | null;
  refundedUnits: string | null;
}

export interface PayrollPayoutState {
  payoutId: string;
  employeeId: string;
  rail: PayrollRail;
  status: 'PENDING' | 'SHIELDING' | 'SENDING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  waitReason: string | null;
  failure: string | null;
  txHash: string | null;
  withdrawalState: string | null;
  maxFeeUnits?: string | null;
  actualFeeUnits?: string | null;
  refundedUnits?: string | null;
}

interface ProfileRow { uid: string; handle: string | null; display_name: string; active: boolean }

const toProfile = (r: ProfileRow): LiveProfile => ({ uid: r.uid, handle: r.handle, displayName: r.display_name, active: r.active });

export class PgLiveDirectory implements LiveDirectory {
  constructor(protected readonly live: Pool) {}

  async network(): Promise<string | null> {
    return (await this.live.query<{ n: string | null }>('select bridge.network() as n')).rows[0]?.n ?? null;
  }

  async profile(uid: string): Promise<LiveProfile | null> {
    const { rows } = await this.live.query<ProfileRow>('select $1::text as uid, handle, display_name, active from bridge.profile($1)', [uid]);
    return rows[0] ? toProfile(rows[0]) : null;
  }

  async resolveHandle(handle: string): Promise<LiveProfile | null> {
    const { rows } = await this.live.query<ProfileRow>('select uid, handle, display_name, active from bridge.resolve_handle($1)', [handle]);
    return rows[0] ? toProfile(rows[0]) : null;
  }

  async enqueueEmail(job: TypedEmailJob): Promise<void> {
    await this.live.query('select bridge.enqueue_email($1::jsonb)', [JSON.stringify(job)]);
  }

  async business(businessId: string): Promise<CanonicalBusiness | null> {
    const { rows } = await this.live.query<{ name: string; owner_uid: string }>('select name, owner_uid from bridge.business($1)', [businessId]);
    return rows[0] ? { name: rows[0].name, ownerUid: rows[0].owner_uid } : null;
  }

  async access(businessId: string, uid: string): Promise<BusinessAccess | null> {
    const { rows } = await this.live.query<{ role: BusinessRole; actions: string[] }>('select role, actions from bridge.business_access($1, $2)', [businessId, uid]);
    return rows[0] ? { role: rows[0].role, actions: rows[0].actions } : null;
  }

  async members(businessId: string): Promise<BusinessMember[]> {
    const { rows } = await this.live.query<{ uid: string; role: BusinessRole; display_name: string }>('select uid, role, display_name from bridge.business_members($1)', [businessId]);
    return rows.map((r) => ({ uid: r.uid, role: r.role, displayName: r.display_name }));
  }

  async approverStanding(businessId: string, uids: string[]): Promise<ApproverStanding[]> {
    const { rows } = await this.live.query<{ uid: string; held: boolean; recovered_at: string | null }>(
      'select uid, held, extract(epoch from recovered_at)::text as recovered_at from bridge.approver_standing($1, $2::text[])',
      [businessId, uids],
    );
    return rows.map((r) => ({ uid: r.uid, held: r.held, recoveredAt: r.recovered_at === null ? null : Number(r.recovered_at) }));
  }

  async beginTreasuryFunding(i: TreasuryFundingStart): Promise<{ status: string; fundingId: string | null; state: string | null }> {
    const { rows } = await this.live.query<{ status: string; funding_id: string | null; state: string | null }>(
      'select status, funding_id, state from bridge.begin_treasury_funding($1, $2, $3, $4, $5, $6, $7)',
      [i.fundingId, i.uid, i.businessId, i.sourceAccountId, i.clientId, i.units, i.note],
    );
    const r = rows[0];
    return r ? { status: r.status, fundingId: r.funding_id, state: r.state } : { status: 'INVALID', fundingId: null, state: null };
  }

  async completeTreasuryFunding(fundingId: string, transferId: string): Promise<string> {
    const { rows } = await this.live.query<{ s: string }>('select bridge.complete_treasury_funding($1, $2) as s', [fundingId, transferId]);
    return rows[0]?.s ?? 'NOT_FOUND';
  }

  async failTreasuryFunding(fundingId: string, reason: string): Promise<string> {
    const { rows } = await this.live.query<{ s: string }>('select bridge.fail_treasury_funding($1, $2) as s', [fundingId, reason]);
    return rows[0]?.s ?? 'NOT_FOUND';
  }

  async treasuryPayout(transferId: string, businessId: string, recipientUid: string, units: string): Promise<string> {
    const { rows } = await this.live.query<{ status: string }>('select status from bridge.treasury_payout($1, $2, $3, $4)', [transferId, businessId, recipientUid, units]);
    return rows[0]?.status ?? 'INVALID';
  }

  async openTreasuryExternalPayout(i: TreasuryExternalPayoutOpen): Promise<string> {
    const { rows } = await this.live.query<{ s: string }>(
      'select bridge.open_treasury_external_payout($1, $2, $3, $4, $5, $6) as s',
      [i.transferId, i.businessId, i.units, i.destination, i.network, i.maxFeeUnits],
    );
    return rows[0]?.s ?? 'FAILED';
  }

  async treasuryExternalPayoutStatus(transferId: string): Promise<TreasuryExternalPayoutState | null> {
    const { rows } = await this.live.query('select * from bridge.treasury_external_payout_status($1)', [transferId]);
    const r = rows[0];
    if (!r) return null;
    return {
      status: r.status,
      executionRoute: r.execution_route,
      txHash: r.tx_hash ?? null,
      failure: r.failure ?? null,
      withdrawalState: r.withdrawal_state ?? null,
      maxFeeUnits: r.max_fee_units ?? '0',
      actualFeeUnits: r.actual_fee_units ?? null,
      refundedUnits: r.refunded_units ?? null,
    };
  }

  async openPayrollPayout(i: PayrollPayoutOpen): Promise<string> {
    const { rows } = await this.live.query<{ s: string }>(
      'select bridge.open_payroll_payout($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) as s',
      [i.payoutId, i.businessId, i.runId, i.employeeId, i.recipientUid, i.rail, i.units, i.destination, i.network, i.maxFeeUnits ?? '0', i.providerId ?? null],
    );
    return rows[0]?.s ?? 'FAILED';
  }

  async payoutFeeNeeded(network: string, units: string): Promise<string | null> {
    const { rows } = await this.live.query<{ fee: string | null }>('select bridge.payout_fee_needed($1, $2::numeric)::text as fee', [network, units]);
    return rows[0]?.fee ?? null;
  }

  async privateFeeNeeded(units: string): Promise<string | null> {
    const { rows } = await this.live.query<{ fee: string | null }>('select bridge.private_fee_needed($1::numeric)::text as fee', [units]);
    return rows[0]?.fee ?? null;
  }

  async privatePayoutRecipients(uids: string[]): Promise<string[]> {
    const { rows } = await this.live.query<{ uid: string }>('select uid from bridge.private_payout_recipients($1::text[])', [uids]);
    return rows.map((r) => r.uid);
  }

  async setPayrollPayoutProvider(payoutId: string, providerId: string): Promise<string> {
    const { rows } = await this.live.query<{ s: string }>('select bridge.set_payroll_payout_provider($1, $2) as s', [
      payoutId,
      providerId,
    ]);
    return rows[0]?.s ?? 'FAILED';
  }

  async payrollPayoutStates(runId: string): Promise<PayrollPayoutState[]> {
    const { rows } = await this.live.query('select * from bridge.payroll_payout_states($1)', [runId]);
    return rows.map((r) => ({
      payoutId: r.payout_id, employeeId: r.employee_id, rail: r.rail, status: r.status, waitReason: r.wait_reason,
      failure: r.failure, txHash: r.tx_hash, withdrawalState: r.withdrawal_state,
      maxFeeUnits: r.max_fee_units ?? null, actualFeeUnits: r.actual_fee_units ?? null,
      refundedUnits: r.refunded_units ?? null,
    }));
  }

  async cancelPayrollPayout(payoutId: string): Promise<string> {
    const { rows } = await this.live.query<{ s: string }>('select bridge.cancel_payroll_payout($1) as s', [payoutId]);
    return rows[0]?.s ?? 'FAILED';
  }

  async pendingTreasuryFundings(limit: number, minAgeSeconds: number): Promise<PendingTreasuryFunding[]> {
    const { rows } = await this.live.query('select * from bridge.pending_treasury_fundings($1, $2)', [limit, minAgeSeconds]);
    return rows.map((r) => ({
      fundingId: r.funding_id, businessId: r.business_id, businessName: r.business_name, clientId: r.client_id,
      units: r.units, note: r.note ?? null, createdBy: r.created_by,
    }));
  }
}

export function normalizeEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.normalize('NFKC').trim().toLowerCase();
  return /^[^\s@]{1,64}@[^\s@]{1,189}\.[a-z]{2,24}$/.test(value) ? value : null;
}
