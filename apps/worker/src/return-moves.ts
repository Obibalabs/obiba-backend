import type { Logger } from 'pino';
import type { Pool } from 'pg';
import { BURN_EVENT, attestedReturn, burnedFor, renewAttestation, returnCalls, type AttestedReturn, type Fetch, type ReturnNetwork, type ReturnTransfer } from '@obiba/intents';
import { type RelayerSubmitter, type RpcStarknetClient } from '@obiba/starknet-service';
import type { SignedStep } from './consolidation-chain';
import { submissionRefused } from './starknet-withdrawals';
import type { Sent, TxStatus } from './stellar-withdrawals';

type Step = 'START' | 'APPROVE' | 'BURN' | 'ATTEST' | 'MINT';

interface Row {
  id: string;
  withdrawal_id: string;
  units: string;
  fee_units: string;
  step: Step;
  pending: { hash: string; envelope?: string; validUntil?: number; at?: number; block?: number } | null;
  evidence: Record<string, string>;
  stepped_at: Date;
  destination: string;
  delivered_by_move: boolean;
}

export interface ReturnDestination {
  readonly account: string;
  native(): Promise<bigint>;
  trusts(account: string): Promise<boolean>;
  trust(): Promise<SignedStep>;
  claimed(nonce: string): Promise<boolean>;
  claim(message: string, attestation: string): Promise<SignedStep>;
  send(envelope: string): Promise<Sent>;
  status(hash: string): Promise<TxStatus>;
}

export interface ReturnMoveOptions {
  net: ReturnNetwork;
  sender: string;
  wholeAmount: boolean;
  starknet: Pick<RpcStarknetClient, 'getTransactionReceipt' | 'getEvents' | 'getBlockNumber'>;
  submitter: Pick<RelayerSubmitter, 'submit'>;
  feeBps: () => Promise<number | null>;
  paused: () => Promise<boolean>;
  fetchImpl?: Fetch;
  now?: () => number;
  giveUpSeconds?: number;
}

const NATIVE_FLOOR = 50_000_000n;
const GRACE_SECONDS = 15;
const UNKNOWN_SECONDS = 900;
const FEE_SECONDS = 60;
const RENEW_MS = 3_600_000;
const CLAIM = 'claim';

export class ReturnMoves {
  private fee: { bps: number; at: number } | null = null;
  private readonly renewed = new Map<string, number>();

  constructor(
    private readonly pool: Pool,
    private readonly destination: ReturnDestination,
    private readonly log: Logger,
    private readonly opts: ReturnMoveOptions,
  ) {}

  async run(): Promise<number> {
    const paused = await this.opts.paused();
    if (!paused) await this.announce();
    const { rows } = await this.pool.query<Row>('select * from ops.return_moves_due(20)');
    let moved = 0;
    let signing = false;
    for (const row of rows) {
      const signs = row.step === 'APPROVE' || row.step === 'MINT';
      if (signs && signing) continue;
      signing ||= signs;
      try {
        if (await this.step(row, paused)) moved += 1;
      } catch (err) {
        this.log.warn({ moveId: row.id, step: row.step, err: (err as Error).message.slice(0, 120) }, 'return move step deferred');
        await this.giveUp(row);
      }
    }
    return moved;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private async announce(): Promise<void> {
    try {
      if (!this.fee || this.now() - this.fee.at > FEE_SECONDS * 1000) {
        const bps = await this.opts.feeBps();
        this.fee = bps === null ? null : { bps, at: this.now() };
      }
      if (!this.fee || (await this.destination.native()) < NATIVE_FLOOR) return;
      await this.pool.query('select ops.record_return_move_status($1, $2, $3, $4, $5)', [
        this.opts.net.sourceNetwork, this.opts.net.destinationNetwork, this.opts.sender, this.fee.bps, this.opts.wholeAmount,
      ]);
    } catch (err) {
      this.log.warn({ err: (err as Error).message.slice(0, 120) }, 'return move check failed');
    }
  }

  private transfer(row: Row): ReturnTransfer {
    const maxFee = BigInt(row.fee_units);
    return { id: row.id, burned: BigInt(row.units) + maxFee, maxFee, sender: this.opts.sender, recipient: this.destination.account };
  }

  private async advance(row: Row, next: Step, pending: object | null = null, evidence: Record<string, string> = {}): Promise<boolean> {
    const { rows } = await this.pool.query<{ ok: boolean }>('select ops.advance_consolidation($1, $2, $3, $4, $5::jsonb, $6::jsonb) as ok', [
      row.id, row.step, row.pending?.hash ?? null, next, pending ? JSON.stringify(pending) : null, JSON.stringify(evidence),
    ]);
    return rows[0]?.ok === true;
  }

  private async stop(row: Row, reason: string, review: boolean): Promise<boolean> {
    const { rows } = await this.pool.query<{ s: string }>('select ops.stop_consolidation($1, $2, $3) as s', [row.id, reason, review]);
    if (rows[0]?.s !== 'OK') return false;
    this.log.error({ moveId: row.id, step: row.step, reason, review }, 'return move stopped');
    return true;
  }

  private async giveUp(row: Row): Promise<void> {
    if (row.pending || row.step === 'ATTEST' || row.step === 'MINT') return;
    if (this.now() - new Date(row.stepped_at).getTime() < (this.opts.giveUpSeconds ?? 600) * 1000) return;
    await this.stop(row, 'route_unavailable', false);
  }

  private async step(row: Row, paused: boolean): Promise<boolean> {
    switch (row.step) {
      case 'START':
        if (paused) return false;
        if (row.delivered_by_move && !(await this.destination.trusts(row.destination))) return this.stop(row, 'no_trustline', false);
        return this.advance(row, 'APPROVE');
      case 'APPROVE':
        if (row.pending) return this.follow(row, () => this.advance(row, 'BURN'));
        if (await this.destination.trusts(this.destination.account)) return this.advance(row, 'BURN');
        return !paused && this.submit(row, await this.destination.trust());
      case 'BURN':
        return row.pending ? this.followBurn(row) : !paused && this.burn(row);
      case 'ATTEST': {
        const attested = await this.attested(row);
        return attested !== null && this.advance(row, 'MINT', null, { fee: attested.fee.toString() });
      }
      case 'MINT':
        return this.mint(row);
    }
  }

  private async submit(row: Row, signed: SignedStep): Promise<boolean> {
    if (!(await this.advance(row, row.step, signed))) return false;
    await this.destination.send(signed.envelope);
    return true;
  }

  private async follow(row: Row, done: () => Promise<boolean>): Promise<boolean> {
    const pending = row.pending!;
    const status = await this.destination.status(pending.hash);
    if (status.state === 'success') return done();
    if (status.state === 'failed' || status.closeTime > (pending.validUntil ?? 0) + GRACE_SECONDS) return this.advance(row, row.step);
    await this.destination.send(pending.envelope!);
    return false;
  }

  private async burn(row: Row): Promise<boolean> {
    const calls = returnCalls(this.opts.net, this.transfer(row));
    const claim = { hash: CLAIM, at: this.now(), block: await this.opts.starknet.getBlockNumber() };
    if (!(await this.advance(row, 'BURN', claim))) return false;
    const claimed = { ...row, pending: claim };
    let txHash: string;
    try {
      ({ txHash } = await this.opts.submitter.submit({ actorAddress: this.opts.sender, opId: row.id, outsideNonce: null, calls }));
    } catch (err) {
      if (submissionRefused(err)) {
        await this.advance(claimed, 'BURN');
        await this.giveUp(row);
      }
      throw err;
    }
    return this.advance(claimed, 'BURN', { ...claim, hash: txHash.toLowerCase() });
  }

  private async followBurn(row: Row): Promise<boolean> {
    const pending = row.pending!;
    if (pending.hash !== CLAIM) {
      const receipt = await this.opts.starknet.getTransactionReceipt(pending.hash);
      if (receipt?.executionStatus === 'REVERTED') return this.advance(row, 'BURN');
      if (receipt && receipt.blockNumber !== null) return this.advance(row, 'ATTEST', null, { burnTx: pending.hash });
    }
    if (this.now() - (pending.at ?? 0) < 30_000) return false;
    const transfer = this.transfer(row);
    const events = await this.opts.starknet.getEvents({
      address: this.opts.net.tokenMessenger, fromBlock: pending.block!, toBlock: 'latest', keys: [[BURN_EVENT]],
    });
    const found = events.find((event) => burnedFor(this.opts.net, transfer, event.data));
    if (found) return this.advance(row, 'ATTEST', null, { burnTx: found.transactionHash });
    if (this.now() - (pending.at ?? 0) < UNKNOWN_SECONDS * 1000) return false;
    return this.stop(row, 'outcome_unknown', true);
  }

  private attested(row: Row): Promise<AttestedReturn | null> {
    return attestedReturn(this.opts.net, row.evidence.burnTx!, this.transfer(row), this.opts.fetchImpl);
  }

  private async mint(row: Row): Promise<boolean> {
    if (row.pending) return this.follow(row, () => this.settle(row, row.pending!.hash));
    const attested = await this.attested(row);
    if (!attested) return false;
    if (await this.destination.claimed(attested.nonce)) return this.settle(row, null);
    let signed: SignedStep;
    try {
      signed = await this.destination.claim(attested.message, attested.attestation);
    } catch (err) {
      await this.renew(row, attested.nonce);
      throw err;
    }
    return this.submit(row, signed);
  }

  private async renew(row: Row, nonce: string): Promise<void> {
    if (this.now() - new Date(row.stepped_at).getTime() < RENEW_MS || this.now() - (this.renewed.get(row.id) ?? 0) < RENEW_MS) return;
    this.renewed.set(row.id, this.now());
    const asked = await renewAttestation(this.opts.net, nonce, this.opts.fetchImpl).catch(() => false);
    this.log.warn({ moveId: row.id, asked }, 'return move approval renewed');
  }

  private async settle(row: Row, txHash: string | null): Promise<boolean> {
    const { rows } = await this.pool.query<{ s: string }>('select ops.settle_consolidation($1, $2) as s', [row.id, txHash]);
    if (rows[0]?.s === 'OK') return true;
    this.log.error({ moveId: row.id, result: rows[0]?.s ?? 'UNKNOWN' }, 'return move settlement rejected');
    return false;
  }
}
