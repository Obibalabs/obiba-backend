export const RECOVERY_TARGET_HOURS = 24;
export const STAFF_TARGET_HOURS = 8;
export const SUPPORT_CREDENTIAL_QUIET_DAYS = 14;
export const SUPPORT_COSIGN_LOCK_DAYS = 7;
export const SUPPORT_CHECKS = ['called_registered_phone', 'id_name_matches', 'knows_recent_activity'] as const;
export type SupportCheck = (typeof SUPPORT_CHECKS)[number];
export const SUPPORT_OPEN_STATES = ['OPEN', 'VERIFIED', 'APPROVED', 'ESCALATED'] as const;
export const ESCALATION_REASONS = ['disputed', 'credentials_changed', 'earlier_dispute', 'account_changed'] as const;
export type EscalationReason = (typeof ESCALATION_REASONS)[number];

export function supportChecksPassed(checks: unknown): boolean {
  if (!checks || typeof checks !== 'object') return false;
  const c = checks as Record<string, unknown>;
  return SUPPORT_CHECKS.every((k) => c[k] === true);
}

export function supportTargetAt(openedAt: Date): Date {
  return new Date(openedAt.getTime() + RECOVERY_TARGET_HOURS * 3_600_000);
}

export function supportStaffLate(openedAt: Date, now: number): boolean {
  return now - openedAt.getTime() > STAFF_TARGET_HOURS * 3_600_000;
}
