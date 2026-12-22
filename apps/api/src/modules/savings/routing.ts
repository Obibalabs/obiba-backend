import type { Pool } from 'pg';
import type { PayrollConfidentialRoute, PayrollConfidentialRouteRequest } from '@obiba/confidential';
import { withUserTx } from '@obiba/db';
import type { ConfidentialSavingsRegistry, SavingsContext } from '@obiba/intents';

const BUSINESS_ID = /^[0-9a-f]{24}$/;

export interface BusinessSavingsGate {
  businessId: string;
  actions: string[];
}

export const BUSINESS_SAVINGS_ACTIONS = ['business.view', 'treasury.manage', 'payroll.prepare', 'payroll.view'] as const;

export async function readBusinessActions(pool: Pool, uid: string, businessId: string): Promise<string[]> {
  if (!BUSINESS_ID.test(businessId)) return [];
  const row = await withUserTx(pool, uid, async (client) => {
    const { rows } = await client.query<Record<string, boolean>>(
      `select ops.business_can($1, $2, 'business.view') as view,
              ops.business_can($1, $2, 'treasury.manage') as treasury,
              ops.business_can($1, $2, 'payroll.prepare') as prepare,
              ops.business_can($1, $2, 'payroll.view') as payroll`,
      [businessId, uid],
    );
    return rows[0] ?? null;
  }).catch(() => null);
  if (!row) return [];
  const actions: string[] = [];
  if (row.view) actions.push('business.view');
  if (row.treasury) actions.push('treasury.manage');
  if (row.prepare) actions.push('payroll.prepare');
  if (row.payroll) actions.push('payroll.view');
  return actions;
}

export function businessSavingsContext(uid: string, businessId: string, actions: readonly string[]): SavingsContext {
  return {
    uid,
    scope: 'BUSINESS',
    businessId,
    businessActions: [...actions],
    email: null,
    emailVerified: false,
    authTime: Math.floor(Date.now() / 1000),
  };
}

export class ConfidentialPayoutRouting {
  private registry: ConfidentialSavingsRegistry | null = null;
  private pool: Pool | null = null;

  bind(registry: ConfidentialSavingsRegistry, pool: Pool): void {
    this.registry = registry;
    this.pool = pool;
  }

  async resolve(request: PayrollConfidentialRouteRequest): Promise<PayrollConfidentialRoute[]> {
    const registry = this.registry;
    const pool = this.pool;
    const unavailable = (reason: string): PayrollConfidentialRoute[] =>
      request.recipients.map((recipient) => ({ reference: recipient.reference, providerId: null, ready: false, reason }));
    if (!registry || !pool) return unavailable('not_configured');
    if (!BUSINESS_ID.test(request.businessId)) return unavailable('business_unknown');
    const actions = await readBusinessActions(pool, request.callerUid, request.businessId);
    if (!actions.includes('payroll.prepare') && !actions.includes('treasury.manage')) return unavailable('forbidden');
    const ctx = businessSavingsContext(request.callerUid, request.businessId, actions);
    const decisions = await registry
      .resolvePayoutRoutes(
        ctx,
        request.recipients.map((recipient) => ({ reference: recipient.reference, uid: recipient.uid, handle: null })),
      )
      .catch(() => null);
    if (!decisions) return unavailable('unreachable');
    return decisions.map((decision) => {
      if (decision.chosen) {
        return { reference: decision.reference, providerId: decision.chosen.providerId, ready: true, reason: null };
      }
      const setup = decision.routes.some((route) => route.requiresRecipientSetup);
      const reason = setup ? 'recipient_setup' : (decision.routes.find((route) => route.unavailableReason)?.unavailableReason ?? 'no_provider');
      return { reference: decision.reference, providerId: null, ready: false, reason };
    });
  }
}
