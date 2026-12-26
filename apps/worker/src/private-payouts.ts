import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { Pool } from 'pg';
import { publishUserEvents, type EventPublisher } from '@obiba/domain';
import {
  hexEquals, normalizeHex, splitU256, STRK20_PAYROLL_UID, unpackU256, verifyStarknetTransfer,
  type RelayerSubmitter, type RpcStarknetClient, type Strk20AgentClient, type Strk20SepoliaPool,
} from '@obiba/starknet-service';
import { submissionRefused } from './starknet-withdrawals';

interface DueRow {
  payout_id: string;
  recipient_uid: string;
  units: string;
  status: 'PENDING' | 'SHIELDING';
  account_id: string | null;
  account_address: string | null;
  waiting: boolean;
  expired: boolean;
  attempts: number;
  attempt_id: string | null;
  operation_id: string | null;
  operation_state: string | null;
  tx_hash: string | null;
  confirmed_block: string | null;
}

interface RefillRow {
  id: string;
  units: string;
  state: 'QUEUED' | 'SENDING' | 'SENT';
  tx_hash: string | null;
  updated_at: Date;
}

interface EvidenceRow {
  operation_id: string;
  tx_hash: string;
  account_address: string;
  confirmed_block: string;
  balanced: boolean | null;
  nullifiers: string[];
  change_notes: string[];
}

export interface PrivatePayoutOptions {
  payer: { address: string; publicKey: string };
  funder: string;
  asset: string;
  agent: Pick<Strk20AgentClient, 'prepare' | 'execute' | 'refresh'>;
  chain: Pick<Strk20SepoliaPool, 'getRegisteredViewingPublicKey' | 'verifyPrivatePayment'>;
  readers: Pick<RpcStarknetClient, 'getTransactionReceipt'>[];
  rpc: Pick<RpcStarknetClient, 'callContract' | 'getBlockNumber'>;
  submitter: Pick<RelayerSubmitter, 'submit'>;
  paused: () => Promise<boolean>;
  publisher?: EventPublisher;
  maxGasFee?: bigint;
  maxPoolFee?: bigint;
  unknownSeconds?: number;
  now?: () => number;
}

const DEAD = new Set(['EXPIRED', 'REVERTED', 'SUPERSEDED']);
const RETRY_SECONDS = 30;
const MAX_ATTEMPTS = 8;
const SETUP_SECONDS = 60;

export class PrivatePayouts {
  private accountId: string | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly log: Logger,
    private readonly opts: PrivatePayoutOptions,
  ) {}

  async run(): Promise<number> {
    this.accountId = (await this.observe()).id;
    let changed = await this.settle();
    await this.reconcile();
    if (await this.opts.paused()) return changed;
    await this.pool.query('select ops.cover_private_payouts()');
    changed += await this.refill();
    changed += await this.pay();
    return changed;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private get limits() {
    return { maxGasFee: this.opts.maxGasFee ?? 12n * 10n ** 18n, maxPoolFee: this.opts.maxPoolFee ?? 10n ** 18n };
  }

  private async publicUnits(): Promise<bigint> {
    const words = await this.opts.rpc.callContract(this.opts.asset, 'balance_of', [this.opts.payer.address]);
    if (words.length !== 2) throw new Error('payer balance unavailable');
    return unpackU256(words, 0);
  }

  private async observe(): Promise<{ id: string; units: bigint }> {
    const block = await this.opts.rpc.getBlockNumber();
    const units = await this.publicUnits();
    const { rows } = await this.pool.query<{ id: string }>('select ops.record_private_payer($1, $2, $3, $4, $5) as id', [
      normalizeHex(this.opts.payer.address), normalizeHex(this.opts.payer.publicKey), normalizeHex(this.opts.asset), units.toString(), block,
    ]);
    return { id: rows[0]!.id, units };
  }

  private async reconcile(): Promise<void> {
    const { rows } = await this.pool.query<{ s: string }>('select ops.reconcile_private_payer() as s');
    if (rows[0]?.s === 'SHORT') this.log.error('payroll payer holds less than its record; payouts paused');
  }

  private async due(): Promise<DueRow[]> {
    return (await this.pool.query<DueRow>('select * from ops.private_payouts_due(50)')).rows;
  }

  private async settle(): Promise<number> {
    let done = 0;
    for (const row of await this.due()) {
      if (row.status !== 'SHIELDING') continue;
      try {
        if (row.operation_state === null || row.operation_state === 'PREPARED' || DEAD.has(row.operation_state)) {
          await this.release(row, row.operation_state === 'REVERTED' ? 'payment_reverted' : 'payment_not_sent', RETRY_SECONDS);
          continue;
        }
        if (row.operation_state === 'RECONCILED') {
          done += (await this.complete(row, row.operation_id!, row.tx_hash!)) ? 1 : 0;
          continue;
        }
        if (row.confirmed_block === null) continue;
        const evidence = await this.evidence(row);
        if (evidence === null) continue;
        const proof = await this.opts.chain.verifyPrivatePayment({
          transactionHash: evidence.tx_hash, account: evidence.account_address,
          consumedNullifiers: evidence.nullifiers, changeNotes: evidence.change_notes,
        });
        if (proof === null || proof.blockNumber !== Number(evidence.confirmed_block)) continue;
        done += (await this.complete(row, evidence.operation_id, evidence.tx_hash)) ? 1 : 0;
      } catch (err) {
        this.log.warn({ payoutId: row.payout_id, err: (err as Error).message.slice(0, 120) }, 'private payout check deferred');
      }
    }
    return done;
  }

  private async evidence(row: DueRow): Promise<EvidenceRow | null> {
    const read = async () => (await this.pool.query<EvidenceRow>('select * from ops.private_payout_evidence($1)', [row.payout_id])).rows[0] ?? null;
    const first = await read();
    if (first?.balanced) return first;
    await this.opts.agent.refresh(this.accountId!, STRK20_PAYROLL_UID, this.limits.maxPoolFee);
    const second = await read();
    return second?.balanced ? second : null;
  }

  private async complete(row: DueRow, operationId: string, txHash: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ s: string }>('select ops.complete_private_payout($1, $2, $3) as s', [row.payout_id, operationId, txHash]);
    if (rows[0]?.s !== 'OK') {
      this.log.error({ payoutId: row.payout_id, result: rows[0]?.s ?? 'UNKNOWN' }, 'private payout settlement rejected');
      return false;
    }
    if (this.opts.publisher) {
      await publishUserEvents(this.opts.publisher, [{ uid: row.recipient_uid, kind: 'balance', id: row.payout_id, status: 'SAVINGS' }]).catch(() => undefined);
    }
    return true;
  }

  private async release(row: DueRow, reason: string, seconds: number): Promise<void> {
    if (row.expired || row.attempts >= MAX_ATTEMPTS) {
      await this.pool.query('select ops.fail_private_payout($1, $2)', [row.payout_id, reason]);
      return;
    }
    await this.pool.query('select ops.release_private_payout($1, $2, $3)', [row.payout_id, reason, seconds]);
  }

  private async refill(): Promise<number> {
    const { rows } = await this.pool.query<RefillRow>('select * from ops.private_refills_due()');
    let moved = 0;
    for (const row of rows) {
      try {
        if (await this.stepRefill(row)) moved += 1;
      } catch (err) {
        this.log.warn({ refillId: row.id, err: (err as Error).message.slice(0, 120) }, 'payroll refill deferred');
      }
    }
    return moved;
  }

  private async advance(id: string, from: string, to: string, txHash: string | null = null, failure: string | null = null): Promise<boolean> {
    const { rows } = await this.pool.query<{ ok: boolean }>('select ops.advance_private_refill($1, $2, $3, $4, $5) as ok', [id, from, to, txHash, failure]);
    return rows[0]?.ok === true;
  }

  private async stepRefill(row: RefillRow): Promise<boolean> {
    const units = BigInt(row.units);
    if (row.state === 'SENT') {
      const found = await verifyStarknetTransfer(this.opts.readers, {
        txHash: row.tx_hash!, token: this.opts.asset, recipient: this.opts.payer.address, payer: this.opts.funder, amountUnits: units,
      });
      if (found.state === 'pending') return false;
      if (found.state === 'verified') return this.advance(row.id, 'SENT', 'DONE');
      return found.reason === 'reverted' ? this.advance(row.id, 'SENT', 'QUEUED') : this.advance(row.id, 'SENT', 'REVIEW', null, 'transfer_missing');
    }
    if (row.state === 'SENDING') {
      if (this.now() - new Date(row.updated_at).getTime() < (this.opts.unknownSeconds ?? 600) * 1000) return false;
      this.log.error({ refillId: row.id }, 'payroll refill outcome unknown; needs review');
      return this.advance(row.id, 'SENDING', 'REVIEW', null, 'outcome_unknown');
    }
    if (hexEquals(this.opts.funder, this.opts.payer.address)) throw new Error('payer cannot fund itself');
    if (!(await this.advance(row.id, 'QUEUED', 'SENDING'))) return false;
    let txHash: string;
    try {
      ({ txHash } = await this.opts.submitter.submit({
        actorAddress: this.opts.funder, opId: row.id, outsideNonce: null,
        calls: [{ contractAddress: this.opts.asset, entrypoint: 'transfer', calldata: [this.opts.payer.address, ...splitU256(units)] }],
      }));
    } catch (err) {
      if (submissionRefused(err)) await this.advance(row.id, 'SENDING', 'QUEUED');
      throw err;
    }
    return this.advance(row.id, 'SENDING', 'SENT', normalizeHex(txHash));
  }

  private async spendable(): Promise<bigint> {
    const { rows } = await this.pool.query<{ units: string }>(
      `select coalesce(sum(n.amount_units), 0)::text as units from starknet.strk20_notes n
        join starknet.strk20_note_snapshots s on s.account_id = n.account_id
       where n.account_id = $1 and n.spent_block is null and n.created_block <= s.block_number - 10
         and not exists (select 1 from starknet.strk20_note_reservations r where r.note_id = n.note_id)`,
      [this.accountId],
    );
    return BigInt(rows[0]?.units ?? '0');
  }

  private async busy(): Promise<boolean> {
    const { rows } = await this.pool.query<{ busy: boolean }>(
      `select exists (select 1 from starknet.strk20_operations o where o.account_id = $1
         and ((o.state = 'PREPARED' and o.reservation_expires_at > now()) or (o.state in ('SUBMISSION_UNKNOWN', 'SUBMITTED') and o.l2_confirmed_at is null))) as busy`,
      [this.accountId],
    );
    return rows[0]?.busy !== false;
  }

  private async pay(): Promise<number> {
    const waiting = (await this.due()).filter((row) => row.status === 'PENDING' && !row.waiting);
    if (waiting.length === 0) return 0;
    const ready: DueRow[] = [];
    for (const row of waiting) {
      const registered = row.account_address === null ? null : await this.opts.chain.getRegisteredViewingPublicKey(row.account_address);
      if (registered === null) await this.release(row, 'account_setup', SETUP_SECONDS);
      else if (row.expired) await this.release(row, 'payer_short', SETUP_SECONDS);
      else ready.push(row);
    }
    if (ready.length === 0 || (await this.busy())) return 0;
    let held = await this.spendable();
    const next = ready.find((row) => BigInt(row.units) <= held);
    if (next) return this.send(next);
    await this.opts.agent.refresh(this.accountId!, STRK20_PAYROLL_UID, this.limits.maxPoolFee).catch(() => undefined);
    held = await this.spendable();
    const refreshed = ready.find((row) => BigInt(row.units) <= held);
    if (refreshed) return this.send(refreshed);
    const { units } = await this.observe();
    if (units <= 0n) return 0;
    try {
      await this.operate({ direction: 'SHIELD', amountUnits: units, requestKey: randomUUID() });
      return 1;
    } catch (err) {
      this.log.warn({ err: (err as Error).message.slice(0, 120) }, 'payroll payer funding deferred');
      return 0;
    }
  }

  private async send(row: DueRow): Promise<number> {
    const { rows } = await this.pool.query<{ attempt: string | null }>('select ops.start_private_payout($1) as attempt', [row.payout_id]);
    const attempt = rows[0]?.attempt;
    if (!attempt) return 0;
    try {
      await this.operate({ direction: 'TRANSFER', amountUnits: BigInt(row.units), requestKey: attempt, recipientId: row.account_id! });
      return 1;
    } catch (err) {
      this.log.warn({ payoutId: row.payout_id, err: (err as Error).message.slice(0, 120) }, 'private payout attempt stopped');
      await this.release(row, 'payment_not_sent', RETRY_SECONDS);
      return 0;
    }
  }

  private async operate(input: { direction: 'SHIELD' | 'TRANSFER'; amountUnits: bigint; requestKey: string; recipientId?: string }): Promise<void> {
    const prepared = await this.opts.agent.prepare({ uid: STRK20_PAYROLL_UID, accountId: this.accountId!, ...this.limits, ...input });
    await this.opts.agent.execute(prepared.operationId, STRK20_PAYROLL_UID);
  }
}
