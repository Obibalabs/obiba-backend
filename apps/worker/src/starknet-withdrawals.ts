import type { Logger } from 'pino';
import type { Pool } from 'pg';
import { withTx } from '@obiba/db';
import { publishUserEvents, type EventPublisher } from '@obiba/domain';
import { normalizeStarknetAddress } from '@obiba/intents';
import {
  CIRCLE_SEPOLIA_USDC,
  RpcStarknetClient,
  type RelayerSubmitter,
} from '@obiba/starknet-service';

const STRK_TOKEN_ADDRESS = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';

export interface StarknetWithdrawalChain {
  readonly funderAddress: string;
  readonly usdcContract: string;
  readonly network: 'starknet-sepolia' | 'starknet';
  funderBalances(): Promise<{ usdcUnits: bigint; strkUnits: bigint }>;
  isRecipientContractDeployed(address: string): Promise<boolean>;
  sendUsdc(destination: string, amountUnits6: bigint, withdrawalId: string): Promise<{ txHash: string }>;
  txStatus(txHash: string): Promise<{ state: 'confirmed' | 'reverted' | 'pending'; blockNumber: number | null }>;
}

export class RpcStarknetWithdrawalChain implements StarknetWithdrawalChain {
  constructor(
    private readonly rpc: RpcStarknetClient,
    private readonly rpcUrl: string,
    readonly funderAddress: string,
    readonly usdcContract: string,
    readonly network: 'starknet-sepolia' | 'starknet',
    private readonly submitter?: RelayerSubmitter,
  ) {}

  private async readErc20Balance(token: string, holder: string): Promise<bigint> {
    const out = await this.rpc.callContract(token, 'balance_of', [holder]);
    const low = BigInt(out[0] ?? '0');
    const high = BigInt(out[1] ?? '0');
    return low + (high << 128n);
  }

  async funderBalances(): Promise<{ usdcUnits: bigint; strkUnits: bigint }> {
    const [usdcUnits, strkUnits] = await Promise.all([
      this.readErc20Balance(this.usdcContract, this.funderAddress),
      this.readErc20Balance(STRK_TOKEN_ADDRESS, this.funderAddress).catch(() => 0n),
    ]);
    return { usdcUnits, strkUnits };
  }

  async isRecipientContractDeployed(address: string): Promise<boolean> {
    try {
      const res = await fetch(this.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'starknet_getClassHashAt',
          params: ['latest', address],
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return true;
      const json = (await res.json()) as { result?: string; error?: { code?: number } };
      return Boolean(json.result && /^0x[0-9a-fA-F]{1,64}$/.test(json.result) && BigInt(json.result) !== 0n);
    } catch {
      return true;
    }
  }

  async sendUsdc(destination: string, amountUnits6: bigint, withdrawalId: string): Promise<{ txHash: string }> {
    if (!this.submitter) {
      throw new Error('Starknet withdrawal signer not configured');
    }
    const low = `0x${(amountUnits6 & ((1n << 128n) - 1n)).toString(16)}`;
    const high = `0x${(amountUnits6 >> 128n).toString(16)}`;
    return this.submitter.submit({
      actorAddress: this.funderAddress,
      calls: [
        {
          contractAddress: this.usdcContract,
          entrypoint: 'transfer',
          calldata: [destination, low, high],
        },
      ],
      opId: withdrawalId,
      outsideNonce: null,
    });
  }

  async txStatus(txHash: string): Promise<{ state: 'confirmed' | 'reverted' | 'pending'; blockNumber: number | null }> {
    const receipt = await this.rpc.getTransactionReceipt(txHash);
    if (!receipt) return { state: 'pending', blockNumber: null };
    if (receipt.executionStatus === 'REVERTED') {
      return { state: 'reverted', blockNumber: receipt.blockNumber };
    }
    if (receipt.finalityStatus === 'ACCEPTED_ON_L2' || receipt.finalityStatus === 'ACCEPTED_ON_L1') {
      return { state: 'confirmed', blockNumber: receipt.blockNumber };
    }
    return { state: 'pending', blockNumber: receipt.blockNumber };
  }
}

interface DueStarknetRow {
  withdrawal_id: string;
  uid: string | null;
  destination: string;
  amount: string;
  network: string;
  state: 'QUEUED' | 'SUBMITTED';
  tx_hash: string | null;
  submitted_at: Date | null;
  created_at: Date;
}

export interface StarknetWithdrawalOptions {
  paused: () => Promise<boolean>;
  publisher?: EventPublisher;
  requireDeployedRecipient?: boolean;
  stallSeconds?: number;
}

export class StarknetWithdrawalWorker {
  constructor(
    private readonly pool: Pool,
    private readonly chain: StarknetWithdrawalChain,
    private readonly log: Logger,
    private readonly opts: StarknetWithdrawalOptions,
  ) {}

  async refreshFloat(): Promise<bigint | null> {
    try {
      const bal = await this.chain.funderBalances();
      await this.pool.query('select ops.record_starknet_funder_status($1, $2, $3, $4, $5)', [
        this.chain.funderAddress,
        this.chain.usdcContract,
        this.chain.network,
        bal.usdcUnits.toString(),
        bal.strkUnits.toString(),
      ]);
      return bal.usdcUnits;
    } catch (err) {
      this.log.warn({ err: (err as Error).message.slice(0, 120) }, 'starknet funder balance check failed');
      return null;
    }
  }

  async run(): Promise<{ submitted: number; confirmed: number; failed: number }> {
    const out = { submitted: 0, confirmed: 0, failed: 0 };
    const refreshed = await this.refreshFloat();
    if (refreshed === null) return out;
    let floatUsdc = refreshed;

    if (await this.opts.paused()) return out;

    const due = (await this.pool.query<DueStarknetRow>('select * from ops.starknet_withdrawals_due(20)')).rows;
    const stallMs = (this.opts.stallSeconds ?? 1800) * 1000;

    for (const row of due) {
      if (row.state === 'SUBMITTED' && row.tx_hash) {
        try {
          const st = await this.chain.txStatus(row.tx_hash);
          if (st.state === 'confirmed') {
            const res = await this.pool.query<{ s: string }>('select ops.complete_starknet_withdrawal($1, $2, $3) as s', [
              row.withdrawal_id,
              row.tx_hash,
              st.blockNumber ?? 0,
            ]);
            if (res.rows[0]?.s === 'OK') {
              out.confirmed += 1;
              await this.notify(row, 'COMPLETED');
            }
          } else if (st.state === 'reverted') {
            await this.fail(row, 'tx_failed');
            out.failed += 1;
          } else if (row.submitted_at && Date.now() - new Date(row.submitted_at).getTime() > stallMs) {
            await this.pool.query("select ops.review_stellar_withdrawal($1, 'outcome_unknown')", [row.withdrawal_id]);
            await this.notify(row, 'REVIEW_REQUIRED');
          }
        } catch (err) {
          this.log.warn({ withdrawalId: row.withdrawal_id, err: (err as Error).message.slice(0, 120) }, 'starknet withdrawal status check failed');
        }
        continue;
      }

      if (row.state === 'QUEUED') {
        const dest = normalizeStarknetAddress(row.destination);
        const funder = normalizeStarknetAddress(this.chain.funderAddress);
        const units = BigInt(row.amount);
        if (!dest || !funder || dest === funder) {
          await this.fail(row, 'invalid_destination');
          out.failed += 1;
          continue;
        }
        if (this.opts.requireDeployedRecipient) {
          const deployed = await this.chain.isRecipientContractDeployed(dest);
          if (!deployed) {
            await this.fail(row, 'destination_missing');
            out.failed += 1;
            continue;
          }
        }
        if (floatUsdc < units) {
          this.log.warn({ withdrawalId: row.withdrawal_id }, 'starknet float insufficient for queued payout');
          continue;
        }
        try {
          const sent = await this.chain.sendUsdc(dest, units, row.withdrawal_id);
          const marked = await this.pool.query<{ s: string }>('select ops.mark_starknet_withdrawal_submitted($1, $2) as s', [
            row.withdrawal_id,
            sent.txHash,
          ]);
          if (marked.rows[0]?.s === 'OK') {
            floatUsdc -= units;
            out.submitted += 1;
          }
        } catch (err) {
          this.log.warn({ withdrawalId: row.withdrawal_id, err: (err as Error).message.slice(0, 120) }, 'starknet withdrawal submit failed');
        }
      }
    }
    return out;
  }

  private async fail(row: DueStarknetRow, reason: string): Promise<void> {
    await withTx(this.pool, (c) => c.query('select ops.fail_stellar_withdrawal($1, $2)', [row.withdrawal_id, reason]));
    await this.notify(row, 'FAILED');
  }

  private async notify(row: DueStarknetRow, status: string): Promise<void> {
    if (!this.opts.publisher || !row.uid) return;
    await publishUserEvents(this.opts.publisher, [
      { uid: row.uid, kind: 'withdrawal', id: row.withdrawal_id, status },
      { uid: row.uid, kind: 'balance', id: row.withdrawal_id, status },
    ]).catch(() => undefined);
  }
}

export const DEFAULT_SEPOLIA_USDC = CIRCLE_SEPOLIA_USDC.address;
