import type { PoolClient } from 'pg';
import type { StarknetAccountRecord } from '@obiba/starknet-service';
import type { StarknetBackendService } from '../starknet.service';

function receives(account: StarknetAccountRecord): boolean {
  return account.status === 'ACTIVE' && !account.frozen && (account.starkPublicKey !== '0x0' || (account.gatewayAdmitted && account.canReceive));
}

export async function personalDepositAccount(starknet: StarknetBackendService, uid: string, client: PoolClient): Promise<StarknetAccountRecord | null> {
  if (!starknet.enabled || !starknet.store) return null;
  const accounts = await starknet.store.listAccountsByOwner(uid, 'PERSONAL', client);
  return accounts.find((account) => !account.businessId && receives(account)) ?? null;
}
