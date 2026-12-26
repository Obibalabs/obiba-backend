import type { Logger } from 'pino';
import type { Pool } from 'pg';
import { withTx } from '@obiba/db';
import {
  OneClickClient,
  OneClickError,
  quoteExactPayrollRoute,
  type DestinationAsset,
} from '@obiba/intents';

interface DueQuoteRow {
  withdrawal_id: string;
  destination: string;
  amount: string;
  max_fee_units: string;
  network: string;
  target: {
    network?: string;
    recipient?: string;
    exactSalaryUnits?: string;
    maxFeeUnits?: string;
    symbol?: string;
    decimals?: number;
  } | null;
}

export interface PayrollIntentsQuoterOptions {
  originAsset: string;
  quotePublicKey?: string;
  appFeeBps?: number;
  appFeeRecipient?: string;
  destinations: () => Promise<DestinationAsset[]>;
  paused: () => Promise<boolean>;
}

export class PayrollIntentsQuoter {
  constructor(
    private readonly pool: Pool,
    private readonly oneclick: OneClickClient,
    private readonly log: Logger,
    private readonly opts: PayrollIntentsQuoterOptions,
  ) {}

  async run(): Promise<{ quoted: number; failed: number; deferred: number }> {
    const stats = { quoted: 0, failed: 0, deferred: 0 };
    if (await this.opts.paused()) return stats;

    const due = (await this.pool.query<DueQuoteRow>('select * from ops.payroll_intents_quotes_due(20)')).rows;
    if (!due.length) return stats;

    const funder = (
      await this.pool.query<{ account: string; route_asset: string | null }>(
        'select account, route_asset from ops.stellar_funder_status where id = 1',
      )
    ).rows[0];
    if (!funder?.account || !funder.route_asset) {
      stats.deferred = due.length;
      return stats;
    }

    let catalog: DestinationAsset[];
    try {
      catalog = await this.opts.destinations();
    } catch {
      stats.deferred = due.length;
      return stats;
    }

    for (const row of due) {
      const targetNet = (row.target?.network ?? row.network).toLowerCase();
      const recipient = row.target?.recipient ?? row.destination;
      const salaryUnits6 = BigInt(row.target?.exactSalaryUnits ?? row.amount);
      const maxFeeUnits6 = BigInt(row.target?.maxFeeUnits ?? row.max_fee_units ?? '0');

      const dest = catalog.find(
        (d) =>
          d.network.toLowerCase() === targetNet &&
          (d.symbol ?? d.key.split('_')[0] ?? '').toUpperCase() === 'USDC',
      );
      if (!dest) {
        await this.fail(row.withdrawal_id, 'route_unavailable');
        stats.failed += 1;
        continue;
      }

      try {
        const quoted = await quoteExactPayrollRoute({
          oneclick: this.oneclick,
          originAsset: this.opts.originAsset,
          destination: dest,
          funderStellarAccount: funder.account,
          recipientAddress: recipient,
          salaryUnits6,
          maxFeeUnits6,
          quotePublicKey: this.opts.quotePublicKey,
          appFeeBps: this.opts.appFeeBps,
          appFeeRecipient: this.opts.appFeeRecipient,
        });
        const targetJson = {
          key: dest.key,
          symbol: dest.symbol ?? 'USDC',
          network: dest.network,
          networkName: dest.networkName ?? dest.network,
          token: dest.tokenAddress ?? null,
          issuer: dest.issuer ?? null,
          native: dest.native === true,
          confirmations: dest.confirmations ?? 1,
          recipient,
          exactSalaryUnits: salaryUnits6.toString(),
          maxFeeUnits: maxFeeUnits6.toString(),
          feeUnits: quoted.feeUnits6.toString(),
          amountOut: quoted.expectedOutUnits,
          minAmountOut: quoted.minOutUnits,
          decimals: dest.decimals,
          deadline: quoted.deadline,
        };
        const attached = await this.pool.query<{ s: string }>(
          'select ops.attach_payroll_intents_quote($1, $2, $3, $4, $5::jsonb) as s',
          [row.withdrawal_id, quoted.depositAddress, quoted.depositMemo, quoted.inputUnits6.toString(), JSON.stringify(targetJson)],
        );
        const status = attached.rows[0]?.s;
        if (status === 'OK') {
          stats.quoted += 1;
        } else if (status === 'FEE_EXCEEDED') {
          await this.fail(row.withdrawal_id, 'fee_exceeded');
          stats.failed += 1;
        } else {
          stats.deferred += 1;
        }
      } catch (err) {
        if (err instanceof OneClickError) {
          if (err.code === 'ONECLICK_UNAVAILABLE') {
            stats.deferred += 1;
            continue;
          }
          const reason =
            err.code === 'AMOUNT_BELOW_MINIMUM'
              ? 'below_minimum'
              : err.code === 'RECIPIENT_INVALID'
                ? 'invalid_destination'
                : 'route_unavailable';
          await this.fail(row.withdrawal_id, reason);
          stats.failed += 1;
          continue;
        }
        this.log.warn({ withdrawalId: row.withdrawal_id, err: (err as Error).message.slice(0, 120) }, 'payroll intents quote failed');
        stats.deferred += 1;
      }
    }

    return stats;
  }

  private async fail(withdrawalId: string, reason: string): Promise<void> {
    await withTx(this.pool, (c) => c.query('select ops.fail_stellar_withdrawal($1, $2)', [withdrawalId, reason]));
  }
}
