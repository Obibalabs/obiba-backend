import type { EmailKind, EmailPayloads } from '@obiba/domain';
import type { Brand } from './design';

export const PREVIEW_BRAND: Brand = { appOrigin: 'https://app.obibajk.com', assetOrigin: 'https://app.obibajk.com', supportEmail: 'hello@obibajk.com' };
export const PREVIEW_LINK = 'https://app.obibajk.com/auth/action?mode=resetPassword&oobCode=preview-code-not-valid';

const at = '2026-11-09T14:32:00.000Z';
const deposit = { depositId: '7f3a91c4-2b1e-4c55-9d0a-1b2c3d4e5f60', origin: 'USDT on Tron', amount: '250', at };
const moneyRequest = { requestId: '5f50f1c246c04e4d85656c9667a69fed', name: 'Kwabena Asante', handle: 'kwabi', units: '25000000', decimals: 6, currency: 'USDC', note: 'School fees', firstTime: false, at };
const withdrawal = { withdrawalId: 'a14e0c77-58d2-4f19-8b36-9c0d1e2f3a4b', units: '120500000', decimals: 6, currency: 'USDC', destination: 'USDC on Base', recipient: '0x71C7656EC7ab88b098defB751B7401B5f6d8976F', received: '120.32', at };

const payrollRun = { businessName: 'Kova Audio', runId: '3c9d2f4e-7a1b-4c8d-9e0f-1a2b3c4d5e6f', period: 'December 2026' };

export interface Fixture<K extends EmailKind = EmailKind> {
  name: string;
  kind: K;
  data: EmailPayloads[K];
}

function f<K extends EmailKind>(name: string, kind: K, data: EmailPayloads[K]): Fixture {
  return { name, kind, data } as unknown as Fixture;
}

export const FIXTURES: Fixture[] = [
  f('welcome', 'WELCOME', {}),
  f('verify-email', 'VERIFY_EMAIL', {}),
  f('password-reset', 'PASSWORD_RESET', { device: 'Mac', browser: 'Chrome', at }),
  f('password-changed', 'PASSWORD_CHANGED', { at }),
  f('new-device', 'NEW_DEVICE', { device: 'iPhone', browser: 'Safari', ip: '154.160.21.8', at }),
  f('deposit-initiated', 'DEPOSIT_INITIATED', deposit),
  f('deposit-pending', 'DEPOSIT_PENDING', deposit),
  f('deposit-confirmed', 'DEPOSIT_CONFIRMED', { units: '249180000', decimals: 6, currency: 'USDC', reference: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', method: 'USDT on Tron', from: null, at }),
  f('deposit-confirmed-direct', 'DEPOSIT_CONFIRMED', { units: '1500000000', decimals: 6, currency: 'USDC', reference: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', method: 'Direct transfer on NEAR', from: 'ama-savings.near', at }),
  f('deposit-review', 'DEPOSIT_REVIEW', deposit),
  f('deposit-expired', 'DEPOSIT_FAILED', { ...deposit, reason: 'EXPIRED' }),
  f('deposit-refunding', 'DEPOSIT_FAILED', { ...deposit, reason: 'REFUNDING' }),
  f('deposit-refunded', 'DEPOSIT_FAILED', { ...deposit, reason: 'REFUNDED' }),
  f('deposit-failed', 'DEPOSIT_FAILED', { ...deposit, reason: 'FAILED' }),
  f('withdrawal-requested', 'WITHDRAWAL_REQUESTED', withdrawal),
  f('withdrawal-processing', 'WITHDRAWAL_PROCESSING', withdrawal),
  f('withdrawal-completed', 'WITHDRAWAL_COMPLETED', withdrawal),
  f('withdrawal-review', 'WITHDRAWAL_REVIEW', withdrawal),
  f('withdrawal-refunded', 'WITHDRAWAL_FAILED', { ...withdrawal, refunded: true }),
  f('withdrawal-failed', 'WITHDRAWAL_FAILED', { ...withdrawal, refunded: false }),
  f('money-requested', 'MONEY_REQUESTED', moneyRequest),
  f('money-request-first-time', 'MONEY_REQUESTED', { ...moneyRequest, firstTime: true }),
  f('money-request-paid', 'MONEY_REQUEST_PAID', { ...moneyRequest, name: 'Ama Owusu', handle: 'ama' }),
  f('money-request-declined', 'MONEY_REQUEST_DECLINED', { ...moneyRequest, name: 'Ama Owusu', handle: 'ama' }),
  f('employee-invited', 'EMPLOYEE_INVITED', { businessName: 'Kova Audio', employeeName: 'Ama Mensah', token: 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9f', expiresAt: at }),
  f('employee-invitation-cancelled', 'EMPLOYEE_INVITATION_WITHDRAWN', { businessName: 'Kova Audio', reason: 'CANCELLED' }),
  f('employee-linked', 'EMPLOYEE_LINKED', { businessName: 'Kova Audio', handle: 'ama' }),
  f('employee-onboarded', 'EMPLOYEE_ONBOARDED', { businessName: 'Kova Audio', employeeName: 'Ama Mensah', handle: 'ama' }),
  f('employee-action-required', 'EMPLOYEE_ACTION_REQUIRED', { businessName: 'Kova Audio', employeeName: 'Ama Mensah', reason: 'ACCOUNT_MISSING', audience: 'EMPLOYEE' }),
  f('employee-action-required-admin', 'EMPLOYEE_ACTION_REQUIRED', { businessName: 'Kova Audio', employeeName: 'Ama Mensah', reason: 'TAG_MISSING', audience: 'ADMIN' }),
  f('employee-unlinked', 'EMPLOYEE_UNLINKED', { businessName: 'Kova Audio' }),
  f('business-role-changed', 'BUSINESS_ROLE_CHANGED', { businessName: 'Kova Audio', memberName: null, role: 'payroll_checker', change: 'CHANGED' }),
  f('business-role-removed-admin', 'BUSINESS_ROLE_CHANGED', { businessName: 'Kova Audio', memberName: 'Kofi Boateng', role: null, change: 'REMOVED' }),
  f('payroll-approval-required', 'PAYROLL_APPROVAL_REQUIRED', { ...payrollRun, payees: 12 }),
  f('payroll-approved', 'PAYROLL_DECIDED', { ...payrollRun, decision: 'APPROVED' }),
  f('payroll-rejected', 'PAYROLL_DECIDED', { ...payrollRun, decision: 'REJECTED' }),
  f('payroll-paid', 'PAYROLL_PAID', payrollRun),
  f('payroll-settled', 'PAYROLL_SETTLED', { ...payrollRun, payees: 12 }),
  f('payroll-failed-admin', 'PAYROLL_FAILED', { ...payrollRun, audience: 'ADMIN' }),
  f('payroll-failed-employee', 'PAYROLL_FAILED', { ...payrollRun, audience: 'EMPLOYEE' }),
  f('account-payout-set-up', 'ACCOUNT_SECURITY_CHANGED', { change: 'PAYOUT_SET_UP', at }),
  f('account-keys-updated', 'ACCOUNT_SECURITY_CHANGED', { change: 'KEYS_UPDATED', at }),
  f('country-updated', 'COUNTRY_UPDATED', { fromCountry: 'Ghana', toCountry: 'United States', currency: 'USD', at }),
  f('personal-account-created', 'PERSONAL_ACCOUNT_CREATED', { label: 'Public Personal 2', accountType: 'PUBLIC', networkName: 'NEAR Testnet', at }),
  f('personal-account-deactivated', 'PERSONAL_ACCOUNT_STATUS_CHANGED', { label: 'Public Personal 2', action: 'DEACTIVATED', at }),
  f('personal-transfer-completed', 'PERSONAL_TRANSFER_COMPLETED', { transferId: '7f3a91c4-2b1e-4c55-9d0a-1b2c3d4e5f61', sourceLabel: 'Public Personal 1', destinationLabel: 'Public Personal 2', direction: 'PUBLIC_TO_PUBLIC', units: '50000000', decimals: 6, asset: 'USDC', at }),
  f('personal-transfer-confidential', 'PERSONAL_TRANSFER_COMPLETED', { transferId: '7f3a91c4-2b1e-4c55-9d0a-1b2c3d4e5f62', sourceLabel: 'Public Personal 1', destinationLabel: 'Confidential Personal', direction: 'PUBLIC_TO_CONFIDENTIAL', units: null, decimals: 6, asset: 'USDC', at }),
  f('personal-transfer-recovery', 'PERSONAL_TRANSFER_FAILED', { transferId: '7f3a91c4-2b1e-4c55-9d0a-1b2c3d4e5f63', sourceLabel: 'Public Personal 1', destinationLabel: 'Confidential Personal', recoveryRequired: true, at }),
  f('business-created', 'BUSINESS_CREATED', { businessName: 'Kova Audio', privacyMode: 'CONFIDENTIAL', at }),
  f('business-privacy-changed', 'BUSINESS_PRIVACY_CHANGED', { businessName: 'Kova Audio', fromMode: 'PUBLIC', toMode: 'CONFIDENTIAL', status: 'COMPLETED', at }),
  f('treasury-funded', 'TREASURY_FUNDED', { businessName: 'Kova Audio', units: '1000000000', decimals: 6, currency: 'USDC', transferId: '7f3a91c4-2b1e-4c55-9d0a-1b2c3d4e5f64', at }),
  f('treasury-approval-required', 'TREASURY_APPROVAL_REQUIRED', { businessName: 'Kova Audio', units: '500000000', decimals: 6, currency: 'USDC', destination: 'Efua Boateng (@efua)', transferId: '7f3a91c4-2b1e-4c55-9d0a-1b2c3d4e5f65', at }),
  f('treasury-transfer-approved', 'TREASURY_TRANSFER_DECIDED', { businessName: 'Kova Audio', units: '500000000', decimals: 6, currency: 'USDC', destination: 'Efua Boateng (@efua)', transferId: '7f3a91c4-2b1e-4c55-9d0a-1b2c3d4e5f65', decision: 'APPROVED', at }),
  f('offramp-simulated', 'OFFRAMP_SIMULATED', { simulationId: '7f3a91c4-2b1e-4c55-9d0a-1b2c3d4e5f66', usdcUnits: '100000000', localCurrency: 'GHS', localAmount: '1550.00', payoutMethod: 'Mobile Money (Simulated)', countryName: 'Ghana', at }),
  f('private-payment-waiting', 'PRIVATE_PAYMENT_WAITING', { token: 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9f', expiresAt: at, reminder: false }),
  f('private-payment-reminder', 'PRIVATE_PAYMENT_WAITING', { token: 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9f', expiresAt: at, reminder: true }),
  f('private-payment-ready', 'PRIVATE_PAYMENT_READY', { expiresAt: at }),
  f('private-payment-received', 'PRIVATE_PAYMENT_RECEIVED', { at }),
  f('security-alert', 'SECURITY_ALERT', { severity: 'CRITICAL', title: 'A contract change was approved', summary: 'Proposal 7 has enough approvals and can take effect tomorrow. Any signer can still cancel it.', at }),
  f('private-payment-completed', 'PRIVATE_PAYMENT_CLOSED', { outcome: 'COMPLETED', at }),
  f('private-payment-expired', 'PRIVATE_PAYMENT_CLOSED', { outcome: 'EXPIRED', at }),
];
