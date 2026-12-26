import type { Pool } from 'pg';
import { strk20Felt } from './strk20-invoke';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STALE_MINUTES = 10;

export type Strk20RegistrationAccount = { id: string; address: string; uid: string };

export class Strk20Registrations {
  constructor(private readonly db: Pool) {}

  async open(accountId: string, uid: string): Promise<{ id: string; account: Strk20RegistrationAccount }> {
    if (!uuid.test(accountId) || !uid) throw new Error('STRK20 registration unavailable');
    await this.db.query(
      `update starknet.strk20_registrations set state = 'FAILED', updated_at = now()
        where account_id = $1 and state = 'PREPARED' and created_at < now() - make_interval(mins => $2)`, [accountId, STALE_MINUTES]);
    const { rows: [row] } = await this.db.query<{ id: string; address: string }>(
      `insert into starknet.strk20_registrations(account_id)
       select a.id from starknet.accounts a
        where a.id = $1 and a.owner_uid = $2 and a.account_class = 'PERSONAL' and a.status = 'ACTIVE' and not a.frozen
          and a.passkey_enabled and a.gateway_admitted
          and not exists (select 1 from starknet.strk20_operations o
                           where o.account_id = a.id and o.state in ('PREPARED', 'SUBMISSION_UNKNOWN', 'SUBMITTED'))
       on conflict (account_id) where state = 'PREPARED' do nothing
       returning id, (select b.smart_account_address from starknet.accounts b where b.id = account_id) as address`, [accountId, uid]);
    if (!row) throw new Error('STRK20 registration unavailable');
    return { id: row.id, account: { id: accountId, address: row.address, uid } };
  }

  async submitted(id: string, transactionHash: string): Promise<void> {
    const { rowCount } = await this.db.query(
      `update starknet.strk20_registrations set state = 'SUBMITTED', transaction_hash = $2, updated_at = now()
        where id = $1 and state = 'PREPARED'`, [id, strk20Felt(transactionHash)]);
    if (!rowCount) throw new Error('STRK20 registration unavailable');
  }

  async release(id: string): Promise<void> {
    await this.db.query(
      `update starknet.strk20_registrations set state = 'FAILED', updated_at = now() where id = $1 and state = 'PREPARED'`, [id]);
  }
}
