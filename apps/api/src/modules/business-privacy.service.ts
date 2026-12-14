import { Inject, Injectable, Optional } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { withUserTx } from '@obiba/db';
import { emailJob, enqueueEmail } from '@obiba/domain';
import type { VerifiedCaller } from '@obiba/confidential';
import { appError } from '../errors';
import { AuditService } from '../infra/audit';
import { PG_POOL, PRIVATE_BALANCES } from '../infra/tokens';
import type { PrivateBalances } from './private-balance.resolver';

export type BusinessPrivacyMode = 'PUBLIC' | 'CONFIDENTIAL';
export type BusinessPrivacyFundHandling = 'NONE' | 'MIGRATE_FUNDS' | 'KEEP_FUNDS_SEPARATE';
export type BusinessPrivacyTransitionStatus =
  | 'REQUESTED'
  | 'PROVISIONING'
  | 'AWAITING_SETTLEMENT'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'RECOVERY_REQUIRED';

export interface BusinessPrivacyBlocker {
  code: string;
  message: string;
}

export interface BusinessPrivacyTransitionData {
  transitionId: string;
  businessId: string;
  requestedBy: string;
  fromMode: BusinessPrivacyMode;
  toMode: BusinessPrivacyMode;
  status: BusinessPrivacyTransitionStatus;
  fundHandling: BusinessPrivacyFundHandling;
  disclosureAccepted: boolean;
  existingPublicBalance: string;
  existingConfidentialBalance: string;
  confidentialAccountRef: string | null;
  settlementTxHash: string | null;
  shieldingTxHash: string | null;
  verifiedAt: string | null;
  failureCode: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface BusinessPrivacyPreflightData {
  targetMode: BusinessPrivacyMode;
  supported: boolean;
  canProceed: boolean;
  requiresDisclosure: boolean;
  disclosureText: string | null;
  requiresFundMigration: boolean;
  supportsAutomaticMigration: boolean;
  existingPublicBalance: string;
  existingConfidentialBalance: string;
  pendingPayrollRuns: number;
  pendingTreasuryTransfers: number;
  openPaymentLinks: number;
  blockers: BusinessPrivacyBlocker[];
}

export interface BusinessPrivacyStatusData {
  businessId: string;
  privacyMode: BusinessPrivacyMode;
  confidentialAccountRef: string | null;
  canSwitch: boolean;
  confidentialRailReady: boolean;
  activeTransition: BusinessPrivacyTransitionData | null;
  preflight: BusinessPrivacyPreflightData;
  transitions: BusinessPrivacyTransitionData[];
}

export interface BusinessPrivacyFundMigrators {
  migratePublicToConfidential?: (input: {
    businessId: string;
    transitionId: string;
    amountUnits: bigint;
    publicAccountRef: string;
    confidentialAccountRef: string | null;
  }) => Promise<
    | { ok: true; settlementTxHash: string; shieldingTxHash: string; confidentialAccountRef?: string | null }
    | { ok: false; stage: 'SETTLEMENT' | 'SHIELDING'; code: string; message: string; settlementTxHash?: string | null }
  >;
  migrateConfidentialToPublic?: (input: {
    businessId: string;
    transitionId: string;
    amountUnits: bigint;
    confidentialAccountRef: string | null;
    publicAccountRef: string;
  }) => Promise<
    | { ok: true; settlementTxHash: string }
    | { ok: false; code: string; message: string }
  >;
}

export const BUSINESS_PRIVACY_MIGRATORS = Symbol('BUSINESS_PRIVACY_MIGRATORS');

interface BusinessContextRow {
  business_id: string;
  owner_uid: string;
  owner_account: string;
  name: string;
  privacy_mode: BusinessPrivacyMode;
  confidential_account_ref: string | null;
  can_switch: boolean;
  open_payment_links: number;
  public_balance: string;
}

interface TransitionRow {
  id: string;
  business_id: string;
  client_request_id: string | null;
  requested_by: string;
  from_mode: BusinessPrivacyMode;
  to_mode: BusinessPrivacyMode;
  status: BusinessPrivacyTransitionStatus;
  fund_handling: BusinessPrivacyFundHandling;
  disclosure_accepted: boolean;
  existing_public_balance: string;
  existing_confidential_balance: string;
  confidential_account_ref: string | null;
  settlement_tx_hash: string | null;
  shielding_tx_hash: string | null;
  verified_at: Date | null;
  failure_code: string | null;
  failure_reason: string | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

const BUSINESS_ID_RE = /^[0-9a-f]{24}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTIVE_STATUSES: BusinessPrivacyTransitionStatus[] = ['REQUESTED', 'PROVISIONING', 'AWAITING_SETTLEMENT', 'RECOVERY_REQUIRED'];

function toTransitionData(r: TransitionRow): BusinessPrivacyTransitionData {
  return {
    transitionId: r.id,
    businessId: r.business_id,
    requestedBy: r.requested_by,
    fromMode: r.from_mode,
    toMode: r.to_mode,
    status: r.status,
    fundHandling: r.fund_handling,
    disclosureAccepted: r.disclosure_accepted,
    existingPublicBalance: r.existing_public_balance,
    existingConfidentialBalance: r.existing_confidential_balance,
    confidentialAccountRef: r.confidential_account_ref,
    settlementTxHash: r.settlement_tx_hash,
    shieldingTxHash: r.shielding_tx_hash,
    verifiedAt: r.verified_at ? new Date(r.verified_at).toISOString() : null,
    failureCode: r.failure_code,
    failureReason: r.failure_reason,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
  };
}

function uniqueOn(err: unknown, name: string): boolean {
  const e = err as { code?: string; constraint?: string };
  return e?.code === '23505' && e?.constraint === name;
}

@Injectable()
export class BusinessPrivacyService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
    @Optional() @Inject(PRIVATE_BALANCES) private readonly balances?: PrivateBalances | null,
    @Optional() @Inject(BUSINESS_PRIVACY_MIGRATORS) private readonly migrators?: BusinessPrivacyFundMigrators | null,
  ) {}

  private validateBusinessId(raw: string): string {
    const id = raw.trim();
    if (!BUSINESS_ID_RE.test(id)) throw appError('BAD_INPUT', 'businessId');
    return id;
  }

  private validateUuid(raw: string, field: string): string {
    const id = raw.trim().toLowerCase();
    if (!UUID_RE.test(id)) throw appError('BAD_INPUT', field);
    return id;
  }

  private async loadBusinessContext(
    c: PoolClient,
    businessId: string,
    requireManage: boolean,
    forUpdate: boolean,
  ): Promise<BusinessContextRow> {
    try {
      const row = (
        await c.query<BusinessContextRow>(
          `select business_id, owner_uid, owner_account, name, privacy_mode, confidential_account_ref,
                  can_switch, open_payment_links, public_balance::text as public_balance
             from ops.business_privacy_context($1, $2, $3)`,
          [businessId, requireManage, forUpdate],
        )
      ).rows[0];
      if (!row) throw appError('NOT_FOUND', 'businessId');
      return row;
    } catch (err) {
      const msg = (err as { message?: string })?.message ?? '';
      if (msg.includes('BUSINESS_NOT_FOUND')) throw appError('NOT_FOUND', 'businessId');
      if (msg.includes('BUSINESS_FORBIDDEN')) throw appError('FORBIDDEN', 'businessId');
      throw err;
    }
  }

  private async inspectRails(
    ctx: BusinessContextRow,
    targetMode: BusinessPrivacyMode,
    activeTransition: TransitionRow | null,
  ): Promise<BusinessPrivacyPreflightData> {
    const openLinks = Number(ctx.open_payment_links ?? 0);
    const existingPublicBalance = ctx.public_balance ?? '0';
    const businessId = ctx.business_id;
    const fromMode = ctx.privacy_mode;

    const desk = this.balances?.service?.desk ?? null;
    const confState = desk
      ? await desk.inspectBusinessPrivacy(businessId)
      : {
          exists: false,
          businessRowId: null,
          privacyMode: null,
          treasuryAccount: null,
          availableUnits: '0',
          reservedUnits: '0',
          pendingPayrollRuns: 0,
          pendingTreasuryTransfers: 0,
        };

    const existingConfidentialBalance = (BigInt(confState.availableUnits) + BigInt(confState.reservedUnits)).toString();
    const blockers: BusinessPrivacyBlocker[] = [];

    if (fromMode === targetMode) {
      blockers.push({ code: 'SAME_MODE', message: `Business is already in ${targetMode.toLowerCase()} mode.` });
    }
    if (activeTransition) {
      blockers.push({
        code: 'TRANSITION_IN_PROGRESS',
        message: 'A privacy mode transition is already active for this business. Complete, retry, or cancel it first.',
      });
    }
    if (confState.pendingPayrollRuns > 0) {
      blockers.push({
        code: 'PENDING_PAYROLL',
        message: `${confState.pendingPayrollRuns} payroll run(s) are still pending approval or execution.`,
      });
    }
    if (confState.pendingTreasuryTransfers > 0) {
      blockers.push({
        code: 'PENDING_TREASURY_TRANSFERS',
        message: `${confState.pendingTreasuryTransfers} treasury transfer(s) are still pending approval or processing.`,
      });
    }
    if (BigInt(confState.reservedUnits) > 0n) {
      blockers.push({
        code: 'RESERVED_FUNDS',
        message: 'Business treasury has reserved funds awaiting settlement.',
      });
    }

    const sourceHasFunds = fromMode === 'PUBLIC' ? BigInt(existingPublicBalance) > 0n : BigInt(existingConfidentialBalance) > 0n;
    const supportsAutomaticMigration =
      targetMode === 'CONFIDENTIAL'
        ? Boolean(this.migrators?.migratePublicToConfidential)
        : Boolean(this.migrators?.migrateConfidentialToPublic);

    const requiresDisclosure = targetMode === 'PUBLIC' || sourceHasFunds;
    const disclosureText =
      targetMode === 'PUBLIC'
        ? sourceHasFunds
          ? 'Switching to Public mode makes future business operations visible on-chain. Existing confidential funds are never silently exposed: migrate them via verified withdrawal or keep them isolated in the confidential rail until withdrawn.'
          : 'Switching to Public mode makes future business operations and settlement amounts visible on-chain. Historical confidential records remain unchanged.'
        : sourceHasFunds
          ? 'Switching to Confidential mode provisions confidential Stellar business execution. Existing public funds are never silently moved: migrate them via verified shielding or keep them in the public rail while new operations run confidentially.'
          : 'Switching to Confidential mode enables encrypted Stellar balances and confidential internal payouts for this business. Public deposits and external wallet payouts remain visible at the boundary.';

    return {
      targetMode,
      supported: true,
      canProceed: blockers.length === 0,
      requiresDisclosure,
      disclosureText,
      requiresFundMigration: sourceHasFunds,
      supportsAutomaticMigration,
      existingPublicBalance,
      existingConfidentialBalance,
      pendingPayrollRuns: confState.pendingPayrollRuns,
      pendingTreasuryTransfers: confState.pendingTreasuryTransfers,
      openPaymentLinks: openLinks,
      blockers,
    };
  }

  async getStatus(uid: string, businessIdRaw: string): Promise<BusinessPrivacyStatusData> {
    const businessId = this.validateBusinessId(businessIdRaw);
    return withUserTx(this.pool, uid, async (c) => {
      const ctx = await this.loadBusinessContext(c, businessId, false, false);
      const transitions = (
        await c.query<TransitionRow>(
          'select * from ops.business_privacy_transitions where business_id = $1 order by created_at desc limit 10',
          [businessId],
        )
      ).rows;
      const active = transitions.find((t) => ACTIVE_STATUSES.includes(t.status)) ?? null;
      const targetMode: BusinessPrivacyMode = ctx.privacy_mode === 'PUBLIC' ? 'CONFIDENTIAL' : 'PUBLIC';
      const preflight = await this.inspectRails(ctx, targetMode, active);
      return {
        businessId: ctx.business_id,
        privacyMode: ctx.privacy_mode,
        confidentialAccountRef: ctx.confidential_account_ref,
        canSwitch: Boolean(ctx.can_switch),
        confidentialRailReady: Boolean(this.balances?.service?.desk),
        activeTransition: active ? toTransitionData(active) : null,
        preflight,
        transitions: transitions.map(toTransitionData),
      };
    });
  }

  private async executeTransition(
    caller: VerifiedCaller,
    business: BusinessContextRow,
    transition: TransitionRow,
    requestId?: string,
  ): Promise<BusinessPrivacyTransitionData> {
    let confRef: string | null = transition.confidential_account_ref ?? business.confidential_account_ref;
    const desk = this.balances?.service?.desk ?? null;

    if (transition.to_mode === 'CONFIDENTIAL') {
      if (desk) {
        try {
          const synced = await desk.syncBusinessPrivacyMode(caller, business.business_id, 'confidential');
          confRef = synced.treasuryAccount ?? confRef ?? `conf:biz:${synced.businessRowId}`;
        } catch (err) {
          const reason = err instanceof Error ? err.message.slice(0, 220) : 'Confidential provisioning failed.';
          return this.markRecoveryRequired(caller.uid, business.business_id, transition.id, 'PROVISIONING_FAILED', reason, null, requestId);
        }
      } else {
        confRef = confRef ?? `conf:biz:${business.business_id}`;
      }
    }

    let settlementTxHash = transition.settlement_tx_hash;
    let shieldingTxHash = transition.shielding_tx_hash;

    if (transition.fund_handling === 'MIGRATE_FUNDS') {
      await withUserTx(this.pool, caller.uid, async (c) => {
        await c.query(
          "update ops.business_privacy_transitions set status = 'AWAITING_SETTLEMENT', confidential_account_ref = coalesce($2, confidential_account_ref), updated_at = now() where id = $1",
          [transition.id, confRef],
        );
      });

      if (transition.to_mode === 'CONFIDENTIAL') {
        const amountUnits = BigInt(transition.existing_public_balance);
        if (amountUnits > 0n) {
          if (!this.migrators?.migratePublicToConfidential) {
            return this.markRecoveryRequired(
              caller.uid,
              business.business_id,
              transition.id,
              'MIGRATION_EXECUTOR_UNAVAILABLE',
              'Verified public-to-confidential fund migration executor is not enabled. Your public funds and business mode remain unchanged; retry once enabled or cancel and keep existing funds separate.',
              settlementTxHash,
              requestId,
            );
          }
          const result = await this.migrators.migratePublicToConfidential({
            businessId: business.business_id,
            transitionId: transition.id,
            amountUnits,
            publicAccountRef: `biz:${business.business_id}`,
            confidentialAccountRef: confRef,
          });
          if (!result.ok) {
            return this.markRecoveryRequired(
              caller.uid,
              business.business_id,
              transition.id,
              result.code,
              result.message.slice(0, 220),
              result.settlementTxHash ?? settlementTxHash,
              requestId,
            );
          }
          settlementTxHash = result.settlementTxHash;
          shieldingTxHash = result.shieldingTxHash;
          confRef = result.confidentialAccountRef ?? confRef;
        }
      } else {
        const amountUnits = BigInt(transition.existing_confidential_balance);
        if (amountUnits > 0n) {
          if (!this.migrators?.migrateConfidentialToPublic) {
            return this.markRecoveryRequired(
              caller.uid,
              business.business_id,
              transition.id,
              'MIGRATION_EXECUTOR_UNAVAILABLE',
              'Verified confidential-to-public withdrawal executor is not enabled. Your confidential funds were not exposed and remain safely in the confidential rail.',
              settlementTxHash,
              requestId,
            );
          }
          const result = await this.migrators.migrateConfidentialToPublic({
            businessId: business.business_id,
            transitionId: transition.id,
            amountUnits,
            confidentialAccountRef: confRef,
            publicAccountRef: `biz:${business.business_id}`,
          });
          if (!result.ok) {
            return this.markRecoveryRequired(
              caller.uid,
              business.business_id,
              transition.id,
              result.code,
              result.message.slice(0, 220),
              settlementTxHash,
              requestId,
            );
          }
          settlementTxHash = result.settlementTxHash;
        }
      }
    }

    if (transition.to_mode === 'PUBLIC' && desk) {
      try {
        await desk.syncBusinessPrivacyMode(caller, business.business_id, 'public');
      } catch (err) {
        const reason = err instanceof Error ? err.message.slice(0, 220) : 'Confidential rail sync failed.';
        return this.markRecoveryRequired(caller.uid, business.business_id, transition.id, 'RAIL_SYNC_FAILED', reason, settlementTxHash, requestId);
      }
    }

    return withUserTx(this.pool, caller.uid, async (c) => {
      await c.query('select ops.set_business_privacy_mode($1, $2, $3)', [business.business_id, transition.to_mode, confRef]);
      const updated = (
        await c.query<TransitionRow>(
          `update ops.business_privacy_transitions
              set status = 'COMPLETED',
                  confidential_account_ref = coalesce($2, confidential_account_ref),
                  settlement_tx_hash = $3,
                  shielding_tx_hash = $4,
                  verified_at = now(),
                  failure_code = null,
                  failure_reason = null,
                  updated_at = now(),
                  completed_at = now()
            where id = $1
        returning *`,
          [transition.id, confRef, settlementTxHash, shieldingTxHash],
        )
      ).rows[0]!;
      await this.audit.record(
        {
          actor: caller.uid,
          action: 'business.privacy.switched',
          target: business.business_id,
          outcome: 'ALLOWED',
          requestId,
          details: {
            transitionId: updated.id,
            fromMode: updated.from_mode,
            toMode: updated.to_mode,
            fundHandling: updated.fund_handling,
          },
        },
        c,
      );
      await enqueueEmail(
        c,
        emailJob('BUSINESS_PRIVACY_CHANGED', { uid: caller.uid }, `business:privacy:${updated.id}:completed`, {
          businessName: business.name.slice(0, 80),
          fromMode: updated.from_mode,
          toMode: updated.to_mode,
          status: 'COMPLETED',
          at: new Date(updated.completed_at ?? Date.now()).toISOString(),
        }),
      );
      return toTransitionData(updated);
    });
  }

  private async markRecoveryRequired(
    uid: string,
    businessId: string,
    transitionId: string,
    code: string,
    reason: string,
    settlementTxHash: string | null,
    requestId?: string,
  ): Promise<BusinessPrivacyTransitionData> {
    return withUserTx(this.pool, uid, async (c) => {
      const updated = (
        await c.query<TransitionRow>(
          `update ops.business_privacy_transitions
              set status = 'RECOVERY_REQUIRED',
                  settlement_tx_hash = coalesce($2, settlement_tx_hash),
                  failure_code = $3,
                  failure_reason = $4,
                  updated_at = now()
            where id = $1
        returning *`,
          [transitionId, settlementTxHash, code.slice(0, 64), reason.slice(0, 240)],
        )
      ).rows[0]!;
      await this.audit.record(
        {
          actor: uid,
          action: 'business.privacy.recovery_required',
          target: businessId,
          outcome: 'FAILED',
          requestId,
          details: { transitionId, code },
        },
        c,
      );
      const bName = (await c.query<{ name: string }>('select name from ops.businesses where business_id = $1', [businessId])).rows[0]?.name ?? 'Your business';
      await enqueueEmail(
        c,
        emailJob('BUSINESS_PRIVACY_CHANGED', { uid }, `business:privacy:${transitionId}:recovery`, {
          businessName: bName.slice(0, 80),
          fromMode: updated.from_mode,
          toMode: updated.to_mode,
          status: 'RECOVERY_REQUIRED',
          at: new Date(updated.updated_at).toISOString(),
        }),
      );
      return toTransitionData(updated);
    });
  }

  async requestTransition(
    caller: VerifiedCaller,
    input: {
      businessId: string;
      targetMode: BusinessPrivacyMode;
      fundHandling?: BusinessPrivacyFundHandling | null;
      disclosureAccepted?: boolean;
      clientRequestId?: string | null;
    },
    requestId?: string,
  ): Promise<BusinessPrivacyTransitionData> {
    const businessId = this.validateBusinessId(input.businessId);
    if (input.targetMode !== 'PUBLIC' && input.targetMode !== 'CONFIDENTIAL') {
      throw appError('BAD_INPUT', 'targetMode');
    }
    const clientRequestId = input.clientRequestId ? this.validateUuid(input.clientRequestId, 'clientRequestId') : null;

    const prepared = await withUserTx(this.pool, caller.uid, async (c) => {
      const row = await this.loadBusinessContext(c, businessId, true, true);

      if (clientRequestId) {
        const existing = (
          await c.query<TransitionRow>(
            'select * from ops.business_privacy_transitions where business_id = $1 and client_request_id = $2',
            [businessId, clientRequestId],
          )
        ).rows[0];
        if (existing) {
          return { idempotent: true as const, row, transition: existing };
        }
      }

      const active = (
        await c.query<TransitionRow>(
          "select * from ops.business_privacy_transitions where business_id = $1 and status in ('REQUESTED', 'PROVISIONING', 'AWAITING_SETTLEMENT', 'RECOVERY_REQUIRED') limit 1",
          [businessId],
        )
      ).rows[0] ?? null;

      const preflight = await this.inspectRails(row, input.targetMode, active);
      if (preflight.blockers.length > 0) {
        const first = preflight.blockers[0]!;
        if (first.code === 'SAME_MODE') throw appError('BAD_INPUT', 'targetMode');
        throw appError('CONFLICT', first.code);
      }

      if (input.targetMode === 'PUBLIC' && !input.disclosureAccepted) {
        throw appError('BAD_INPUT', 'disclosureAccepted');
      }

      let fundHandling: BusinessPrivacyFundHandling = 'NONE';
      if (preflight.requiresFundMigration) {
        const chosen = input.fundHandling ?? 'MIGRATE_FUNDS';
        if (chosen !== 'MIGRATE_FUNDS' && chosen !== 'KEEP_FUNDS_SEPARATE') {
          throw appError('BAD_INPUT', 'fundHandling');
        }
        if (chosen === 'KEEP_FUNDS_SEPARATE' && !input.disclosureAccepted) {
          throw appError('BAD_INPUT', 'disclosureAccepted');
        }
        fundHandling = chosen;
      }

      try {
        const inserted = (
          await c.query<TransitionRow>(
            `insert into ops.business_privacy_transitions(
               business_id, client_request_id, requested_by, from_mode, to_mode, status,
               fund_handling, disclosure_accepted, existing_public_balance, existing_confidential_balance, confidential_account_ref
             ) values ($1, $2, $3, $4, $5, 'PROVISIONING', $6, $7, $8::numeric, $9::numeric, $10)
             returning *`,
            [
              businessId,
              clientRequestId,
              caller.uid,
              row.privacy_mode,
              input.targetMode,
              fundHandling,
              Boolean(input.disclosureAccepted),
              preflight.existingPublicBalance,
              preflight.existingConfidentialBalance,
              row.confidential_account_ref,
            ],
          )
        ).rows[0]!;
        return { idempotent: false as const, row, transition: inserted };
      } catch (err) {
        if (uniqueOn(err, 'business_privacy_transitions_active_uniq')) {
          throw appError('CONFLICT', 'TRANSITION_IN_PROGRESS');
        }
        if (uniqueOn(err, 'business_privacy_transitions_req_uniq') && clientRequestId) {
          const existing = (
            await c.query<TransitionRow>(
              'select * from ops.business_privacy_transitions where business_id = $1 and client_request_id = $2',
              [businessId, clientRequestId],
            )
          ).rows[0];
          if (existing) return { idempotent: true as const, row, transition: existing };
        }
        throw err;
      }
    });

    if (prepared.idempotent) {
      return toTransitionData(prepared.transition);
    }

    return this.executeTransition(caller, prepared.row, prepared.transition, requestId);
  }

  async retryTransition(
    caller: VerifiedCaller,
    businessIdRaw: string,
    transitionIdRaw: string,
    requestId?: string,
  ): Promise<BusinessPrivacyTransitionData> {
    const businessId = this.validateBusinessId(businessIdRaw);
    const transitionId = this.validateUuid(transitionIdRaw, 'transitionId');
    const loaded = await withUserTx(this.pool, caller.uid, async (c) => {
      const row = await this.loadBusinessContext(c, businessId, true, true);
      const tr = (
        await c.query<TransitionRow>(
          'select * from ops.business_privacy_transitions where id = $1 and business_id = $2 for update',
          [transitionId, businessId],
        )
      ).rows[0];
      if (!tr) throw appError('NOT_FOUND', 'transitionId');
      if (tr.status === 'COMPLETED') return { done: true as const, row, tr };
      if (tr.status !== 'RECOVERY_REQUIRED' && tr.status !== 'FAILED') {
        throw appError('CONFLICT', 'status');
      }
      const updated = (
        await c.query<TransitionRow>(
          "update ops.business_privacy_transitions set status = 'PROVISIONING', failure_code = null, failure_reason = null, updated_at = now() where id = $1 returning *",
          [transitionId],
        )
      ).rows[0]!;
      return { done: false as const, row, tr: updated };
    });

    if (loaded.done) return toTransitionData(loaded.tr);
    return this.executeTransition(caller, loaded.row, loaded.tr, requestId);
  }

  async cancelTransition(
    caller: VerifiedCaller,
    businessIdRaw: string,
    transitionIdRaw: string,
    requestId?: string,
  ): Promise<BusinessPrivacyTransitionData> {
    const businessId = this.validateBusinessId(businessIdRaw);
    const transitionId = this.validateUuid(transitionIdRaw, 'transitionId');
    return withUserTx(this.pool, caller.uid, async (c) => {
      await this.loadBusinessContext(c, businessId, true, true);
      const tr = (
        await c.query<TransitionRow>(
          'select * from ops.business_privacy_transitions where id = $1 and business_id = $2 for update',
          [transitionId, businessId],
        )
      ).rows[0];
      if (!tr) throw appError('NOT_FOUND', 'transitionId');
      if (tr.status !== 'RECOVERY_REQUIRED' && tr.status !== 'REQUESTED') {
        throw appError('CONFLICT', 'status');
      }
      const updated = (
        await c.query<TransitionRow>(
          "update ops.business_privacy_transitions set status = 'CANCELLED', updated_at = now() where id = $1 returning *",
          [transitionId],
        )
      ).rows[0]!;
      await this.audit.record(
        {
          actor: caller.uid,
          action: 'business.privacy.cancelled',
          target: businessId,
          outcome: 'ALLOWED',
          requestId,
          details: { transitionId },
        },
        c,
      );
      return toTransitionData(updated);
    });
  }
}
