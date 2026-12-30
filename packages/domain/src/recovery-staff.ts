import { passkeyBytes, verifyApprovalByKey, type PasskeyApproval } from './account-approvals';
import { sha256 } from './encoding';
import { pbkdf2Sync, timingSafeEqual } from 'node:crypto';
import { SUPPORT_CHECKS } from './support';

export const DESKS = ['support', 'security'] as const;
export type Desk = (typeof DESKS)[number];

export interface RecoveryStaff {
  email: string;
  desk: Desk;
  key: string;
}

export interface StaffDecision {
  network: string;
  caseId: string;
  account: string;
  nonce: string;
  newKey: string;
  code: string;
  desk: Desk;
  staff: string;
  decision: 'approve' | 'clear';
  checks: string[];
  issuedAt: number;
}

export interface SignedDecision {
  decision: StaffDecision;
  approval: PasskeyApproval;
}

export const DECISION_FRESH_MS = 10 * 60_000;
export const DECISION_LIFE_MS = 24 * 3_600_000;

export type StaffHosts = Readonly<Record<Desk, string>>;

const CODE_LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const REQUEST_CODE_ROUNDS = 200_000;

export function requestCode(network: string, account: string, newKey: string): string {
  const raw = pbkdf2Sync(JSON.stringify([network, account, newKey]), 'obiba-recovery-code/v1', REQUEST_CODE_ROUNDS, 5, 'sha256');
  let bits = BigInt(`0x${raw.toString('hex')}`);
  let out = '';
  for (let i = 0; i < 8; i++, bits >>= 5n) out = CODE_LETTERS[Number(bits & 31n)] + out;
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

export function sameRequestCode(typed: string, code: string): boolean {
  const clean = Buffer.from(typed.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1'));
  const want = Buffer.from(code.replace('-', ''));
  return clean.length === want.length && timingSafeEqual(clean, want);
}

export function parseRecoveryStaff(json: string): RecoveryStaff[] {
  const parsed = JSON.parse(json) as unknown;
  if (!Array.isArray(parsed) || parsed.length > 100) throw new Error('RECOVERY_STAFF must be a list of staff');
  const list = parsed.map((v) => {
    const { email, desk, key } = v as Partial<RecoveryStaff>;
    if (typeof email !== 'string' || !/^[^@\s]{1,64}@[^@\s]{1,190}$/.test(email)) throw new Error('invalid staff email');
    if (!DESKS.includes(desk as Desk) || typeof key !== 'string') throw new Error('invalid staff entry');
    passkeyBytes(key);
    return { email: email.toLowerCase(), desk: desk as Desk, key };
  });
  for (const pick of ['email', 'key'] as const) {
    if (new Set(list.map((s) => s[pick])).size !== list.length) throw new Error('each staff member needs one desk and their own key');
  }
  if (!DESKS.every((d) => list.some((s) => s.desk === d))) throw new Error('both desks need staff');
  return list;
}

export function staffDecisionDigest(d: StaffDecision): Buffer {
  return sha256(Buffer.from(JSON.stringify(['obiba-recovery-staff/v2', d.network, d.caseId, d.account, d.nonce, d.newKey, d.code, d.desk, d.staff, d.decision, d.checks, d.issuedAt])));
}

export function decisionProblem(
  signed: SignedDecision,
  expected: Pick<StaffDecision, 'network' | 'caseId' | 'account' | 'nonce' | 'newKey' | 'desk' | 'decision'>,
  roster: readonly RecoveryStaff[],
  hosts: StaffHosts,
  now: number,
  maxAgeMs = DECISION_FRESH_MS,
): string | null {
  const d = signed.decision;
  if (!d || typeof d !== 'object' || !signed.approval) return 'malformed';
  for (const k of ['network', 'caseId', 'account', 'nonce', 'newKey', 'desk', 'decision'] as const) if (d[k] !== expected[k]) return `wrong_${k}`;
  if (d.code !== requestCode(expected.network, expected.account, expected.newKey)) return 'wrong_code';
  if (!Number.isSafeInteger(d.issuedAt) || d.issuedAt > now + 60_000 || now - d.issuedAt > maxAgeMs) return 'expired';
  const wanted = d.decision === 'approve' && d.desk === 'support' ? SUPPORT_CHECKS : [];
  if (JSON.stringify(d.checks) !== JSON.stringify(wanted)) return 'checks_missing';
  const member = roster.find((s) => s.email === d.staff && s.desk === d.desk);
  if (!member) return 'not_on_desk';
  return signed.approval.key === member.key && verifyApprovalByKey(signed.approval, hosts[d.desk], staffDecisionDigest(d)) ? null : 'bad_signature';
}
