import { createHash } from 'node:crypto';
import { intentsPayoutTree, orderDigest, type IntentsPayoutLine, type TreasuryOrder } from './account-approvals';

export const NEAR_PAYROLL_PROVIDER = 'near-confidential';
export const NEAR_PAYROLL_WINDOW_MS = 7 * 24 * 60 * 60_000 - 60 * 60_000;

export interface NearPayrollPayee {
  payoutId: string;
  employeeId: string;
  uid: string;
  account: string;
  units: string;
}

export interface NearPayrollInput {
  networkId: string;
  treasury: string;
  token: string;
  business: string;
  orderId: string;
  runAccount: string;
  policyVersion: number;
  salt: string;
  payees: readonly NearPayrollPayee[];
  nowMs: number;
}

export interface NearPayrollDraft {
  order: TreasuryOrder;
  digest: string;
  salt: string;
  lines: Array<{ payoutId: string; employeeId: string; uid: string; units: string; line: IntentsPayoutLine }>;
}

export function nearPayrollOrderId(runId: string, instructionHash: string): string {
  return createHash('sha256').update(`obiba-near-payroll/v1|${runId}|${instructionHash}`).digest('hex').slice(0, 32);
}

export function buildNearPayroll(input: NearPayrollInput): NearPayrollDraft {
  const lines = input.payees.map((p) => {
    if (!/^[0-9a-f]{64}$/.test(p.account)) throw new Error('payee account is not ready');
    const line: IntentsPayoutLine = {
      recipientType: 'CONFIDENTIAL_INTENTS',
      destinationAsset: `nep141:${input.token}`,
      recipient: p.account,
      amount: p.units,
      confidentiality: 'basic',
    };
    return { payoutId: p.payoutId, employeeId: p.employeeId, uid: p.uid, units: p.units, line };
  });
  const tree = intentsPayoutTree(lines.map((l) => l.line), input.salt);
  const now = BigInt(input.nowMs);
  const order: TreasuryOrder = {
    order_id: input.orderId,
    token: input.token,
    root: tree.root,
    line_count: 1,
    total: tree.total,
    route: 'intents',
    accounts: [input.runAccount],
    first_at_ns: ((now - 60_000n) * 1_000_000n).toString(),
    min_interval_ns: '0',
    max_runs: 1,
    end_at_ns: ((now + BigInt(NEAR_PAYROLL_WINDOW_MS)) * 1_000_000n).toString(),
    policy_version: input.policyVersion,
  };
  return { order, digest: orderDigest(input.networkId, input.treasury, input.business, order).toString('hex'), salt: input.salt, lines };
}
