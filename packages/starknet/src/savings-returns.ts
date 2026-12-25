import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { normalizeHex } from './assets';
import { networkDrawAuthorization, networkDrawPayload } from './draws';
import { deriveOnchainOpId, type StarknetPaymentOrchestrator } from './orchestrator';
import type { StarknetCallPayload, SupportedAsset } from './types';

export const SAVINGS_RETURN_WINDOW_SECONDS = 7 * 86_400;

export type SavingsReturnTerms = {
  chainId: string;
  asset: SupportedAsset;
  gatewayAddress: string;
  accountAddress: string;
  walletAddress: string;
  units: bigint;
  nonce: string;
  expires: number;
};

const requestKey = (nonce: string) => 'savings-return:' + normalizeHex(nonce);

export function newSavingsReturnNonce(): string {
  return normalizeHex('0x' + randomBytes(16).toString('hex'));
}

export function savingsReturnAuthorization(terms: SavingsReturnTerms) {
  const opId = deriveOnchainOpId(terms.accountAddress, requestKey(terms.nonce));
  return { opId, ...networkDrawAuthorization({
    chainId: terms.chainId, asset: terms.asset, gatewayAddress: terms.gatewayAddress, accountAddress: terms.accountAddress,
    custodyAddress: terms.walletAddress, opId, amountUnits: terms.units, nonce: terms.nonce, executeBefore: terms.expires,
  }) };
}

export function savingsReturnPayload(accountAddress: string, calldata: string[], signature: string[]): StarknetCallPayload {
  return networkDrawPayload({ accountAddress, calldata, signature });
}

export async function saveSavingsReturn(client: PoolClient, input: {
  accountId: string; uid: string; walletAddress: string; units: bigint; nonce: string; expires: number; payload: StarknetCallPayload; depositId?: string | null;
}): Promise<string> {
  const id = randomUUID();
  await client.query(
    `insert into starknet.savings_returns(id, account_id, owner_uid, wallet_address, units, outside_nonce, expires_at, call_payload, requested_for)
     values ($1, $2, $3, $4, $5, $6, to_timestamp($7), $8::jsonb, $9)`,
    [id, input.accountId, input.uid, normalizeHex(input.walletAddress), input.units.toString(), normalizeHex(input.nonce),
      input.expires, JSON.stringify(input.payload), input.depositId ?? null],
  );
  return id;
}

export async function noteSavingsAdd(client: PoolClient, input: { accountId: string; uid: string; walletAddress: string; units: bigint }): Promise<void> {
  await client.query(
    `insert into starknet.savings_add_intents(account_id, owner_uid, wallet_address, units) values ($1, $2, $3, $4)
     on conflict (account_id, wallet_address, units) do update set created_at = now()`,
    [input.accountId, input.uid, normalizeHex(input.walletAddress), input.units.toString()],
  );
}

export interface SettledSavingsAdd {
  ownerUid: string;
  accountId: string;
  depositId: string;
  amountUnits: string;
  txHash: string;
  outcome: 'ADDED' | 'RETURNED';
}

export class StarknetSavingsReturns {
  constructor(private readonly pool: Pool, private readonly orchestrator: Pick<StarknetPaymentOrchestrator, 'enqueueOperation'>,
    private readonly onSettled?: (settled: SettledSavingsAdd) => Promise<void>,
    private readonly onQueued?: (queued: { ownerUid: string; accountId: string }) => Promise<void>) {}

  async run(): Promise<{ sent: number; returned: number }> {
    await this.pool.query('select starknet.queue_due_savings_returns()');
    const queued = await this.send();
    for (const row of queued) await this.onQueued?.(row);
    const { rows } = await this.pool.query<{
      owner_uid: string; account_id: string; deposit_id: string; amount_units: string; tx_hash: string; outcome: 'ADDED' | 'RETURNED';
    }>('select * from starknet.settle_savings_returns()');
    for (const row of rows) {
      await this.onSettled?.({ ownerUid: row.owner_uid, accountId: row.account_id, depositId: row.deposit_id,
        amountUnits: row.amount_units, txHash: row.tx_hash, outcome: row.outcome });
    }
    return { sent: queued.length, returned: rows.filter((row) => row.outcome === 'RETURNED').length };
  }

  private async send(): Promise<Array<{ ownerUid: string; accountId: string }>> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      const { rows } = await client.query<{
        id: string; account_id: string; owner_uid: string; units: string; wallet_address: string; outside_nonce: string; call_payload: StarknetCallPayload;
      }>(
        `select id, account_id, owner_uid, units::text as units, wallet_address, outside_nonce, call_payload from starknet.savings_returns
         where state = 'QUEUED' and operation_id is null order by created_at limit 20 for update skip locked`,
      );
      for (const row of rows) {
        const { operation } = await this.orchestrator.enqueueOperation({
          accountId: row.account_id, operationType: 'PUBLIC_TRANSFER', idempotencyKey: requestKey(row.outside_nonce),
          publicAmountUnits: BigInt(row.units), destinationAddress: row.wallet_address, outsideNonce: row.outside_nonce,
          callPayload: [row.call_payload],
        }, client);
        await client.query('update starknet.savings_returns set operation_id = $2 where id = $1', [row.id, operation.id]);
      }
      await client.query('commit');
      return rows.map((row) => ({ ownerUid: row.owner_uid, accountId: row.account_id }));
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
