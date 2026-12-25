import type { IncomingDepositPhase, IncomingDepositReason } from './types';

export const DEPOSIT_DELAYED_AFTER_MS = 60_000;

export type IncomingDepositOutcome =
  | { state: 'OPEN'; reason?: IncomingDepositReason | null; held?: boolean }
  | { state: 'CREDITED' }
  | { state: 'FAILED'; reason: IncomingDepositReason };

export function incomingDepositPhase(
  outcome: IncomingDepositOutcome,
  detectedAt: Date,
  now: Date,
  options: { live?: boolean; delayedAfterMs?: number } = {},
): { phase: IncomingDepositPhase; reason: IncomingDepositReason | null } {
  if (outcome.state === 'CREDITED') return { phase: 'SUCCESSFUL', reason: null };
  if (outcome.state === 'FAILED') return { phase: 'FAILED', reason: outcome.reason };
  if (outcome.held) return { phase: 'DELAYED', reason: outcome.reason ?? 'REVIEW' };
  if (outcome.reason === 'APPROVAL') return { phase: 'PROCESSING', reason: 'APPROVAL' };
  if (options.live === false) return { phase: 'DELAYED', reason: 'PROVIDER' };
  if (now.getTime() - detectedAt.getTime() >= (options.delayedAfterMs ?? DEPOSIT_DELAYED_AFTER_MS)) {
    return { phase: 'DELAYED', reason: outcome.reason ?? 'NETWORK' };
  }
  return { phase: 'PROCESSING', reason: null };
}
