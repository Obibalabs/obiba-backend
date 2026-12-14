import { scValToNative, xdr } from '@stellar/stellar-sdk';
import type { ChainEvent } from './rpc';

export type Decoded =
  | { kind: 'deposit'; amount: bigint }
  | { kind: 'withdraw'; amount: bigint }
  | { kind: 'clawback'; amount: bigint; paidOut: boolean }
  | { kind: 'operation_scheduled'; id: string; target: string; fn: string; delay: number }
  | { kind: 'operation_executed'; id: string; target: string; fn: string }
  | { kind: 'operation_cancelled'; id: string }
  | { kind: 'governance'; name: string }
  | { kind: 'auditor_key'; name: string; auditorId: number }
  | { kind: 'compliance'; name: string }
  | { kind: 'halt'; name: string; index: number | null; expiry: number | null }
  | { kind: 'deposit_rejected'; code: number | null }
  | { kind: 'security'; name: string }
  | { kind: 'other'; name: string };

const GOVERNANCE = new Set(['min_delay_changed', 'role_granted', 'role_revoked', 'role_admin_changed', 'admin_transfer_initiated', 'admin_transfer_completed', 'admin_renounced', 'registrar_changed']);
const COMPLIANCE = new Set(['frozen', 'unfrozen', 'paused', 'unpaused', 'compliance_config_changed', 'cap_changed', 'business_cap_changed', 'guardians_changed', 'halt_config_changed']);
export const SECURITY: Record<string, { severity: 'page' | 'warn'; source: 'token' | 'auditor'; summary: string }> = {
  clawback_authorized: { severity: 'page', source: 'token', summary: 'A clawback was authorized and can be executed until it expires or is cancelled' },
  clawback_cancelled: { severity: 'warn', source: 'token', summary: 'An authorized clawback was cancelled' },
  asset_status_changed: { severity: 'page', source: 'token', summary: 'The asset status changed' },
  rekey_verifier_set: { severity: 'page', source: 'token', summary: 'The rekey verifier changed' },
  batch_verifier_set: { severity: 'page', source: 'token', summary: 'A batch transfer verifier changed' },
  rekeyed: { severity: 'warn', source: 'token', summary: 'An account replaced its spending and viewing keys' },
  legacy_pilot_state_retired: { severity: 'warn', source: 'token', summary: 'Legacy pilot counters were removed' },
  compliance_key_changed: { severity: 'page', source: 'auditor', summary: 'A compliance key was added, rotated or revoked' },
  compliance_registrar_changed: { severity: 'page', source: 'auditor', summary: 'The compliance registrar changed' },
  auditor_registrar_changed: { severity: 'page', source: 'auditor', summary: 'The auditor key registrar changed' },
  ledger_set: { severity: 'page', source: 'auditor', summary: 'The auditor registry ledger changed' },
  account_key_added: { severity: 'warn', source: 'auditor', summary: 'A per-account auditor key was added' },
};

const HALT = new Set(['halted', 'halt_expired', 'halt_lifted', 'halt_extended']);
const RECEIPT_CODES: Record<string, number> = { PoolCapUnset: 3427, PoolCapExceeded: 3428, BusinessCapExceeded: 3429 };

function native(b64: string): unknown {
  return scValToNative(xdr.ScVal.fromXDR(b64, 'base64'));
}

function hex(value: unknown): string {
  return Buffer.isBuffer(value) ? value.toString('hex') : String(value);
}

export function decode(event: ChainEvent): Decoded {
  const first = event.topics[0];
  if (!first) return { kind: 'other', name: '' };
  const name = String(native(first));
  const topic = (i: number) => (event.topics[i] ? native(event.topics[i]!) : undefined);
  const data = (native(event.value) ?? {}) as Record<string, unknown>;
  switch (name) {
    case 'deposit':
      return { kind: 'deposit', amount: BigInt(data.amount as bigint) };
    case 'withdraw':
      return { kind: 'withdraw', amount: BigInt(data.amount as bigint) };
    case 'clawback':
      return { kind: 'clawback', amount: BigInt(data.amount as bigint), paidOut: data.destination !== undefined && data.destination !== null };
    case 'operation_scheduled':
      return { kind: 'operation_scheduled', id: hex(topic(1)), target: String(topic(2)), fn: String(data.function), delay: Number(data.delay) };
    case 'operation_executed':
      return { kind: 'operation_executed', id: hex(topic(1)), target: String(topic(2)), fn: String(data.function) };
    case 'operation_cancelled':
      return { kind: 'operation_cancelled', id: hex(topic(1)) };
    case 'deposit_rejected': {
      const reason = Array.isArray(data.reason) ? String(data.reason[0]) : String(data.reason);
      return { kind: 'deposit_rejected', code: RECEIPT_CODES[reason] ?? null };
    }
    case 'auditor_rotated':
    case 'auditor_registered':
    case 'auditor_key_changed':
      return { kind: 'auditor_key', name, auditorId: Number(topic(1)) };
    default:
      if (HALT.has(name)) {
        const index = data.initiator_index ?? data.lifter_index;
        const expiry = data.expiry_ledger;
        return { kind: 'halt', name, index: index === undefined || index === null ? null : Number(index), expiry: expiry === undefined ? null : Number(expiry) };
      }
      if (name in SECURITY) return { kind: 'security', name };
      if (GOVERNANCE.has(name)) return { kind: 'governance', name };
      if (COMPLIANCE.has(name)) return { kind: 'compliance', name };
      return { kind: 'other', name };
  }
}
