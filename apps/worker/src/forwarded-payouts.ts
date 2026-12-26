import type { Logger } from 'pino';
import type { Pool } from 'pg';
import { withTx } from '@obiba/db';
import {
  BURN_EVENT, attestedBurn, burnCalls, burnMatches, forwardFee, forwardFeeUnits, forwardLeg, renewAttestation,
  type BurnLeg, type Fetch, type ForwardDestination, type ForwardFee, type SettlementVerifiers,
} from '@obiba/intents';
import { type RelayerSubmitter, type RpcStarknetClient } from '@obiba/starknet-service';
import { submissionRefused } from './starknet-withdrawals';

interface Row {
  withdrawal_id: string;
  destination: string;
  network: string;
  amount: string;
  max_fee_units: string;
  state: 'QUEUED' | 'SIGNED' | 'SUBMITTED';
  tx_hash: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ForwardedPayoutOptions {
  environment: 'testnet' | 'mainnet';
  destinations: ForwardDestination[];
  usdc: string;
  sender: string;
  starknet: Pick<RpcStarknetClient, 'getTransactionReceipt' | 'getEvents' | 'getBlockNumber'>;
  submitter: Pick<RelayerSubmitter, 'submit'>;
  verifiers: Pick<SettlementVerifiers, 'networks' | 'verify'>;
  paused: () => Promise<boolean>;
  fetchImpl?: Fetch;
  now?: () => number;
}

const FEE_MS = 60_000;
const SEARCH_MS = 30_000;
const UNKNOWN_MS = 900_000;
const GIVE_UP_MS = 600_000;
const RENEW_MS = 3_600_000;
const STALLED_MS = 21_600_000;

export class ForwardedPayouts {
  private readonly fees = new Map<string, { fee: ForwardFee | null; at: number }>();
  private readonly renewed = new Map<string, number>();

  constructor(
    private readonly pool: Pool,
    private readonly log: Logger,
    private readonly opts: ForwardedPayoutOptions,
  ) {}

  async run(): Promise<number> {
    const paused = await this.opts.paused();
    if (!paused) await Promise.all(this.opts.destinations.map((d) => this.announce(d)));
    const { rows } = await this.pool.query<Row>('select * from ops.forwarded_payouts_due(20)');
    let moved = 0;
    for (const row of rows) {
      try {
        if (await this.step(row, paused)) moved += 1;
      } catch (err) {
        this.log.warn({ withdrawalId: row.withdrawal_id, state: row.state, err: (err as Error).message.slice(0, 120) }, 'forwarded payout deferred');
      }
    }
    return moved;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private async fee(destination: ForwardDestination): Promise<ForwardFee | null> {
    const known = this.fees.get(destination.network);
    if (known && this.now() - known.at <= FEE_MS) return known.fee;
    const fee = await forwardFee(this.opts.environment, destination, this.opts.fetchImpl).catch(() => null);
    this.fees.set(destination.network, { fee, at: this.now() });
    return fee;
  }

  private async announce(destination: ForwardDestination): Promise<void> {
    if (!this.opts.verifiers.networks().includes(destination.network)) return;
    const known = this.fees.get(destination.network);
    if (known && this.now() - known.at <= FEE_MS) return;
    const fee = await this.fee(destination);
    if (!fee) return;
    await this.pool.query('select ops.record_forward_status($1, $2, $3)', [destination.network, fee.bps, fee.units.toString()]).catch((err: Error) => {
      this.fees.delete(destination.network);
      this.log.warn({ network: destination.network, err: err.message.slice(0, 120) }, 'forwarding check failed');
    });
  }

  private leg(row: Row, destination: ForwardDestination): BurnLeg {
    return forwardLeg(this.opts.environment, this.opts.usdc, destination, {
      id: row.withdrawal_id, burned: BigInt(row.amount), maxFee: BigInt(row.max_fee_units), sender: this.opts.sender, recipient: row.destination,
    });
  }

  private async advance(row: Row, from: Row['state'], to: Row['state'], txHash: string | null = null): Promise<boolean> {
    const { rows } = await this.pool.query<{ ok: boolean }>('select ops.advance_forwarded_payout($1, $2, $3, $4) as ok', [row.withdrawal_id, from, to, txHash]);
    return rows[0]?.ok === true;
  }

  private async fail(row: Row, reason: string): Promise<boolean> {
    await withTx(this.pool, (c) => c.query('select ops.fail_stellar_withdrawal($1, $2)', [row.withdrawal_id, reason]));
    this.log.warn({ withdrawalId: row.withdrawal_id, reason }, 'forwarded payout returned');
    return true;
  }

  private async review(row: Row, reason: string): Promise<boolean> {
    await this.pool.query('select ops.review_stellar_withdrawal($1, $2)', [row.withdrawal_id, reason]);
    this.log.error({ withdrawalId: row.withdrawal_id, reason }, 'forwarded payout needs review');
    return true;
  }

  private async step(row: Row, paused: boolean): Promise<boolean> {
    const destination = this.opts.destinations.find((d) => d.network === row.network);
    if (!destination) return row.state === 'QUEUED' ? this.fail(row, 'route_unavailable') : this.review(row, 'route_unavailable');
    const leg = this.leg(row, destination);
    if (row.state === 'QUEUED') return !paused && this.send(row, destination, leg);
    if (row.state === 'SIGNED') return this.find(row, leg);
    return this.follow(row, destination, leg);
  }

  private async send(row: Row, destination: ForwardDestination, leg: BurnLeg): Promise<boolean> {
    const late = this.now() - row.created_at.getTime() > GIVE_UP_MS;
    const fee = await this.fee(destination);
    if (!fee || forwardFeeUnits({ bps: fee.bps, units: (fee.units * 10n) / 11n }, leg.burned - leg.maxFee) > leg.maxFee) {
      return late && this.fail(row, fee ? 'fee_exceeded' : 'route_unavailable');
    }
    if (!(await this.advance(row, 'QUEUED', 'SIGNED'))) return false;
    let txHash: string;
    try {
      ({ txHash } = await this.opts.submitter.submit({ actorAddress: this.opts.sender, opId: row.withdrawal_id, outsideNonce: null, calls: burnCalls(leg) }));
    } catch (err) {
      if (submissionRefused(err)) {
        if ((await this.advance(row, 'SIGNED', 'QUEUED')) && late) return this.fail(row, 'route_unavailable');
      }
      throw err;
    }
    return this.advance(row, 'SIGNED', 'SUBMITTED', txHash.toLowerCase());
  }

  private async find(row: Row, leg: BurnLeg): Promise<boolean> {
    const age = this.now() - row.updated_at.getTime();
    if (age < SEARCH_MS) return false;
    const head = await this.opts.starknet.getBlockNumber();
    const events = await this.opts.starknet.getEvents({
      address: leg.tokenMessenger, fromBlock: Math.max(0, head - Math.ceil(age / 1000) - 100), toBlock: 'latest', keys: [[BURN_EVENT]],
    });
    const found = events.find((event) => burnMatches(leg, event.data));
    if (found) return this.advance(row, 'SIGNED', 'SUBMITTED', found.transactionHash.toLowerCase());
    return age > UNKNOWN_MS && this.review(row, 'outcome_unknown');
  }

  private async follow(row: Row, destination: ForwardDestination, leg: BurnLeg): Promise<boolean> {
    const age = this.now() - row.updated_at.getTime();
    const attested = await attestedBurn(leg, row.tx_hash!, this.opts.fetchImpl);
    if (!attested) {
      const receipt = await this.opts.starknet.getTransactionReceipt(row.tx_hash!);
      if (receipt?.executionStatus === 'REVERTED') return this.advance(row, 'SUBMITTED', 'QUEUED', row.tx_hash);
      return age > STALLED_MS && this.review(row, receipt ? 'delivery_unverified' : 'outcome_unknown');
    }
    if (!attested.deliveryTx) {
      if (age > STALLED_MS) return this.review(row, 'delivery_unverified');
      if (age > RENEW_MS && this.now() - (this.renewed.get(row.withdrawal_id) ?? 0) > RENEW_MS) {
        this.renewed.set(row.withdrawal_id, this.now());
        await renewAttestation(leg, attested.nonce, this.opts.fetchImpl);
      }
      return false;
    }
    const evidence = await this.opts.verifiers.verify({
      hashes: [attested.deliveryTx], network: row.network, token: destination.usdc, issuer: null, symbol: 'USDC', native: false,
      recipient: row.destination, minAmount: leg.burned - leg.maxFee, confirmations: 1,
    });
    if (evidence.state === 'pending') return age > STALLED_MS && this.review(row, 'delivery_unverified');
    if (evidence.state !== 'verified') return this.review(row, 'delivery_unverified');
    const { rows } = await this.pool.query<{ s: string }>('select ops.complete_forwarded_payout($1, $2, $3, $4) as s', [
      row.withdrawal_id, row.tx_hash, attested.deliveryTx, evidence.amount.toString(),
    ]);
    this.renewed.delete(row.withdrawal_id);
    if (rows[0]?.s === 'OK') return true;
    this.log.error({ withdrawalId: row.withdrawal_id, result: rows[0]?.s ?? 'UNKNOWN' }, 'forwarded payout settlement rejected');
    return false;
  }
}
