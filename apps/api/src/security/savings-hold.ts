import type { PoolClient } from 'pg';
import { appError } from '../errors';

export async function savingsSpendingHeld(c: PoolClient, accountId: string): Promise<boolean> {
  const { rows } = await c.query<{ held: boolean }>('select starknet.savings_spending_held($1) as held', [accountId]);
  return rows[0]?.held === true;
}

export async function requireSavingsSpending(c: PoolClient, accountId: string): Promise<void> {
  if (await savingsSpendingHeld(c, accountId)) throw appError('FORBIDDEN', 'new_passkey_hold');
}
