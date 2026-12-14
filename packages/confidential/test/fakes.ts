import { createHash } from 'node:crypto';
import type { ChainEvent, EventPage, LedgerInfo, RawTransactionPage, RpcProvider, SendResult, SimulationResult, TxLookup } from '../src/rpc';
import type { BuiltTx, InvocationRequest, TxFactory } from '../src/soroban';

interface FakeTx {
  request: InvocationRequest;
  source: string;
  sequence: string;
  maxTime: number;
  signed?: boolean;
}

export class FakeChain {
  ledger = 1_000;
  closeTime = 1_700_000_000;
  included = new Map<string, { status: 'SUCCESS' | 'FAILED'; ledger: number }>();
  balances = new Map<string, bigint>();
  sequences = new Map<string, bigint>();
  dropAll = false;
  holdInclusion = false;
  held: Array<{ hash: string; tx: FakeTx }> = [];
  pendingSequences = new Map<string, bigint>();
  applied: string[] = [];
  events: ChainEvent[] = [];
  tokenBalances = new Map<string, bigint>();
  transactions: RawTransactionPage['transactions'] = [];
  poolCap: bigint | null = 10n ** 18n;

  advance(ledgers: number, seconds = ledgers * 5): void {
    this.ledger += ledgers;
    this.closeTime += seconds;
  }

  accept(hash: string, tx: FakeTx): SendResult {
    if (this.included.has(hash)) return { status: 'DUPLICATE', hash };
    if (tx.maxTime < this.closeTime) return { status: 'ERROR', hash, error: 'txTooLate' };
    const expected = (this.pendingSequences.get(tx.source) ?? this.sequences.get(tx.source) ?? 0n) + 1n;
    if (BigInt(tx.sequence) + 1n !== expected) return { status: 'ERROR', hash, error: 'txBadSeq' };
    if (this.dropAll) return { status: 'PENDING', hash };
    if (this.holdInclusion) {
      this.pendingSequences.set(tx.source, expected);
      this.held.push({ hash, tx });
      return { status: 'PENDING', hash };
    }
    this.sequences.set(tx.source, expected);
    const status = tx.request.fn === 'fails_on_chain' ? 'FAILED' : 'SUCCESS';
    this.included.set(hash, { status, ledger: this.ledger + 1 });
    if (status === 'SUCCESS') this.applied.push(tx.request.args.join(','));
    this.balances.set(tx.source, (this.balances.get(tx.source) ?? 0n) - 100n);
    return { status: 'PENDING', hash };
  }
}

export function includeHeld(chain: FakeChain): void {
  const held = chain.held.splice(0);
  chain.pendingSequences.clear();
  chain.holdInclusion = false;
  for (const { hash, tx } of held) chain.accept(hash, tx);
}

export interface FaultPlan {
  down?: boolean;
  throwAfterAcceptOnce?: boolean;
  blindTo?: Set<string>;
  staleLedger?: number;
  eventsFrom?: number;
  noDiagnostics?: boolean;
}

export class FakeRpc implements RpcProvider {
  sends = 0;

  constructor(readonly name: string, private readonly chain: FakeChain, readonly faults: FaultPlan = {}) {}

  private check(): void {
    if (this.faults.down) throw new Error(`${this.name} is down`);
  }

  async latestLedger(): Promise<LedgerInfo> {
    this.check();
    const sequence = this.faults.staleLedger ?? this.chain.ledger;
    return { sequence, closeTime: this.chain.closeTime };
  }

  async simulate(txXdr: string): Promise<SimulationResult> {
    this.check();
    const tx = JSON.parse(txXdr) as FakeTx;
    if (tx.request.fn === 'fails_simulation') return { ok: false, error: 'HostError: Error(Contract, #3506)' };
    if (tx.request.fn === 'fails_cap') return { ok: false, error: 'HostError: Error(Contract, #3428)\nEvent log: deposit refused' };
    return { ok: true, assembledXdr: txXdr };
  }

  async send(signedXdr: string): Promise<SendResult> {
    this.check();
    this.sends += 1;
    const tx = JSON.parse(signedXdr) as FakeTx;
    const hash = createHash('sha256').update(signedXdr).digest('hex');
    const result = this.chain.accept(hash, tx);
    if (this.faults.throwAfterAcceptOnce) {
      this.faults.throwAfterAcceptOnce = false;
      throw new Error(`${this.name} connection reset after accepting`);
    }
    return result;
  }

  async getTransaction(hash: string): Promise<TxLookup> {
    this.check();
    if (this.faults.blindTo?.has(hash)) return { status: 'NOT_FOUND' };
    const found = this.chain.included.get(hash);
    return found ? { status: found.status, ledger: found.ledger } : { status: 'NOT_FOUND' };
  }

  async balance(account: string): Promise<bigint> {
    this.check();
    return this.chain.balances.get(account) ?? 0n;
  }

  async contractBalance(asset: string, holder: string): Promise<{ amount: bigint; ledger: number }> {
    this.check();
    return { amount: this.chain.tokenBalances.get(`${asset}:${holder}`) ?? 0n, ledger: this.chain.ledger };
  }

  async sequence(account: string): Promise<string> {
    this.check();
    return (this.chain.sequences.get(account) ?? 0n).toString();
  }

  async transactions(startLedger: number, endLedger: number): Promise<RawTransactionPage> {
    this.check();
    const latest = this.faults.staleLedger ?? this.chain.ledger;
    const oldest = this.faults.eventsFrom ?? 1;
    const transactions = this.chain.transactions
      .filter((t) => t.ledger >= startLedger && t.ledger <= Math.min(endLedger, latest))
      .map((t) => ({ ...t, diagnosticEventsXdr: this.faults.noDiagnostics ? [] : t.diagnosticEventsXdr }));
    return { transactions, latestLedger: latest, oldestLedger: oldest };
  }

  async rawTransaction(hash: string): Promise<RawTransactionPage['transactions'][number] | undefined> {
    this.check();
    const t = this.chain.transactions.find((x) => x.txHash === hash);
    return t && { ...t, diagnosticEventsXdr: this.faults.noDiagnostics ? [] : t.diagnosticEventsXdr };
  }

  async poolCap(_token: string): Promise<{ cap: bigint | null; ledger: number }> {
    this.check();
    return { cap: this.chain.poolCap, ledger: this.chain.ledger };
  }

  async events(contracts: string[], startLedger: number, endLedger: number): Promise<EventPage> {
    this.check();
    const latest = this.faults.staleLedger ?? this.chain.ledger;
    const oldest = this.faults.eventsFrom ?? 1;
    if (startLedger < oldest) throw new Error(`startLedger ${startLedger} is before the oldest retained ledger ${oldest}`);
    const events = this.chain.events.filter(
      (e) => contracts.includes(e.contract) && e.ledger >= startLedger && e.ledger <= Math.min(endLedger, latest),
    );
    return { events, latestLedger: latest, oldestLedger: oldest };
  }
}

export class FakeFactory implements TxFactory {
  build(request: InvocationRequest, source: string, sequence: string, maxTime: number): BuiltTx {
    const xdr = JSON.stringify({ request, source, sequence, maxTime });
    return { xdr, hash: createHash('sha256').update(xdr).digest('hex') };
  }

  sign(assembledXdr: string, builtXdr: string): BuiltTx {
    if (assembledXdr !== builtXdr) throw new Error('assembled transaction differs from the built one');
    const tx = JSON.parse(assembledXdr) as FakeTx;
    const xdr = JSON.stringify({ ...tx, signed: true });
    return { xdr, hash: createHash('sha256').update(xdr).digest('hex') };
  }
}
