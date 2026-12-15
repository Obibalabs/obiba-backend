import type { InvocationRequest } from '../soroban';

export type CustodyPurpose = 'business_prover';

export interface KeyHandle {
  keyRef: string;
  purpose: CustodyPurpose;
  subject: string;
  account: string;
  spendingKey: string;
  viewingKey: string;
}

export interface PayrollAuthorization {
  businessId: string;
  runId: string;
  batch: number;
}

export interface BatchLineRequest {
  account: string;
  viewingKey: string;
  auditorKey: string;
  units: bigint;
  data: bigint;
}

export type CustodyOperation =
  | { kind: 'register'; auditorId: number; latestLedger: number }
  | { kind: 'merge'; latestLedger: number }
  | { kind: 'public'; authorization: PayrollAuthorization; account: string; units: bigint; senderAuditorKey: string; latestLedger: number }
  | { kind: 'batch'; authorization: PayrollAuthorization; statement: bigint; lines: BatchLineRequest[]; senderAuditorKey: string; latestLedger: number }
  | { kind: 'shield_batch'; batchId: string; statement: bigint; lines: BatchLineRequest[]; senderAuditorKey: string; latestLedger: number };

export interface ScalarCustody {
  readonly kind: 'testnet-software' | 'attested-enclave';
  generate(purpose: CustodyPurpose, subject: string): Promise<KeyHandle>;
  handle(subject: string): Promise<KeyHandle | null>;
  authorize(keyRef: string, operation: CustodyOperation): Promise<InvocationRequest>;
  revoke(keyRef: string): Promise<void>;
}

export class CustodyRefused extends Error {}
