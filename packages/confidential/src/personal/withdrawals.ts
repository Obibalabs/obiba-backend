import type { Pool } from 'pg';

export interface OpenWithdrawal {
  transferId: string;
  uid: string;
  relayOperationId: string;
  status: string;
  updatedAt: number;
}

export interface WithdrawalLedger {
  open(limit: number): Promise<OpenWithdrawal[]>;
  complete(transferId: string, txHash: string): Promise<string>;
  fail(transferId: string, reason: string, message?: string | null): Promise<string>;
}

export class PgWithdrawalLedger implements WithdrawalLedger {
  constructor(private readonly live: Pool) {}

  async open(limit: number): Promise<OpenWithdrawal[]> {
    const { rows } = await this.live.query<{
      transfer_id: string;
      uid: string;
      relay_operation_id: string;
      status: string;
      updated_at: string;
    }>('select * from bridge.open_confidential_withdrawals($1)', [limit]);
    return rows.map((r) => ({
      transferId: r.transfer_id,
      uid: r.uid,
      relayOperationId: r.relay_operation_id,
      status: r.status,
      updatedAt: Number(r.updated_at),
    }));
  }

  async complete(transferId: string, txHash: string): Promise<string> {
    const { rows } = await this.live.query<{ s: string }>('select bridge.complete_confidential_withdrawal($1, $2) as s', [transferId, txHash]);
    return rows[0]?.s ?? 'NOT_FOUND';
  }

  async fail(transferId: string, reason: string, message: string | null = null): Promise<string> {
    const { rows } = await this.live.query<{ s: string }>('select bridge.fail_confidential_withdrawal($1, $2, $3) as s', [transferId, reason, message]);
    return rows[0]?.s ?? 'NOT_FOUND';
  }
}
