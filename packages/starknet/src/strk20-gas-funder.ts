import type { Pool } from 'pg';
import { splitU256, unpackU256 } from './assets';
import type { RelayerSubmitter } from './rpc';
import { Strk20FeeSponsor, type Strk20SponsorLimits } from './strk20-sponsor';
import type { StarknetTxReceipt } from './types';

export type Strk20GasRequest = { accountId: string; operationId: string | null; address: string; requiredFri: bigint };

type FunderChain = {
  callContract(address: string, entrypoint: string, calldata: string[]): Promise<string[]>;
  getTransactionReceipt(transactionHash: string): Promise<StarknetTxReceipt | null>;
};

export class Strk20GasFunder {
  private readonly sponsor: Strk20FeeSponsor;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Pool,
    private readonly chain: FunderChain,
    private readonly submitter: RelayerSubmitter,
    private readonly sponsorAddress: string,
    private readonly token: string,
    limits: Strk20SponsorLimits,
    private readonly waitMs = 60_000,
    private readonly pollMs = 1_500,
  ) {
    this.sponsor = new Strk20FeeSponsor(db, limits);
  }

  async canFund(accountId: string, address: string, requiredFri: bigint): Promise<boolean> {
    const [held, available] = await Promise.all([this.balance(address), this.balance(this.sponsorAddress)]);
    return held >= requiredFri || this.sponsor.covers(accountId, requiredFri - held, available);
  }

  ensure(request: Strk20GasRequest): Promise<number | null> {
    const run = this.queue.then(() => this.fund(request), () => this.fund(request));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async balance(address: string): Promise<bigint> {
    const words = await this.chain.callContract(this.token, 'balance_of', [address]);
    if (words.length !== 2) throw new Error('STRK20 gas balance unavailable');
    return unpackU256(words, 0);
  }

  private async settled(id: string, transactionHash: string): Promise<{ blockNumber: number; succeeded: boolean } | null> {
    const receipt = await this.chain.getTransactionReceipt(transactionHash).catch(() => null);
    if (!receipt || receipt.blockNumber === null || !receipt.executionStatus) return null;
    const succeeded = receipt.executionStatus === 'SUCCEEDED';
    await this.sponsor.settle(id, succeeded);
    return { blockNumber: receipt.blockNumber, succeeded };
  }

  private async waitFor(id: string, transactionHash: string): Promise<number | null> {
    const deadline = Date.now() + this.waitMs;
    for (;;) {
      const outcome = await this.settled(id, transactionHash);
      if (outcome !== null) return outcome.succeeded ? outcome.blockNumber : null;
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, this.pollMs));
    }
  }

  private async resume(accountId: string): Promise<number | null> {
    const { rows } = await this.db.query<{ id: string; transaction_hash: string }>(
      `select id, transaction_hash from starknet.strk20_fee_sponsorships
       where account_id = $1 and state = 'SUBMITTED'`, [accountId],
    );
    let resumed: number | null = null;
    for (const row of rows) resumed = await this.waitFor(row.id, row.transaction_hash) ?? resumed;
    return resumed;
  }

  private async fund({ accountId, operationId, address, requiredFri }: Strk20GasRequest): Promise<number | null> {
    if (await this.balance(address) >= requiredFri) return null;
    const resumed = await this.resume(accountId);
    const [accountBalanceFri, sponsorBalanceFri] = await Promise.all([this.balance(address), this.balance(this.sponsorAddress)]);
    const plan = await this.sponsor.plan({ accountId, operationId, requiredFri, accountBalanceFri, sponsorBalanceFri });
    if (!plan) return resumed;
    let transactionHash: string;
    try {
      ({ txHash: transactionHash } = await this.submitter.submit({
        actorAddress: address, opId: operationId ?? plan.id, outsideNonce: null,
        calls: [{ contractAddress: this.token, entrypoint: 'transfer', calldata: [address, ...splitU256(plan.unitsFri)] }],
      }));
    } catch (error) {
      await this.sponsor.abandon(plan.id);
      throw error;
    }
    await this.sponsor.recordSubmission(plan.id, transactionHash);
    return this.waitFor(plan.id, transactionHash);
  }
}
