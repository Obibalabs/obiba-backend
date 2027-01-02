import { z } from 'zod';
import type { EmailKind, EmailPayloads } from '@obiba/domain';

const decimal = z.string().regex(/^\d{1,30}(\.\d{1,24})?$/);
const units = z.string().regex(/^[1-9]\d{0,38}$/);
const iso = z.string().datetime();
const label = z.string().min(1).max(80).regex(/^[^\r\n]+$/);
const nullableLabel = label.nullable();
const decimals = z.number().int().min(0).max(24);
const uuid = z.string().uuid();
const tag = z.string().regex(/^[a-z0-9_]{3,24}$/);
const audience = z.enum(['EMPLOYEE', 'ADMIN']);
const payees = z.number().int().min(1).max(10_000);
const payroll = z.object({ businessName: label, runId: uuid, period: label });

const deposit = z.object({ depositId: uuid, origin: label, amount: decimal.nullable(), at: iso });
const moneyRequest = z.object({ requestId: z.string().regex(/^[0-9a-f]{32}$/), name: label, handle: z.string().regex(/^[a-z0-9_]{3,24}$/).nullable(), units, decimals, currency: label, note: z.string().min(1).max(80).regex(/^[^\r\n]+$/).nullable(), firstTime: z.boolean(), at: iso });
const withdrawal = z.object({ withdrawalId: uuid, units, decimals, currency: label, destination: label, recipient: z.string().min(2).max(100), received: decimal.nullable(), at: iso });

export const EMAIL_SCHEMAS: { [K in EmailKind]: z.ZodType<EmailPayloads[K]> } = {
  WELCOME: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
  VERIFY_EMAIL: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
  PASSWORD_RESET: z.object({ device: nullableLabel, browser: nullableLabel, at: iso }),
  PASSWORD_CHANGED: z.object({ at: iso }),
  NEW_DEVICE: z.object({ device: nullableLabel, browser: nullableLabel, ip: z.string().min(2).max(45).nullable(), at: iso }),
  DEPOSIT_INITIATED: deposit,
  DEPOSIT_PENDING: deposit,
  DEPOSIT_CONFIRMED: z.object({ units, decimals, currency: label, reference: z.string().min(8).max(100), method: label, from: z.string().min(2).max(100).nullable(), at: iso }),
  DEPOSIT_REVIEW: deposit,
  DEPOSIT_FAILED: deposit.extend({ reason: z.enum(['EXPIRED', 'REFUNDING', 'REFUNDED', 'FAILED']) }),
  WITHDRAWAL_REQUESTED: withdrawal,
  WITHDRAWAL_PROCESSING: withdrawal,
  WITHDRAWAL_COMPLETED: withdrawal,
  WITHDRAWAL_REVIEW: withdrawal,
  WITHDRAWAL_FAILED: withdrawal.extend({ refunded: z.boolean() }),
  MONEY_REQUESTED: moneyRequest,
  MONEY_REQUEST_PAID: moneyRequest,
  MONEY_REQUEST_DECLINED: moneyRequest,
  EMPLOYEE_INVITED: z.object({ businessName: label, employeeName: label, token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expiresAt: iso }).strict(),
  EMPLOYEE_INVITATION_WITHDRAWN: z.object({ businessName: label, reason: z.enum(['CANCELLED', 'REVOKED']) }).strict(),
  EMPLOYEE_LINKED: z.object({ businessName: label, handle: tag }).strict(),
  EMPLOYEE_ONBOARDED: z.object({ businessName: label, employeeName: label, handle: tag }).strict(),
  EMPLOYEE_ACTION_REQUIRED: z.object({ businessName: label, employeeName: label, reason: z.enum(['ACCOUNT_MISSING', 'ACCOUNT_INACTIVE', 'TAG_MISSING']), audience }).strict(),
  EMPLOYEE_UNLINKED: z.object({ businessName: label }).strict(),
  BUSINESS_ROLE_CHANGED: z.object({ businessName: label, memberName: nullableLabel, role: z.enum(['admin', 'payroll_maker', 'payroll_checker', 'treasury_operator', 'viewer']).nullable(), change: z.enum(['ADDED', 'CHANGED', 'REMOVED']) }).strict(),
  PAYROLL_APPROVAL_REQUIRED: payroll.extend({ payees }).strict(),
  PAYROLL_DECIDED: payroll.extend({ decision: z.enum(['APPROVED', 'REJECTED']) }).strict(),
  PAYROLL_PAID: payroll.strict(),
  PAYROLL_SETTLED: payroll.extend({ payees }).strict(),
  PAYROLL_FAILED: payroll.extend({ audience }).strict(),
  ACCOUNT_SECURITY_CHANGED: z.object({ change: z.enum(['PAYOUT_SET_UP', 'KEYS_UPDATED']), at: iso }).strict(),
  COUNTRY_UPDATED: z.object({ fromCountry: label, toCountry: label, currency: label, at: iso }).strict(),
  PERSONAL_ACCOUNT_CREATED: z.object({ label, accountType: z.enum(['PUBLIC', 'CONFIDENTIAL']), networkName: label, at: iso }).strict(),
  PERSONAL_ACCOUNT_STATUS_CHANGED: z.object({ label, action: z.enum(['DEACTIVATED', 'REACTIVATED', 'DELETION_REQUESTED', 'ARCHIVED', 'DELETION_CANCELLED']), at: iso }).strict(),
  PERSONAL_TRANSFER_COMPLETED: z.object({ transferId: uuid, sourceLabel: label, destinationLabel: label, direction: z.enum(['PUBLIC_TO_PUBLIC', 'PUBLIC_TO_CONFIDENTIAL', 'CONFIDENTIAL_TO_PUBLIC']), units: units.nullable(), decimals, asset: label, at: iso }).strict(),
  PERSONAL_TRANSFER_FAILED: z.object({ transferId: uuid, sourceLabel: label, destinationLabel: label, recoveryRequired: z.boolean(), at: iso }).strict(),
  BUSINESS_CREATED: z.object({ businessName: label, privacyMode: z.enum(['PUBLIC', 'CONFIDENTIAL']), at: iso }).strict(),
  BUSINESS_PRIVACY_CHANGED: z.object({ businessName: label, fromMode: z.enum(['PUBLIC', 'CONFIDENTIAL']), toMode: z.enum(['PUBLIC', 'CONFIDENTIAL']), status: z.enum(['COMPLETED', 'FAILED', 'RECOVERY_REQUIRED']), at: iso }).strict(),
  TREASURY_FUNDED: z.object({ businessName: label, units, decimals, currency: label, transferId: uuid, at: iso }).strict(),
  TREASURY_APPROVAL_REQUIRED: z.object({ businessName: label, units, decimals, currency: label, destination: label, transferId: uuid, at: iso }).strict(),
  TREASURY_TRANSFER_DECIDED: z.object({ businessName: label, units, decimals, currency: label, destination: label, transferId: uuid, decision: z.enum(['COMPLETED', 'APPROVED', 'REJECTED']), at: iso }).strict(),
  OFFRAMP_SIMULATED: z.object({ simulationId: uuid, usdcUnits: units, localCurrency: label, localAmount: decimal.nullable(), payoutMethod: label, countryName: label, at: iso }).strict(),
  PRIVATE_PAYMENT_WAITING: z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expiresAt: iso, reminder: z.boolean() }).strict(),
  PRIVATE_PAYMENT_READY: z.object({ expiresAt: iso }).strict(),
  PRIVATE_PAYMENT_RECEIVED: z.object({ at: iso }).strict(),
  SECURITY_ALERT: z.object({ severity: z.enum(['CRITICAL', 'HIGH', 'MEDIUM']), title: label, summary: z.string().min(1).max(600).regex(/^[^\r\n]+$/), at: iso }).strict(),
  PRIVATE_PAYMENT_CLOSED: z.object({ outcome: z.enum(['COMPLETED', 'FAILED', 'EXPIRED']), at: iso }).strict(),
};

export function isEmailKind(kind: string): kind is EmailKind {
  return Object.prototype.hasOwnProperty.call(EMAIL_SCHEMAS, kind);
}

export const LINK_KINDS = new Set<EmailKind>(['PASSWORD_RESET', 'VERIFY_EMAIL']);
export const CRITICAL_KINDS = new Set<string>(['PASSWORD_RESET', 'PASSWORD_CHANGED', 'VERIFY_EMAIL', 'NEW_DEVICE', 'EMPLOYEE_UNLINKED', 'BUSINESS_ROLE_CHANGED', 'ACCOUNT_SECURITY_CHANGED', 'COUNTRY_UPDATED', 'PERSONAL_ACCOUNT_STATUS_CHANGED', 'BUSINESS_PRIVACY_CHANGED', 'SECURITY_ALERT']);
export const LINK_MAX_AGE_MS = 30 * 60 * 1000;
