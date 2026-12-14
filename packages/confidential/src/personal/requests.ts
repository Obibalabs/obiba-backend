import type { Pool } from 'pg';

export interface RequestTerms {
  requesterUid: string;
  units: string;
}

export interface RequestClaim extends RequestTerms {
  requestId: string;
  payerUid: string;
  operationId: string;
  commitment: string;
}

export interface RequestLedger {
  terms(requestId: string, payerUid: string): Promise<RequestTerms | null>;
  begin(claim: RequestClaim): Promise<boolean>;
  fail(operationId: string): Promise<boolean>;
  settle(operationId: string): Promise<boolean>;
}

export class PgRequestLedger implements RequestLedger {
  constructor(private readonly live: Pool) {}

  async terms(requestId: string, payerUid: string): Promise<RequestTerms | null> {
    const { rows } = await this.live.query('select requester_uid, amount from bridge.private_request_terms($1, $2)', [requestId, payerUid]);
    return rows[0] ? { requesterUid: rows[0].requester_uid, units: rows[0].amount } : null;
  }

  async begin(c: RequestClaim): Promise<boolean> {
    const { rows } = await this.live.query('select bridge.begin_private_request_payment($1, $2, $3, $4, $5, $6) as ok',
      [c.requestId, c.payerUid, c.operationId, c.requesterUid, c.units, c.commitment]);
    return rows[0]?.ok === true;
  }

  async fail(operationId: string): Promise<boolean> {
    const { rows } = await this.live.query('select bridge.fail_private_request_payment($1) as ok', [operationId]);
    return rows[0]?.ok === true;
  }

  async settle(operationId: string): Promise<boolean> {
    const { rows } = await this.live.query('select bridge.settle_private_request_payment($1) as ok', [operationId]);
    return rows[0]?.ok === true;
  }
}
