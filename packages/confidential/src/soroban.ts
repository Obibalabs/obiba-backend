import {
  Account,
  Address,
  Contract,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import type { RelaySigner } from './signer';
import type { ChainEvent, EventPage, LedgerInfo, RawTransactionPage, RpcProvider, SendResult, SimulationResult, TxLookup } from './rpc';

export const BASE_RESERVE = 5_000_000n;

export function spendable(entry: xdr.AccountEntry): bigint {
  const wire = entry.toXdrObject();
  let selling = 0n;
  let sponsoring = 0;
  let sponsored = 0;
  if (wire.ext.v === 1) {
    selling = BigInt(wire.ext.v1.liabilities.selling);
    if (wire.ext.v1.ext.v === 2) {
      sponsoring = wire.ext.v1.ext.v2.numSponsoring;
      sponsored = wire.ext.v1.ext.v2.numSponsored;
    }
  }
  const reserve = BigInt(2 + wire.numSubEntries + sponsoring - sponsored) * BASE_RESERVE;
  const free = BigInt(wire.balance) - reserve - selling;
  return free > 0n ? free : 0n;
}

export class SorobanRpcProvider implements RpcProvider {
  private readonly server: rpc.Server;

  constructor(
    readonly name: string,
    private readonly url: string,
    private readonly networkPassphrase: string,
    private readonly viewSource = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
  ) {
    this.server = new rpc.Server(url, { allowHttp: url.startsWith('http://'), timeout: 5_000 });
  }

  async checkNetwork(): Promise<void> {
    if ((await this.server.getNetwork()).passphrase !== this.networkPassphrase) throw new Error('RPC network mismatch');
  }

  async contractBalance(asset: string, holder: string): Promise<{ amount: bigint; ledger: number }> {
    const tx = new TransactionBuilder(new Account(this.viewSource, '0'), { fee: '100', networkPassphrase: this.networkPassphrase })
      .addOperation(new Contract(asset).call('balance', Address.fromString(holder).toScVal()))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error('balance simulation failed');
    return { amount: BigInt(scValToNative(sim.result.retval) as bigint), ledger: sim.latestLedger };
  }

  private async raw<T>(method: string, params: unknown): Promise<T> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'obiba-confidential/1' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`RPC ${method} returned ${res.status}`);
    const body = (await res.json()) as { result?: T; error?: unknown };
    if (body.error !== undefined || body.result === undefined) throw new Error(`RPC ${method} failed`);
    return body.result;
  }

  async transactions(startLedger: number, endLedger: number): Promise<RawTransactionPage> {
    type Wire = { transactions: { txHash: string; status: string; ledger: number; createdAt: number | string; envelopeXdr: string; diagnosticEventsXdr?: string[] }[]; latestLedger: number; oldestLedger: number; cursor?: string };
    const out: RawTransactionPage['transactions'] = [];
    let cursor: string | undefined;
    let latestLedger = 0;
    let oldestLedger = 0;
    for (;;) {
      const page = await this.raw<Wire>('getTransactions', cursor ? { pagination: { cursor, limit: 200 } } : { startLedger, pagination: { limit: 200 } });
      latestLedger = page.latestLedger;
      oldestLedger = Math.max(oldestLedger, page.oldestLedger);
      for (const t of page.transactions) {
        if (t.ledger > endLedger) return { transactions: out, latestLedger, oldestLedger };
        out.push({ txHash: t.txHash, status: t.status, ledger: t.ledger, createdAt: Number(t.createdAt), envelopeXdr: t.envelopeXdr, diagnosticEventsXdr: t.diagnosticEventsXdr ?? [] });
      }
      if (page.transactions.length < 200) break;
      if (!page.cursor || page.cursor === cursor) throw new Error('RPC transaction pagination did not advance');
      cursor = page.cursor;
    }
    return { transactions: out, latestLedger, oldestLedger };
  }

  async rawTransaction(hash: string): Promise<RawTransactionPage['transactions'][number] | undefined> {
    const t = await this.raw<{ status: string; ledger?: number; createdAt?: number | string; envelopeXdr?: string; diagnosticEventsXdr?: string[] }>('getTransaction', { hash });
    if (t.status === 'NOT_FOUND' || !t.envelopeXdr) return undefined;
    return { txHash: hash, status: t.status, ledger: t.ledger ?? 0, createdAt: Number(t.createdAt ?? 0), envelopeXdr: t.envelopeXdr, diagnosticEventsXdr: t.diagnosticEventsXdr ?? [] };
  }

  async poolCap(token: string): Promise<{ cap: bigint | null; ledger: number }> {
    const tx = new TransactionBuilder(new Account(this.viewSource, '0'), { fee: '100', networkPassphrase: this.networkPassphrase })
      .addOperation(new Contract(token).call('pilot_policy'))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error('policy simulation failed');
    const policy = scValToNative(sim.result.retval) as { cap?: bigint | null };
    return { cap: policy.cap === undefined || policy.cap === null ? null : BigInt(policy.cap), ledger: sim.latestLedger };
  }

  async latestLedger(): Promise<LedgerInfo> {
    const latest = await this.server.getLatestLedger();
    return this.ledgerAt(latest.sequence);
  }

  async ledgerAt(sequence: number): Promise<LedgerInfo> {
    const page = await this.server.getLedgers({ startLedger: sequence, pagination: { limit: 1 } });
    const ledger = page.ledgers[0];
    const closeTime = Number(ledger?.ledgerCloseTime);
    if (ledger?.sequence !== sequence || !Number.isSafeInteger(closeTime) || closeTime <= 0) throw new Error('indexed ledger close time unavailable');
    return { sequence, closeTime };
  }

  async simulate(txXdr: string): Promise<SimulationResult> {
    const tx = TransactionBuilder.fromXDR(txXdr, this.networkPassphrase);
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) return { ok: false, error: sim.error };
    if (rpc.Api.isSimulationRestore(sim)) return { ok: false, error: 'simulation requires a ledger entry restore' };
    return { ok: true, assembledXdr: rpc.assembleTransaction(tx as never, sim).build().toXDR() };
  }

  async send(signedXdr: string): Promise<SendResult> {
    const tx = TransactionBuilder.fromXDR(signedXdr, this.networkPassphrase);
    const r = await this.server.sendTransaction(tx);
    return { status: r.status, hash: r.hash, error: r.errorResult?.toXDR('base64') };
  }

  async getTransaction(hash: string): Promise<TxLookup> {
    const r = await this.server.getTransaction(hash);
    if (r.status === rpc.Api.GetTransactionStatus.SUCCESS) return { status: 'SUCCESS', ledger: r.ledger };
    if (r.status === rpc.Api.GetTransactionStatus.FAILED) {
      return { status: 'FAILED', ledger: r.ledger, error: r.resultXdr?.toXDR('base64') };
    }
    return { status: 'NOT_FOUND' };
  }

  async balance(account: string): Promise<bigint> {
    return spendable(await this.server.getAccountEntry(account));
  }

  async sequence(account: string): Promise<string> {
    return (await this.server.getAccount(account)).sequenceNumber();
  }

  async events(contracts: string[], startLedger: number, endLedger: number): Promise<EventPage> {
    const out: ChainEvent[] = [];
    let cursor: string | undefined;
    let latestLedger = 0;
    let oldestLedger = 0;
    for (;;) {
      const page = await this.server.getEvents(
        cursor
          ? { filters: [{ type: 'contract', contractIds: contracts }], cursor, limit: 1000 }
          : { filters: [{ type: 'contract', contractIds: contracts }], startLedger, endLedger: endLedger + 1, limit: 1000 },
      );
      latestLedger = page.latestLedger;
      oldestLedger = Math.max(oldestLedger, page.oldestLedger);
      for (const e of page.events) {
        if (e.ledger > endLedger) return { events: out, latestLedger, oldestLedger };
        if (e.inSuccessfulContractCall === false) continue;
        out.push({
          id: e.id,
          ledger: e.ledger,
          contract: e.contractId?.toString() ?? '',
          topics: e.topic.map((t) => t.toXDR('base64')),
          value: e.value.toXDR('base64'),
          txHash: e.txHash,
          closedAt: Math.floor(new Date(e.ledgerClosedAt).getTime() / 1000),
        });
      }
      if (page.events.length < 1000) break;
      if (!page.cursor || page.cursor === cursor) throw new Error('RPC event pagination did not advance');
      cursor = page.cursor;
    }
    return { events: out, latestLedger, oldestLedger };
  }
}

export interface InvocationRequest {
  contract: string;
  fn: string;
  args: string[];
  auth: string[];
}

export interface BuiltTx {
  xdr: string;
  hash: string;
}

export interface TxFactory {
  build(request: InvocationRequest, source: string, sequence: string, maxTime: number): BuiltTx;
  sign(assembledXdr: string, builtXdr: string): BuiltTx | Promise<BuiltTx>;
}

export class AssemblyRejected extends Error {}

export class SorobanTxFactory implements TxFactory {
  constructor(
    private readonly signer: RelaySigner,
    private readonly networkPassphrase: string,
    private readonly fee = '1000000',
    private readonly maxFee = 50_000_000n,
  ) {}

  build(request: InvocationRequest, source: string, sequence: string, maxTime: number): BuiltTx {
    const op = Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(request.contract).toScAddress(),
          functionName: request.fn,
          args: request.args.map((a) => xdr.ScVal.fromXDR(a, 'base64')),
        }),
      ),
      auth: request.auth.map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, 'base64')),
    });
    const tx = new TransactionBuilder(new Account(source, sequence), {
      fee: this.fee,
      networkPassphrase: this.networkPassphrase,
      timebounds: { minTime: 0, maxTime },
    })
      .addOperation(op)
      .build();
    return { xdr: tx.toXDR(), hash: Buffer.from(tx.hash()).toString('hex') };
  }

  async sign(assembledXdr: string, builtXdr: string): Promise<BuiltTx> {
    const tx = TransactionBuilder.fromXDR(assembledXdr, this.networkPassphrase) as Transaction;
    const built = TransactionBuilder.fromXDR(builtXdr, this.networkPassphrase) as Transaction;
    if (tx.source !== built.source || tx.sequence !== built.sequence) throw new AssemblyRejected('source or sequence changed');
    if (JSON.stringify(tx.timeBounds) !== JSON.stringify(built.timeBounds)) throw new AssemblyRejected('time bounds changed');
    if (tx.operations.length !== 1 || built.operations.length !== 1) throw new AssemblyRejected('operation count changed');
    const op = tx.operations[0] as Operation.InvokeHostFunction;
    const want = built.operations[0] as Operation.InvokeHostFunction;
    if (op.type !== 'invokeHostFunction' || op.source !== want.source || op.func.toXDR('base64') !== want.func.toXDR('base64')) {
      throw new AssemblyRejected('invocation changed');
    }
    const auth = (op.auth ?? []).map((a) => a.toXDR('base64'));
    const wantAuth = (want.auth ?? []).map((a) => a.toXDR('base64'));
    if (JSON.stringify(auth) !== JSON.stringify(wantAuth)) throw new AssemblyRejected('authorization changed');
    if (BigInt(tx.fee) > this.maxFee) throw new AssemblyRejected(`fee ${tx.fee} exceeds the cap ${this.maxFee}`);
    if (tx.source !== this.signer.account) throw new AssemblyRejected('source is not the relayer account');
    const signature = await this.signer.signHash(tx.hash());
    tx.addSignature(this.signer.account, signature.toString('base64'));
    return { xdr: tx.toXDR(), hash: Buffer.from(tx.hash()).toString('hex') };
  }
}
