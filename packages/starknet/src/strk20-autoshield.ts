import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { CIRCLE_SEPOLIA_USDC } from './assets';

export type Strk20AutoShieldRow = {
  deposit_id: string;
  account_id: string;
  owner_uid: string;
  amount_units: string;
  request_key: string;
  max_gas_fee: string;
  max_pool_fee: string;
};

type Preparer = (intent: {
  uid: string; accountId: string; requestKey: string; direction: 'SHIELD';
  amountUnits: bigint; maxGasFee: bigint; maxPoolFee: bigint;
}) => Promise<{ operationId: string }>;

const u128 = 1n << 128n;

export class Strk20AutoShield {
  constructor(private readonly db: Pool, private readonly batchSize = 10) {}

  async enqueue() {
    const { rowCount } = await this.db.query(
      `insert into starknet.strk20_autoshield_queue(deposit_id, account_id, amount_units, request_key)
       select d.id, d.account_id, d.amount_units, gen_random_uuid()
       from starknet.deposit_tracking d
       join starknet.accounts a on a.id = d.account_id and a.account_class = 'PERSONAL'
         and a.status = 'ACTIVE' and not a.frozen and a.passkey_enabled and a.asset_contract = $1
       join starknet.strk20_savings_settings s on s.account_id = a.id and s.auto_shield
         and s.authorized_at is not null and s.authorized_until > now()
       join identity.passkeys k on k.id = s.authorized_passkey_id and k.uid = a.owner_uid and k.status = 'active'
       where d.mode = 'PUBLIC_ONLY' and d.destination = 'SAVINGS' and d.status = 'COMPLETED' and d.completed_at is not null
         and d.amount_units >= s.min_units and d.amount_units <= s.max_units
       on conflict (deposit_id) do nothing`,
      ['0x' + BigInt(CIRCLE_SEPOLIA_USDC.address).toString(16)],
    );
    return rowCount ?? 0;
  }

  async claim() {
    const { rows } = await this.db.query<Strk20AutoShieldRow>(
      `with candidates as (
         select q.deposit_id, q.account_id, q.updated_at from starknet.strk20_autoshield_queue q
         join starknet.strk20_savings_settings s on s.account_id = q.account_id and s.auto_shield
           and s.authorized_until > now()
         where q.state = 'PENDING' and q.attempts < 10
           and not exists (
             select 1 from starknet.strk20_operations o
             where o.account_id = q.account_id and o.state in ('PREPARED', 'SUBMISSION_UNKNOWN', 'SUBMITTED'))
           and q.amount_units + coalesce((
             select sum(o.amount_units) from starknet.strk20_operations o
             where o.account_id = q.account_id and o.direction = 'SHIELD'
               and o.state in ('PREPARED', 'SUBMISSION_UNKNOWN', 'SUBMITTED', 'RECONCILED')
               and o.created_at >= date_trunc('day', now())), 0) <= s.daily_units_cap
         order by q.updated_at, q.deposit_id limit $1 for update skip locked
       ), claimed as (
         select distinct on (account_id) deposit_id from candidates order by account_id, updated_at, deposit_id
       )
       update starknet.strk20_autoshield_queue q set attempts = q.attempts + 1, updated_at = now()
       from claimed where q.deposit_id = claimed.deposit_id
       returning q.deposit_id, q.account_id, q.amount_units, q.request_key,
         (select a.owner_uid from starknet.accounts a where a.id = q.account_id) as owner_uid,
         (select s.max_gas_fee::text from starknet.strk20_savings_settings s where s.account_id = q.account_id) as max_gas_fee,
         (select s.max_pool_fee::text from starknet.strk20_savings_settings s where s.account_id = q.account_id) as max_pool_fee`,
      [this.batchSize],
    );
    return rows;
  }

  async skip(depositId: string, reason: string) {
    await this.db.query(
      `update starknet.strk20_autoshield_queue set state = 'SKIPPED', skip_reason = $2, updated_at = now()
       where deposit_id = $1 and state = 'PENDING'`,
      [depositId, reason],
    );
  }

  async attach(depositId: string, operationId: string) {
    const { rowCount } = await this.db.query(
      `update starknet.strk20_autoshield_queue set state = 'PREPARED', operation_id = $2, updated_at = now()
       where deposit_id = $1 and state = 'PENDING'`,
      [depositId, operationId],
    );
    if (!rowCount) throw new Error('STRK20 auto-shield unavailable');
  }

  async settle() {
    const { rowCount } = await this.db.query(
      `update starknet.strk20_autoshield_queue q set state = 'SETTLED', updated_at = now()
       from starknet.strk20_operations o
       where o.id = q.operation_id and q.state = 'PREPARED' and o.state = 'RECONCILED'`,
    );
    return rowCount ?? 0;
  }

  async release() {
    const { rowCount } = await this.db.query(
      `update starknet.strk20_autoshield_queue q set state = 'PENDING', operation_id = null, updated_at = now()
       from starknet.strk20_operations o
       where o.id = q.operation_id and q.state = 'PREPARED'
         and o.state in ('EXPIRED', 'REVERTED', 'SUPERSEDED')`,
    );
    return rowCount ?? 0;
  }

  async run(prepare: Preparer) {
    const enqueued = await this.enqueue();
    await this.settle();
    await this.release();
    const claimed = await this.claim();
    let prepared = 0;
    let skipped = 0;
    for (const row of claimed) {
      const amount = BigInt(row.amount_units);
      if (amount <= 0n || amount >= u128 || !row.owner_uid || row.max_gas_fee === null || row.max_pool_fee === null) {
        await this.skip(row.deposit_id, 'SETTINGS_UNAVAILABLE');
        skipped++;
        continue;
      }
      try {
        const { operationId } = await prepare({
          uid: row.owner_uid,
          accountId: row.account_id,
          requestKey: row.request_key || randomUUID(),
          direction: 'SHIELD',
          amountUnits: amount,
          maxGasFee: BigInt(row.max_gas_fee),
          maxPoolFee: BigInt(row.max_pool_fee),
        });
        await this.attach(row.deposit_id, operationId);
        prepared++;
      } catch {
        skipped++;
      }
    }
    return { enqueued, prepared, skipped };
  }
}
