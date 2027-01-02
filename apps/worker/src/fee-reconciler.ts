import type { Pool } from 'pg';
import type { Logger } from 'pino';

export interface FeeView {
  view(contract: string, method: string, args: Record<string, unknown>): Promise<unknown>;
}

interface Recorded {
  rail: 'INTENTS' | 'CONTRACT';
  asset: string;
  holder: string | null;
  units: string;
  charges: string;
}

interface Last {
  balance_units: string;
  collected_units: string;
  state: string;
}

const UNITS = /^\d{1,39}$/;

export class FeeReconciler {
  constructor(
    private readonly pool: Pool,
    private readonly chain: FeeView,
    private readonly cfg: { intents: string; payContract: string },
    private readonly log: Logger,
  ) {}

  async run(): Promise<number> {
    const recorded = (
      await this.pool.query<Recorded>(
        `select rail, asset, recipient as holder, sum(fee_units)::text as units, count(*)::text as charges
           from ops.fee_charges where state = 'EARNED' and rail in ('INTENTS', 'CONTRACT') group by 1, 2, 3`,
      )
    ).rows;
    let short = 0;
    for (const r of recorded) {
      const holder = r.rail === 'CONTRACT' ? this.cfg.payContract : r.holder;
      if (!holder) continue;
      const balance = await this.balance(r, holder);
      if (balance === null) continue;
      const last = (
        await this.pool.query<Last>('select balance_units::text, collected_units::text, state from ops.fee_checks where rail = $1 and asset = $2 and holder = $3 order by check_id desc limit 1', [r.rail, r.asset, holder])
      ).rows[0];
      const before = last ? BigInt(last.balance_units) : 0n;
      const collected = (last ? BigInt(last.collected_units) : 0n) + (balance > before ? balance - before : 0n);
      const expected = BigInt(r.units);
      const slack = BigInt(r.charges);
      const state = collected + slack < expected ? 'SHORT' : collected > expected + slack ? 'OVER' : 'MATCHED';
      if (!last || last.state !== state || before !== balance || last.collected_units !== collected.toString()) {
        await this.pool.query('insert into ops.fee_checks(rail, asset, holder, balance_units, collected_units, recorded_units, state) values ($1, $2, $3, $4, $5, $6, $7)', [
          r.rail, r.asset, holder, balance.toString(), collected.toString(), expected.toString(), state,
        ]);
      }
      if (state === 'SHORT') {
        short++;
        if (last?.state === 'SHORT') {
          await this.pool.query("select ops.raise_security_alert($1, 'MEDIUM', 'Obiba fees are missing', 'Completed payments recorded more fees than the fee account received. Compare them on the Fees page.', 'fees', '{}')", [`fees:${r.rail}:${r.asset}:${expected}`]);
        }
      }
    }
    return short;
  }

  private async balance(r: Recorded, holder: string): Promise<bigint | null> {
    try {
      const v = r.rail === 'CONTRACT'
        ? await this.chain.view(this.cfg.payContract, 'get_accrued_fees', { token: r.asset })
        : await this.chain.view(this.cfg.intents, 'mt_balance_of', { account_id: holder, token_id: r.asset });
      return typeof v === 'string' && UNITS.test(v) ? BigInt(v) : null;
    } catch (err) {
      this.log.warn({ rail: r.rail, err: (err as Error).message }, 'fee balance could not be read');
      return null;
    }
  }
}
