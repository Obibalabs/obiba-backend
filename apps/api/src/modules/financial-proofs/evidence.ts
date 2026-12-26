import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import type { SalaryRecord, VerifiedCaller } from '@obiba/confidential';
import { withUserTx } from '@obiba/db';
import { appError } from '../../errors';
import { PG_POOL, PRIVATE_BALANCES } from '../../infra/tokens';
import type { PrivateBalances } from '../private-balance.resolver';
import type { QualifyingPayment } from './claims';

export type EvidenceProblem =
  | 'returned'
  | 'unsettled'
  | 'ledger'
  | 'employer_unverified'
  | 'own_business'
  | 'self_funded'
  | 'record_mismatch'
  | 'not_approved'
  | 'own_decision'
  | 'duplicate';

export interface SettledPayout {
  payout_id: string;
  business_id: string;
  destination: string | null;
  units: string;
  settled_at: Date | null;
  problem: EvidenceProblem | null;
  employer: string;
  employer_legal: string;
}

export interface Evidence {
  payments: QualifyingPayment[];
  problems: Set<EvidenceProblem>;
  wallets: string[];
}

const sameRecipient = (payout: SettledPayout, record: SalaryRecord, uid: string) =>
  payout.destination === null ? record.recipient === uid : record.recipient.toLowerCase() === payout.destination.toLowerCase();

export function matchEvidence(uid: string, payouts: SettledPayout[], records: SalaryRecord[]): { payments: QualifyingPayment[]; problems: Set<EvidenceProblem> } {
  const byPayout = new Map(records.map((r) => [r.payoutId, r]));
  const problems = new Set<EvidenceProblem>();
  const payments: QualifyingPayment[] = [];
  const paidPeriods = new Set<string>();
  for (const p of payouts) {
    const r = byPayout.get(p.payout_id);
    const problem: EvidenceProblem | null =
      p.problem ??
      (!p.settled_at || !r || !r.settled || !r.intact || r.businessId !== p.business_id || r.units !== p.units || !sameRecipient(p, r, uid)
        ? 'record_mismatch'
        : !r.approved
          ? 'not_approved'
          : r.ownDecision
            ? 'own_decision'
            : paidPeriods.has(`${r.businessId}:${r.period}`)
              ? 'duplicate'
              : null);
    if (problem) {
      problems.add(problem);
      continue;
    }
    paidPeriods.add(`${r!.businessId}:${r!.period}`);
    payments.push({ payoutId: p.payout_id, units: BigInt(p.units), settledAt: new Date(p.settled_at!), businessId: p.business_id, employer: { name: p.employer, legalName: p.employer_legal } });
  }
  return { payments, problems };
}

@Injectable()
export class SalaryEvidence {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(PRIVATE_BALANCES) private readonly balances: PrivateBalances,
  ) {}

  async load(caller: VerifiedCaller): Promise<Evidence> {
    const desk = this.balances.service?.desk;
    if (!desk) throw appError('SERVICE_PAUSED');
    const wallets = await desk.ownWallets(caller);
    const payouts = await withUserTx(this.pool, caller.uid, async (c) =>
      (await c.query<SettledPayout>('select payout_id, business_id, destination, units::text as units, settled_at, problem, employer, employer_legal from ops.my_salary_evidence($1::text[])', [wallets])).rows,
    );
    const records = await desk.salaryRecords(caller, payouts.map((p) => p.payout_id));
    return { ...matchEvidence(caller.uid, payouts, records), wallets };
  }
}
