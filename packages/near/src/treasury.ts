export interface TreasuryBusinessView {
  members: Array<{ key: string; roles: number }>;
  threshold: number;
  policy_version: number;
  nonce: string;
  action_nonce: string;
  recovery_at_ns: string | null;
  daily_limit: string;
  approved_today: string;
  pending_limit: { daily_limit: string; effective_at_ns: string } | null;
  frozen_until_ns: string;
}

export interface TreasuryConfigView {
  governance: string;
  operator: string | null;
  guardian: string;
  desks_hash: string;
  deposit_cap: string;
  paused: boolean;
}

export const TREASURY_APPROVER = 1;
