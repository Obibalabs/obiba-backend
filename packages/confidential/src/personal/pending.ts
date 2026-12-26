import type { Pool } from 'pg';

export type PendingState =
  | 'CREATED'
  | 'AWAITING_RECIPIENT_ENROLLMENT'
  | 'AWAITING_RECIPIENT_CLAIM'
  | 'READY_FOR_SETTLEMENT'
  | 'SETTLEMENT_PROCESSING'
  | 'COMPLETED'
  | 'FAILED'
  | 'EXPIRED'
  | 'CANCELLED'
  | 'RECOVERY_REQUIRED';

export interface PendingCreate {
  paymentId: string;
  senderUid: string;
  clientId: string;
  recipientUid: string | null;
  recipientEmail: string | null;
  units: string;
  token: string;
  ttlSeconds: number;
  maxOpen: number;
  now: number;
}

export interface PendingCreated {
  paymentId: string;
  state: PendingState;
  expiresAt: number;
  created: boolean;
}

export interface PendingClaim {
  token: string | null;
  paymentId: string | null;
  callerUid: string;
  callerEmail: string | null;
  callerEmailVerified: boolean;
  recipientAccount: string | null;
  maxMismatches: number;
  senderGraceSeconds: number;
  now: number;
}

export interface PendingClaimed {
  status: 'INVALID' | 'CLAIMED' | 'CLOSED' | 'EXPIRED' | 'MISMATCH' | 'NEEDS_SETUP';
  paymentId: string | null;
  state: PendingState | null;
}

export interface PendingTarget {
  state: PendingState;
  recipientUid: string | null;
  recipientAccount: string | null;
  units: string;
  expiresAt: number;
  operationId: string | null;
}

export interface PendingListItem {
  paymentId: string;
  direction: 'OUTGOING' | 'INCOMING';
  state: PendingState;
  amount: string;
  counterparty: string | null;
  expiresAt: string;
  createdAt: string;
  txHash: string | null;
  rail: 'DEVICE' | 'SAVINGS';
  recipientRef: string | null;
}

export interface PendingLedger {
  create(input: PendingCreate): Promise<PendingCreated>;
  claim(input: PendingClaim): Promise<PendingClaimed>;
  promote(recipientUid: string, now: number): Promise<number>;
  target(paymentId: string, senderUid: string): Promise<PendingTarget | null>;
  begin(paymentId: string, senderUid: string, operationId: string, recipientAccount: string | null, commitment: string, now: number): Promise<string>;
  finish(operationId: string, outcome: 'COMPLETED' | 'FAILED' | 'RECOVERY_REQUIRED', txHash: string | null, reason: string, now: number): Promise<string>;
  cancel(paymentId: string, senderUid: string, now: number): Promise<string>;
  sweep(now: number, remindAfterSeconds: number, senderRemindAfterSeconds: number, limit: number): Promise<Array<{ paymentId: string; action: 'EXPIRED' | 'REMIND' | 'REMIND_SENDER' }>>;
  remind(paymentId: string, token: string, now: number): Promise<boolean>;
  processing(limit: number): Promise<Array<{ operationId: string; updatedAt: number; state: PendingState }>>;
  list(uid: string): Promise<PendingListItem[]>;
}

export class PgPendingLedger implements PendingLedger {
  constructor(private readonly live: Pool) {}

  async create(i: PendingCreate): Promise<PendingCreated> {
    const { rows } = await this.live.query('select * from bridge.create_private_pending($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)', [
      i.paymentId, i.senderUid, i.clientId, i.recipientUid, i.recipientEmail, i.units, i.token, i.ttlSeconds, i.maxOpen, i.now,
    ]);
    const r = rows[0];
    return { paymentId: r.payment_id, state: r.state, expiresAt: Number(r.expires_at), created: r.created };
  }

  async claim(i: PendingClaim): Promise<PendingClaimed> {
    const { rows } = await this.live.query('select * from bridge.claim_private_pending($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
      i.token, i.paymentId, i.callerUid, i.callerEmail, i.callerEmailVerified, i.recipientAccount, i.maxMismatches, i.senderGraceSeconds, i.now,
    ]);
    return { status: rows[0].status, paymentId: rows[0].payment_id, state: rows[0].state };
  }

  async promote(recipientUid: string, now: number): Promise<number> {
    const { rows } = await this.live.query('select bridge.promote_private_pending($1, $2) as n', [recipientUid, now]);
    return Number(rows[0]?.n ?? 0);
  }

  async target(paymentId: string, senderUid: string): Promise<PendingTarget | null> {
    const { rows } = await this.live.query('select * from bridge.private_pending_target($1, $2)', [paymentId, senderUid]);
    const r = rows[0];
    return r
      ? { state: r.state, recipientUid: r.recipient_uid, recipientAccount: r.recipient_account, units: r.amount, expiresAt: Number(r.expires_at), operationId: r.operation_id }
      : null;
  }

  async begin(paymentId: string, senderUid: string, operationId: string, recipientAccount: string | null, commitment: string, now: number): Promise<string> {
    const { rows } = await this.live.query('select bridge.begin_private_pending_settlement($1, $2, $3, $4, $5, $6) as s', [paymentId, senderUid, operationId, recipientAccount, commitment, now]);
    return rows[0].s;
  }

  async finish(operationId: string, outcome: 'COMPLETED' | 'FAILED' | 'RECOVERY_REQUIRED', txHash: string | null, reason: string, now: number): Promise<string> {
    const { rows } = await this.live.query('select bridge.finish_private_pending_settlement($1, $2, $3, $4, $5) as s', [operationId, outcome, txHash, reason, now]);
    return rows[0].s;
  }

  async cancel(paymentId: string, senderUid: string, now: number): Promise<string> {
    const { rows } = await this.live.query('select bridge.cancel_private_pending($1, $2, $3) as s', [paymentId, senderUid, now]);
    return rows[0].s;
  }

  async sweep(now: number, remindAfterSeconds: number, senderRemindAfterSeconds: number, limit: number): Promise<Array<{ paymentId: string; action: 'EXPIRED' | 'REMIND' | 'REMIND_SENDER' }>> {
    const { rows } = await this.live.query('select * from bridge.sweep_private_pending($1, $2, $3, $4)', [now, remindAfterSeconds, senderRemindAfterSeconds, limit]);
    return rows.map((r) => ({ paymentId: r.payment_id, action: r.action }));
  }

  async remind(paymentId: string, token: string, now: number): Promise<boolean> {
    const { rows } = await this.live.query('select bridge.remind_private_pending($1, $2, $3) as ok', [paymentId, token, now]);
    return rows[0]?.ok === true;
  }

  async processing(limit: number): Promise<Array<{ operationId: string; updatedAt: number; state: PendingState }>> {
    const { rows } = await this.live.query('select * from bridge.private_pending_processing($1)', [limit]);
    return rows.map((r) => ({ operationId: r.operation_id, updatedAt: Number(r.updated_at), state: r.state }));
  }

  async list(uid: string): Promise<PendingListItem[]> {
    const { rows } = await this.live.query('select bridge.private_pending_list($1) as v', [uid]);
    return rows[0]?.v ?? [];
  }
}
