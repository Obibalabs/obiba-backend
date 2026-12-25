import type { Logger } from 'pino';
import type { Pool } from 'pg';
import { publishUserEvents, type EventPublisher } from '@obiba/domain';
import {
  attestedTransfer, byteArrayCalldata, nativeNeeded, withMargin,
  type AttestedTransfer, type ConsolidationNetwork, type ConsolidationQuoter, type Fetch, type OneClickClient, type SettlementEvidence,
} from '@obiba/intents';
import { verifyStarknetTransfer, type RelayerSubmitter, type RpcStarknetClient } from '@obiba/starknet-service';
import { ApprovalMissing, type ConsolidationSource, type SignedStep } from './consolidation-chain';

type Step = 'START' | 'SWAP' | 'SWAP_WAIT' | 'EXCHANGE' | 'APPROVE' | 'BURN' | 'ATTEST' | 'MINT';

interface Row {
  id: string;
  order_id: string;
  units: string;
  step: Step;
  pending: (Partial<SignedStep> & { hash: string }) | null;
  evidence: Record<string, string>;
  stepped_at: Date;
}

export interface ConsolidationOptions {
  net: ConsolidationNetwork;
  quoter: Pick<ConsolidationQuoter, 'quote' | 'swaps'>;
  route: Pick<OneClickClient, 'status'>;
  deliveredNative: (hashes: string[], minimum: bigint) => Promise<SettlementEvidence>;
  horizonUrl: string;
  starknet: Pick<RpcStarknetClient, 'getTransactionReceipt' | 'callContract'>;
  readers: Pick<RpcStarknetClient, 'getTransactionReceipt'>[];
  token: string;
  recipient: string;
  submitter: Pick<RelayerSubmitter, 'submit'>;
  paused: () => Promise<boolean>;
  publisher?: EventPublisher;
  fetchImpl?: Fetch;
  now?: () => number;
  giveUpSeconds?: number;
}

const NATIVE_FLOOR = 50_000_000n;
const GRACE_SECONDS = 15;
const SIGNED: ReadonlySet<Step> = new Set(['SWAP', 'EXCHANGE', 'APPROVE', 'BURN']);
const SENT: Partial<Record<Step, { next: Step; evidence: string }>> = {
  SWAP: { next: 'SWAP_WAIT', evidence: 'swapTx' },
  EXCHANGE: { next: 'APPROVE', evidence: 'exchangeTx' },
  APPROVE: { next: 'BURN', evidence: 'approveTx' },
  BURN: { next: 'ATTEST', evidence: 'burnTx' },
};

export class WithdrawalConsolidations {
  constructor(
    private readonly pool: Pool,
    private readonly source: ConsolidationSource,
    private readonly log: Logger,
    private readonly opts: ConsolidationOptions,
  ) {}

  async run(): Promise<number> {
    if ((await this.source.native().catch(() => 0n)) >= NATIVE_FLOOR && !(await this.opts.paused())) {
      await this.pool.query('select ops.record_consolidation_status($1, $2, $3)', [this.opts.net.sourceNetwork, this.opts.net.destinationNetwork, this.source.account]);
    }
    const { rows } = await this.pool.query<Row>('select * from ops.consolidations_due(20)');
    let moved = 0;
    let signing = false;
    for (const row of rows) {
      const signs = row.step === 'START' || row.step === 'SWAP_WAIT' || SIGNED.has(row.step);
      if (signs && signing) continue;
      signing ||= signs;
      try {
        if (await this.step(row)) moved += 1;
      } catch (err) {
        this.log.warn({ consolidationId: row.id, step: row.step, err: (err as Error).message.slice(0, 120) }, 'consolidation step deferred');
        await this.giveUp(row);
      }
    }
    return moved;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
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
    this.log.error({ consolidationId: row.id, step: row.step, reason, review }, 'consolidation stopped');
    await this.publish(row, review ? 'REVIEW' : 'RETURNED');
    return true;
  }

  private async giveUp(row: Row): Promise<void> {
    if (row.pending || row.step === 'ATTEST' || row.step === 'MINT' || row.step === 'SWAP_WAIT') return;
    if (this.now() - new Date(row.stepped_at).getTime() < (this.opts.giveUpSeconds ?? 600) * 1000) return;
    await this.stop(row, 'route_unavailable', false);
  }

  private async step(row: Row): Promise<boolean> {
    if (row.pending && SIGNED.has(row.step)) return this.follow(row);
    if (row.step !== 'ATTEST' && row.step !== 'MINT' && row.step !== 'SWAP_WAIT' && (await this.opts.paused())) return false;
    const units = BigInt(row.units);
    switch (row.step) {
      case 'START':
        return this.advance(row, this.opts.quoter.swaps ? 'SWAP' : 'APPROVE');
      case 'SWAP': {
        const { swap } = await this.opts.quoter.quote(units, this.source.account, false);
        if (!swap?.depositAddress || !swap.depositMemo || !/^\d{1,20}$/.test(swap.depositMemo)) throw new Error('swap has no address');
        const signed = await this.source.pay(swap.depositAddress, swap.depositMemo, units * 10n);
        return this.submit(row, signed, { swapAddress: swap.depositAddress, swapMemo: swap.depositMemo, swapMin: swap.minAmountOut });
      }
      case 'SWAP_WAIT':
        return this.followSwap(row);
      case 'EXCHANGE': {
        const needed = await nativeNeeded(this.opts.net, this.opts.horizonUrl, units, this.opts.fetchImpl);
        if (needed === null || withMargin(needed) > BigInt(row.evidence.swapReceived ?? '0')) throw new Error('exchange price moved');
        return this.submit(row, await this.source.exchange(units, withMargin(needed)));
      }
      case 'APPROVE':
        return this.submit(row, await this.source.approve(units));
      case 'BURN':
        try {
          return await this.submit(row, await this.source.burn(units, this.opts.recipient));
        } catch (err) {
          if (err instanceof ApprovalMissing) return this.advance(row, 'APPROVE');
          throw err;
        }
      case 'ATTEST':
        return (await this.attested(row)) !== null && this.advance(row, 'MINT');
      case 'MINT':
        return this.mint(row);
    }
  }

  private async submit(row: Row, signed: SignedStep, evidence: Record<string, string> = {}): Promise<boolean> {
    if (!(await this.advance(row, row.step, signed, evidence))) return false;
    await this.source.send(signed.envelope);
    return true;
  }

  private async follow(row: Row): Promise<boolean> {
    const pending = row.pending as SignedStep;
    const status = await this.source.status(pending.hash);
    if (status.state === 'success') {
      const sent = SENT[row.step]!;
      return this.advance(row, sent.next, null, { [sent.evidence]: pending.hash });
    }
    if (status.state === 'failed' || status.closeTime > pending.validUntil + GRACE_SECONDS) return this.advance(row, row.step);
    if ((await this.opts.paused()) && row.step !== 'BURN') return false;
    await this.source.send(pending.envelope);
    return false;
  }

  private async followSwap(row: Row): Promise<boolean> {
    const result = await this.opts.route.status(row.evidence.swapAddress!, row.evidence.swapMemo!);
    const status = result.status.toUpperCase();
    if (status === 'SUCCESS') {
      const hashes = (result.swapDetails?.destinationChainTxHashes ?? []).map((h) => h.hash);
      const evidence = await this.opts.deliveredNative(hashes, BigInt(row.evidence.swapMin!));
      if (evidence.state === 'verified') return this.advance(row, 'EXCHANGE', null, { swapReceived: evidence.amount.toString(), swapDelivery: evidence.txHash });
      if (evidence.state === 'mismatch') return this.stop(row, 'delivery_unverified', true);
      return false;
    }
    if (status === 'REFUNDED') {
      const refunded = result.swapDetails?.refundedAmount ?? '';
      return /^\d{1,40}$/.test(refunded) && BigInt(refunded) >= BigInt(row.units) * 10n ? this.stop(row, 'refunded', false) : this.stop(row, 'refund_unknown', true);
    }
    if (status === 'FAILED' || status === 'INCOMPLETE_DEPOSIT') return this.stop(row, 'route_failed', true);
    return false;
  }

  private attested(row: Row): Promise<AttestedTransfer | null> {
    return attestedTransfer(this.opts.net, row.evidence.burnTx!, { units: BigInt(row.units), recipient: this.opts.recipient }, this.opts.fetchImpl);
  }

  private async claimed(nonce: bigint): Promise<boolean> {
    const mask = (1n << 128n) - 1n;
    const out = await this.opts.starknet.callContract(this.opts.net.messageTransmitter, 'is_nonce_used', ['0x' + (nonce & mask).toString(16), '0x' + (nonce >> 128n).toString(16)]);
    return out.length === 1 && BigInt(out[0]!) === 1n;
  }

  private async mint(row: Row): Promise<boolean> {
    if (row.pending) {
      const receipt = await this.opts.starknet.getTransactionReceipt(row.pending.hash);
      if (receipt && receipt.executionStatus !== 'REVERTED') {
        const evidence = await verifyStarknetTransfer(this.opts.readers, {
          txHash: row.pending.hash, token: this.opts.token, recipient: this.opts.recipient, amountUnits: BigInt(row.units),
        });
        if (evidence.state === 'verified') return this.settle(row, row.pending.hash);
        if (evidence.state === 'pending') return false;
      } else if (!receipt && this.now() - Number(row.pending.validUntil ?? 0) * 1000 < 0) return false;
    }
    const transfer = await this.attested(row);
    if (!transfer) return false;
    if (await this.claimed(transfer.nonce)) return this.settle(row, null);
    if (row.pending) return this.advance(row, 'MINT');
    const { txHash } = await this.opts.submitter.submit({
      actorAddress: this.opts.recipient, opId: row.id, outsideNonce: null,
      calls: [{
        contractAddress: this.opts.net.messageTransmitter, entrypoint: 'receive_message',
        calldata: [...byteArrayCalldata(transfer.message), ...byteArrayCalldata(transfer.attestation)],
      }],
    });
    return this.advance(row, 'MINT', { hash: txHash.toLowerCase(), validUntil: Math.floor(this.now() / 1000) + 180 });
  }

  private async settle(row: Row, txHash: string | null): Promise<boolean> {
    const { rows } = await this.pool.query<{ s: string }>('select ops.settle_consolidation($1, $2) as s', [row.id, txHash]);
    if (rows[0]?.s !== 'OK') {
      this.log.error({ consolidationId: row.id, result: rows[0]?.s ?? 'UNKNOWN' }, 'consolidation settlement rejected');
      return false;
    }
    await this.publish(row, 'PAYING_OUT');
    return true;
  }

  private async publish(row: Row, status: string): Promise<void> {
    if (!this.opts.publisher) return;
    const { rows } = await this.pool.query<{ uid: string }>('select ops.consolidation_owner($1) as uid', [row.id]);
    const uid = rows[0]?.uid;
    if (!uid) return;
    await publishUserEvents(this.opts.publisher, [
      { uid, kind: 'withdrawal', id: row.order_id, status },
      ...(status === 'PAYING_OUT' ? [] : [{ uid, kind: 'balance' as const, id: row.order_id, status }]),
    ]).catch(() => undefined);
  }
}
