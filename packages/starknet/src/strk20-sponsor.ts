import type { Pool } from 'pg';
import { strk20Felt } from './strk20-invoke';

export type Strk20SponsorLimits = {
  perOperationFri: bigint;
  perAccountDailyFri: bigint;
  totalDailyFri: bigint;
  reserveFri: bigint;
};

export type Strk20SponsorPlan = { id: string; accountId: string; unitsFri: bigint };

const u128 = 1n << 128n;

export class Strk20FeeSponsor {
  constructor(private readonly db: Pool, private readonly limits: Strk20SponsorLimits) {
    const { perOperationFri, perAccountDailyFri, totalDailyFri, reserveFri } = limits;
    if (perOperationFri <= 0n || perOperationFri >= u128 || perAccountDailyFri < perOperationFri ||
        totalDailyFri < perAccountDailyFri || reserveFri < 0n || reserveFri >= u128) {
      throw new Error('Invalid STRK20 sponsorship limits');
    }
  }

  private async spent(accountId: string) {
    const [row] = (await this.db.query<{ account_fri: string; total_fri: string }>(
      `select coalesce(sum(units_fri) filter (where account_id = $1), 0)::text as account_fri,
              coalesce(sum(units_fri), 0)::text as total_fri
       from starknet.strk20_fee_sponsorships
       where state <> 'FAILED' and created_at >= now() - interval '24 hours'`,
      [accountId],
    )).rows;
    return { account: BigInt(row?.account_fri ?? '0'), total: BigInt(row?.total_fri ?? '0') };
  }

  async covers(accountId: string, shortfall: bigint, sponsorBalanceFri: bigint): Promise<boolean> {
    if (shortfall > this.limits.perOperationFri || sponsorBalanceFri < shortfall + this.limits.reserveFri) return false;
    const spent = await this.spent(accountId);
    return spent.account + shortfall <= this.limits.perAccountDailyFri && spent.total + shortfall <= this.limits.totalDailyFri;
  }

  async plan(input: {
    accountId: string;
    operationId: string | null;
    requiredFri: bigint;
    accountBalanceFri: bigint;
    sponsorBalanceFri: bigint;
  }): Promise<Strk20SponsorPlan | null> {
    const { accountId, operationId, requiredFri, accountBalanceFri, sponsorBalanceFri } = input;
    if (requiredFri <= 0n || requiredFri >= u128 || accountBalanceFri < 0n || sponsorBalanceFri < 0n) {
      throw new Error('Invalid STRK20 sponsorship request');
    }
    const shortfall = requiredFri - accountBalanceFri;
    if (shortfall <= 0n) return null;
    if (!(await this.covers(accountId, shortfall, sponsorBalanceFri))) return null;
    const [row] = (await this.db.query<{ id: string }>(
      `insert into starknet.strk20_fee_sponsorships(account_id, operation_id, units_fri)
       select $1, $2, $3
       where not exists (
         select 1 from starknet.strk20_fee_sponsorships s
         where s.account_id = $1 and s.state in ('PLANNED', 'SUBMITTED'))
       returning id`,
      [accountId, operationId, shortfall.toString()],
    )).rows;
    return row ? { id: row.id, accountId, unitsFri: shortfall } : null;
  }

  async recordSubmission(id: string, transactionHash: string) {
    const { rowCount } = await this.db.query(
      `update starknet.strk20_fee_sponsorships set state = 'SUBMITTED', transaction_hash = $2, updated_at = now()
       where id = $1 and state = 'PLANNED'`,
      [id, strk20Felt(transactionHash)],
    );
    if (!rowCount) throw new Error('STRK20 sponsorship unavailable');
  }

  async settle(id: string, succeeded: boolean) {
    await this.db.query(
      `update starknet.strk20_fee_sponsorships set state = case when $2 then 'SETTLED' else 'FAILED' end,
         transaction_hash = case when $2 then transaction_hash end, updated_at = now()
       where id = $1 and state = 'SUBMITTED'`,
      [id, succeeded],
    );
  }

  async abandon(id: string) {
    await this.db.query(
      `update starknet.strk20_fee_sponsorships set state = 'FAILED', transaction_hash = null, updated_at = now()
       where id = $1 and state = 'PLANNED'`,
      [id],
    );
  }
}
