import { Account, Asset, Keypair, Memo, Operation, StrKey, Transaction, TransactionBuilder, rpc, xdr } from '@stellar/stellar-sdk';
import type { Logger } from 'pino';
import type { Pool } from 'pg';
import { withTx } from '@obiba/db';
import { publishUserEvents, type EventPublisher } from '@obiba/domain';
import { routedPayoutNetwork, type SettlementEvidence, type SettlementVerifiers } from '@obiba/intents';

export interface HolderState {
  exists: boolean;
  native: bigint;
  trustline: boolean;
  authorized: boolean;
  usdc: bigint;
}

export type Sent = 'pending' | 'duplicate' | 'retry' | 'rejected';

export interface TxStatus {
  state: 'success' | 'failed' | 'missing';
  ledger: number | null;
  fee: bigint | null;
  closeTime: number;
}

export type WithdrawalRoute = 'direct' | 'intents';

export interface BuildInput {
  destination: string;
  memo: { type: 'text' | 'id'; value: string } | null;
  stroops: bigint;
  ttlSeconds: number;
  route: WithdrawalRoute;
  maxNative?: bigint;
  delivered?: boolean;
}

export interface PayoutAlternate {
  issuer: string;
  budget(units: bigint): Promise<bigint | null>;
}

export interface WithdrawalChain {
  readonly funder: string;
  readonly routes: WithdrawalRoute[];
  holder(account: string, route: WithdrawalRoute): Promise<HolderState>;
  alternateHolder?(account: string): Promise<HolderState | null>;
  alternateBudget?(units: bigint): Promise<bigint | null>;
  build(input: BuildInput): Promise<{ envelope: string; hash: string; validUntil: number }>;
  send(envelope: string): Promise<Sent>;
  status(hash: string): Promise<TxStatus>;
}

const NATIVE_RESERVE = 500_000_000n;
const PASSPHRASE = { testnet: 'Test SDF Network ; September 2015', mainnet: 'Public Global Stellar Network ; September 2015' } as const;

export class RpcWithdrawalChain implements WithdrawalChain {
  readonly funder: string;
  readonly routes: WithdrawalRoute[];
  private readonly assets: Record<WithdrawalRoute, Asset | null>;
  private readonly passphrase: string;

  constructor(
    private readonly server: rpc.Server,
    network: 'testnet' | 'mainnet',
    asset: { code: string; issuer: string },
    private readonly signer: Keypair,
    private readonly source: Keypair,
    routeAsset: { code: string; issuer: string } | null = null,
    private readonly alternate: PayoutAlternate | null = null,
  ) {
    this.funder = signer.publicKey();
    this.assets = { direct: new Asset(asset.code, asset.issuer), intents: routeAsset ? new Asset(routeAsset.code, routeAsset.issuer) : null };
    this.routes = routeAsset ? ['direct', 'intents'] : ['direct'];
    this.passphrase = PASSPHRASE[network];
  }

  private asset(route: WithdrawalRoute): Asset {
    const a = this.assets[route];
    if (!a) throw new Error('route not configured');
    return a;
  }

  holder(account: string, route: WithdrawalRoute): Promise<HolderState> {
    return this.holding(account, this.asset(route));
  }

  async alternateHolder(account: string): Promise<HolderState | null> {
    return this.alternate ? this.holding(account, new Asset('USDC', this.alternate.issuer)) : null;
  }

  async alternateBudget(units: bigint): Promise<bigint | null> {
    return this.alternate ? this.alternate.budget(units) : null;
  }

  private async holding(account: string, asset: Asset): Promise<HolderState> {
    const id = Keypair.fromPublicKey(account).xdrAccountId();
    const aKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: id }));
    const tKey = xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: id, asset: asset.toTrustLineXDRObject() }));
    const res = await this.server.getLedgerEntries(aKey, tKey);
    const found = new Map(res.entries.map((e) => [e.key.toXDR('base64'), e.val]));
    const out: HolderState = { exists: false, native: 0n, trustline: false, authorized: false, usdc: 0n };
    const acc = found.get(aKey.toXDR('base64'));
    if (!acc || acc.type !== 'account') return out;
    out.exists = true;
    out.native = BigInt(acc.account.balance);
    const line = found.get(tKey.toXDR('base64'));
    if (line && line.type === 'trustline') {
      out.trustline = true;
      out.authorized = (line.trustLine.flags & 1) === 1;
      out.usdc = BigInt(line.trustLine.balance);
    }
    return out;
  }

  async build(input: BuildInput): Promise<{ envelope: string; hash: string; validUntil: number }> {
    const loaded = await this.server.getAccount(this.source.publicKey());
    const builder = new TransactionBuilder(new Account(loaded.accountId(), loaded.sequenceNumber()), { fee: '1000', networkPassphrase: this.passphrase })
      .addOperation(input.maxNative !== undefined && this.alternate
        ? Operation.pathPaymentStrictReceive({
            source: this.funder, sendAsset: Asset.native(), sendMax: stroopsToAmount(input.maxNative), destination: input.destination,
            destAsset: new Asset('USDC', this.alternate.issuer), destAmount: stroopsToAmount(input.stroops), path: [],
          })
        : Operation.payment({ source: this.funder, destination: input.destination, asset: input.delivered && this.alternate ? new Asset('USDC', this.alternate.issuer) : this.asset(input.route), amount: stroopsToAmount(input.stroops) }))
      .setTimeout(input.ttlSeconds);
    if (input.memo) builder.addMemo(input.memo.type === 'id' ? Memo.id(input.memo.value) : Memo.text(input.memo.value));
    const tx = builder.build();
    tx.sign(this.source);
    if (this.signer.publicKey() !== this.source.publicKey()) tx.sign(this.signer);
    const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
    return { envelope: tx.toXDR(), hash: Buffer.from(tx.hash()).toString('hex'), validUntil: maxTime };
  }

  async send(envelope: string): Promise<Sent> {
    const sent = await this.server.sendTransaction(new Transaction(envelope, this.passphrase));
    if (sent.status === 'PENDING') return 'pending';
    if (sent.status === 'DUPLICATE') return 'duplicate';
    if (sent.status === 'TRY_AGAIN_LATER') return 'retry';
    return 'rejected';
  }

  async status(hash: string): Promise<TxStatus> {
    const got = await this.server.getTransaction(hash);
    const closeTime = Number(got.latestLedgerCloseTime);
    if (got.status === rpc.Api.GetTransactionStatus.SUCCESS || got.status === rpc.Api.GetTransactionStatus.FAILED) {
      const fee = BigInt(got.resultXdr.feeCharged);
      return { state: got.status === rpc.Api.GetTransactionStatus.SUCCESS ? 'success' : 'failed', ledger: got.ledger, fee, closeTime };
    }
    return { state: 'missing', ledger: null, fee: null, closeTime };
  }
}

export function stroopsToAmount(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, '0');
  return `${whole}.${frac}`;
}

interface DueRow {
  withdrawal_id: string;
  uid: string | null;
  destination: string;
  memo: string | null;
  route: WithdrawalRoute;
  memo_id: string | null;
  order_id?: string | null;
  delivered_by_move?: boolean;
  target: {
    decimals?: number; network?: string; recipient?: string; token?: string | null; issuer?: string | null; symbol?: string;
    native?: boolean; minAmountOut?: string; confirmations?: number; deadline?: string;
  } | null;
  updated_at: Date;
  amount: string;
  network: string;
  state: 'QUEUED' | 'SIGNED' | 'SUBMITTED' | 'ROUTING';
  tx_hash: string | null;
  envelope: string | null;
  valid_until: Date | null;
}

export interface StellarWithdrawalOptions {
  network: 'stellar-testnet' | 'stellar-mainnet';
  asset: string;
  ttlSeconds: number;
  retentionSeconds: number;
  graceSeconds: number;
  paused: () => Promise<boolean>;
  publisher?: EventPublisher;
  routeAsset?: string | null;
  intents?: { status(depositAddress: string, depositMemo?: string | null): Promise<IntentsStatus> } | null;
  routeStallSeconds?: number;
  verifiers?: SettlementVerifiers | null;
}

export interface IntentsStatus {
  status: string;
  swapDetails?: { destinationChainTxHashes?: Array<{ hash: string; explorerUrl?: string }>; amountOut?: string; refundedAmount?: string };
}

function decimalOf(raw: string | undefined, decimals: number | undefined): string | null {
  if (!raw || !/^\d{1,40}$/.test(raw) || decimals === undefined || decimals < 0 || decimals > 24) return null;
  const v = BigInt(raw);
  const base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${v / base}.${frac}` : `${v / base}`;
}

export class StellarWithdrawals {
  constructor(
    private readonly pool: Pool,
    private readonly chain: WithdrawalChain,
    private readonly log: Logger,
    private readonly opts: StellarWithdrawalOptions,
  ) {}

  async refreshFunder(): Promise<Record<WithdrawalRoute, bigint>> {
    const usable = (h: HolderState) => (h.trustline && h.authorized ? h.usdc : 0n);
    const direct = await this.chain.holder(this.chain.funder, 'direct');
    const routed = this.chain.routes.includes('intents') ? usable(await this.chain.holder(this.chain.funder, 'intents')) : 0n;
    await this.pool.query('select ops.record_stellar_funder_status($1, $2, $3, $4, $5, $6)', [
      this.chain.funder,
      this.opts.asset,
      (usable(direct) / 10n).toString(),
      direct.native.toString(),
      this.chain.routes.includes('intents') ? (this.opts.routeAsset ?? null) : null,
      (routed / 10n).toString(),
    ]);
    return { direct: usable(direct), intents: routed };
  }

  private matchesEnvironment(row: DueRow): boolean {
    if (row.network === this.opts.network) return true;
    if (row.route !== 'intents') return false;
    return routedPayoutNetwork(row.network, this.opts.network === 'stellar-mainnet');
  }

  async run(limit = 10): Promise<number> {
    const float = await this.refreshFunder();
    const paused = await this.opts.paused();
    const { rows } = await this.pool.query<DueRow>('select * from ops.stellar_withdrawals_due($1)', [limit]);
    let moved = 0;
    let inFlight = rows.some((r) => this.matchesEnvironment(r) && (r.state === 'SIGNED' || r.state === 'SUBMITTED'));
    for (const row of rows) {
      if (!this.matchesEnvironment(row)) continue;
      try {
        if (row.state === 'QUEUED') {
          if (paused || inFlight) continue;
          const stroops = BigInt(row.amount) * 10n;
          const result = await this.start(row, stroops, float[row.route]);
          if (result === 'started') {
            if (!row.delivered_by_move) float[row.route] -= stroops;
            inFlight = true;
          }
          if (result !== 'waiting') moved++;
        } else if (await this.follow(row)) {
          moved++;
        }
      } catch (err) {
        this.log.warn({ withdrawalId: row.withdrawal_id, err: (err as Error).message.slice(0, 120) }, 'stellar withdrawal step deferred');
      }
    }
    if (this.opts.intents) {
      const routing = await this.pool.query<DueRow>('select * from ops.route_withdrawals_due($1)', [limit]);
      for (const row of routing.rows) {
        if (!this.matchesEnvironment(row)) continue;
        try {
          if (await this.followRoute(row)) moved++;
        } catch (err) {
          this.log.warn({ withdrawalId: row.withdrawal_id, err: (err as Error).message.slice(0, 120) }, 'routed withdrawal check deferred');
        }
      }
    }
    return moved;
  }

  private pickDestinationTx(hashes: Array<{ hash?: string; explorerUrl?: string }> | undefined, targetNetwork: string): string | null {
    if (!hashes?.length) return null;
    const net = targetNetwork.toLowerCase();
    const isEvm = ['base-sepolia', 'ethereum-sepolia', 'arbitrum-sepolia', 'bsc-testnet', 'aurora-testnet', 'base', 'ethereum', 'arbitrum', 'bsc'].includes(net);
    if (isEvm) {
      const evm = hashes.find((h) => typeof h.hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h.hash));
      if (evm?.hash) return evm.hash;
    }
    if (net.startsWith('near')) {
      const near = hashes.find((h) => typeof h.explorerUrl === 'string' && h.explorerUrl.includes('nearblocks'));
      if (near?.hash) return near.hash;
    }
    const nonInfra = hashes.find((h) => typeof h.explorerUrl === 'string' && !h.explorerUrl.includes('nearblocks') && !h.explorerUrl.includes('stellar.expert'));
    return nonInfra?.hash ?? hashes[0]?.hash ?? null;
  }

  private async verifyDelivery(row: DueRow, hashes: string[]): Promise<SettlementEvidence> {
    const t = row.target;
    if (!this.opts.verifiers || !t?.recipient || !/^[1-9]\d*$/.test(t.minAmountOut ?? '')) return { state: 'mismatch', reason: 'unsupported_network' };
    return this.opts.verifiers.verify({
      hashes, network: row.network, token: t.token ?? null, issuer: t.issuer ?? null, symbol: t.symbol ?? '', native: t.native === true,
      recipient: t.recipient, minAmount: BigInt(t.minAmountOut!), confirmations: t.confirmations ?? 1,
    });
  }

  private async followRoute(row: DueRow): Promise<boolean> {
    const st = await this.opts.intents!.status(row.destination, row.memo_id);
    const status = st.status.toUpperCase();
      if (status === 'SUCCESS') {
        const targetNet = row.target?.network ?? row.network;
        let tx = this.pickDestinationTx(st.swapDetails?.destinationChainTxHashes, targetNet);
        if (this.opts.verifiers) {
          const evidence = await this.verifyDelivery(row, (st.swapDetails?.destinationChainTxHashes ?? []).map((h) => h.hash));
          if (evidence.state === 'pending' && Date.now() - row.updated_at.getTime() <= (this.opts.routeStallSeconds ?? 21_600) * 1000) return false;
          if (evidence.state !== 'verified') {
            await this.pool.query("select ops.review_stellar_withdrawal($1, 'delivery_unverified')", [row.withdrawal_id]);
            await this.recordNote(row, 'WITHDRAWAL_REVIEW', 'Withdrawal under review', 'Our team is reviewing your withdrawal. Your funds remain protected.');
            await this.notify(row, 'REVIEW_REQUIRED');
            this.log.error({ withdrawalId: row.withdrawal_id, reason: evidence.state === 'mismatch' ? evidence.reason : 'stalled' }, 'routed withdrawal delivery not verified');
            return true;
          }
          tx = evidence.txHash;
        }
        const settled = await this.pool.query<{ s: string }>("select ops.settle_route_withdrawal($1, 'SUCCESS', $2, $3, null) as s", [
          row.withdrawal_id,
          tx,
          decimalOf(st.swapDetails?.amountOut, row.target?.decimals),
        ]);
        if (settled.rows[0]?.s !== 'OK') {
          this.log.error({ withdrawalId: row.withdrawal_id, result: settled.rows[0]?.s ?? 'UNKNOWN' }, 'routed withdrawal settlement rejected');
          return false;
        }
        await this.recordNote(row, 'WITHDRAWAL_COMPLETED', 'Withdrawal completed', 'Your withdrawal has been delivered.');
        await this.notify(row, 'COMPLETED');
        this.log.info({ withdrawalId: row.withdrawal_id }, 'routed withdrawal settled');
        return true;
      }
      if (status === 'REFUNDED') {
        const refunded = st.swapDetails?.refundedAmount;
        if (!refunded || !/^\d{1,40}$/.test(refunded)) {
          await this.pool.query("select ops.review_stellar_withdrawal($1, 'refund_unknown')", [row.withdrawal_id]);
          await this.recordNote(row, 'WITHDRAWAL_REVIEW', 'Withdrawal under review', 'Our team is reviewing your withdrawal. Your funds remain protected.');
          await this.notify(row, 'REVIEW_REQUIRED');
          return true;
        }
        const settled = await this.pool.query<{ s: string }>("select ops.settle_route_withdrawal($1, 'REFUNDED', null, null, $2) as s", [
          row.withdrawal_id,
          (BigInt(refunded) / 10n).toString(),
        ]);
        if (settled.rows[0]?.s !== 'OK') {
          this.log.error({ withdrawalId: row.withdrawal_id, result: settled.rows[0]?.s ?? 'UNKNOWN' }, 'routed withdrawal refund rejected');
          return false;
        }
        await this.recordNote(row, 'WITHDRAWAL_REFUNDED', 'Withdrawal refunded', 'Your withdrawal was refunded back to your balance.');
        await this.notify(row, 'REFUNDED');
        this.log.warn({ withdrawalId: row.withdrawal_id }, 'routed withdrawal refunded and returned');
        return true;
      }
      const stalled = Date.now() - row.updated_at.getTime() > (this.opts.routeStallSeconds ?? 21_600) * 1000;
      if (status === 'FAILED' || status === 'INCOMPLETE_DEPOSIT' || stalled) {
        await this.pool.query('select ops.review_stellar_withdrawal($1, $2)', [row.withdrawal_id, stalled ? 'route_stalled' : 'route_failed']);
        await this.recordNote(row, 'WITHDRAWAL_REVIEW', 'Withdrawal under review', 'Our team is reviewing your withdrawal. Your funds remain protected.');
        await this.notify(row, 'REVIEW_REQUIRED');
        this.log.error({ withdrawalId: row.withdrawal_id }, 'routed withdrawal needs review');
        return true;
      }
    return false;
  }

  private async start(row: DueRow, stroops: bigint, float: bigint): Promise<'started' | 'failed' | 'waiting'> {
    if (!this.chain.routes.includes(row.route)) return this.fail(row, 'route_unavailable');
    if (!StrKey.isValidEd25519PublicKey(row.destination) || row.destination === this.chain.funder) return this.fail(row, 'invalid_destination');
    if (row.route === 'intents' && (!row.memo_id || !this.opts.intents)) return this.fail(row, 'route_unavailable');
    const deadlineBufferMs = row.order_id ? 600_000 : 120_000;
    if (row.route === 'intents' && row.target?.deadline && !(Date.parse(row.target.deadline) > Date.now() + deadlineBufferMs)) return this.fail(row, 'quote_expired');
    const delivered = row.delivered_by_move === true;
    if (delivered && !this.chain.alternateHolder) return this.fail(row, 'route_unavailable');
    const dest = delivered ? (await this.chain.alternateHolder!(row.destination)) : await this.chain.holder(row.destination, row.route);
    if (!dest) return this.fail(row, 'route_unavailable');
    if (!dest.exists) return this.fail(row, 'destination_missing');
    let maxNative: bigint | undefined;
    if (!dest.trustline || !dest.authorized) {
      const other = !delivered && row.route === 'direct' && row.order_id ? await this.chain.alternateHolder?.(row.destination) : null;
      if (!other?.trustline || !other.authorized) return this.fail(row, 'no_trustline');
      const budget = await this.chain.alternateBudget!(stroops / 10n);
      if (budget === null) return this.fail(row, 'route_unavailable');
      if ((await this.chain.holder(this.chain.funder, 'direct')).native < budget + NATIVE_RESERVE) return this.fail(row, 'funder_unavailable');
      maxNative = budget;
    }
    if (delivered) {
      const held = await this.chain.alternateHolder!(this.chain.funder);
      if (!held?.authorized || held.usdc < stroops) return 'waiting';
    } else if (float < stroops) return this.fail(row, 'funder_unavailable');
    const memo = row.route === 'intents' ? { type: 'id' as const, value: row.memo_id! } : row.memo ? { type: 'text' as const, value: row.memo } : null;
    const built = await this.chain.build({ destination: row.destination, memo, stroops, ttlSeconds: this.opts.ttlSeconds, route: row.route, ...(delivered ? { delivered } : {}), ...(maxNative === undefined ? {} : { maxNative }) });
    const signed = await this.pool.query<{ s: string }>('select ops.sign_stellar_withdrawal($1, $2, $3, to_timestamp($4)) as s', [
      row.withdrawal_id,
      built.hash,
      built.envelope,
      built.validUntil,
    ]);
    if (signed.rows[0]?.s !== 'OK') return 'waiting';
    const sent = await this.chain.send(built.envelope);
    if (sent === 'pending' || sent === 'duplicate') await this.pool.query('select ops.mark_stellar_withdrawal_submitted($1)', [row.withdrawal_id]);
    this.log.info({ withdrawalId: row.withdrawal_id, sent }, 'stellar withdrawal sent');
    return 'started';
  }

  private async follow(row: DueRow): Promise<boolean> {
    const hash = row.tx_hash!;
    const status = await this.chain.status(hash);
    if (status.state === 'success') {
      const out = await this.pool.query<{ s: string }>('select ops.complete_stellar_withdrawal($1, $2, $3, $4) as s', [
        row.withdrawal_id,
        hash,
        status.ledger,
        (status.fee ?? 0n).toString(),
      ]);
      if (out.rows[0]?.s === 'OK') {
        if (row.route !== 'intents') {
          await this.recordNote(row, 'WITHDRAWAL_COMPLETED', 'Withdrawal completed', 'Your withdrawal has been delivered.');
        }
        await this.notify(row, row.route === 'intents' ? 'ROUTING' : 'COMPLETED');
      }
      this.log.info({ withdrawalId: row.withdrawal_id }, 'stellar withdrawal confirmed');
      return true;
    }
    if (status.state === 'failed') {
      await this.fail(row, 'tx_failed');
      return true;
    }
    const validUntil = row.valid_until ? Math.floor(row.valid_until.getTime() / 1000) : 0;
    if (status.closeTime > validUntil + this.opts.graceSeconds) {
      if (status.closeTime - validUntil <= this.opts.retentionSeconds) {
        await this.fail(row, 'expired');
      } else {
        await this.pool.query("select ops.review_stellar_withdrawal($1, 'outcome_unknown')", [row.withdrawal_id]);
        this.log.error({ withdrawalId: row.withdrawal_id }, 'stellar withdrawal outcome unknown; needs review');
      }
      return true;
    }
    const sent = await this.chain.send(row.envelope!);
    if (sent === 'pending' || sent === 'duplicate') {
      if (row.state === 'SIGNED') await this.pool.query('select ops.mark_stellar_withdrawal_submitted($1)', [row.withdrawal_id]);
      return false;
    }
    if (sent === 'rejected') {
      const again = await this.chain.status(hash);
      if (again.state === 'missing') {
        await this.fail(row, 'rejected');
        return true;
      }
    }
    return false;
  }

  private async fail(row: DueRow, reason: string): Promise<'failed'> {
    await withTx(this.pool, (c) => c.query('select ops.fail_stellar_withdrawal($1, $2)', [row.withdrawal_id, reason]));
    await this.recordNote(row, 'WITHDRAWAL_FAILED', 'Withdrawal failed', 'Could not be completed. Your funds were returned to your balance.');
    await this.notify(row, 'FAILED');
    this.log.warn({ withdrawalId: row.withdrawal_id, reason }, 'stellar withdrawal failed and released');
    return 'failed';
  }

  private async recordNote(row: DueRow, kind: string, title: string, body: string): Promise<void> {
    if (!row.uid) return;
    await this.pool
      .query("select ops.record_notification($1, $2, $3, $4, $5, '/activity', 'withdrawal', 'personal')", [
        row.uid,
        kind,
        row.withdrawal_id,
        title,
        body,
      ])
      .catch(() => undefined);
  }

  private async notify(row: DueRow, status: string): Promise<void> {
    if (this.opts.publisher && row.uid) {
      const terminal = status === 'COMPLETED' || status === 'FAILED' || status === 'REFUNDED' || status === 'REVIEW_REQUIRED';
      await publishUserEvents(this.opts.publisher, [
        { uid: row.uid, kind: 'withdrawal', id: row.withdrawal_id, status },
        ...(terminal ? [{ uid: row.uid, kind: 'notification' as const, id: row.withdrawal_id, status }] : []),
      ]);
    }
  }
}
