import type { PoolClient } from 'pg';
import { appError } from '../errors';

export const TREASURY_DESTINATION = 'TREASURY';

export async function treasuryMessage(c: PoolClient, uid: string, businessId: string): Promise<string> {
  const allowed = (await c.query<{ ok: boolean }>("select ops.business_can($1, $2, 'treasury.manage') as ok", [businessId, uid])).rows[0]?.ok === true;
  if (!allowed) throw appError('FORBIDDEN', 'businessId');
  const found = (await c.query<{ chain_id: string; state: string }>('select chain_id, state from ops.near_treasury_view($1, $2)', [businessId, uid])).rows[0];
  if (found?.state !== 'ACTIVE') throw appError('SERVICE_PAUSED');
  return `business:${found.chain_id}`;
}
