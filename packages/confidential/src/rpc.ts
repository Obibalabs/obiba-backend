export type TxStatus = 'SUCCESS' | 'FAILED' | 'NOT_FOUND';

export interface LedgerInfo {
  sequence: number;
  closeTime: number;
}

export interface SendResult {
  status: 'PENDING' | 'DUPLICATE' | 'TRY_AGAIN_LATER' | 'ERROR';
  hash: string;
  error?: string;
}

export interface TxLookup {
  status: TxStatus;
  ledger?: number;
  error?: string;
}

export interface ChainEvent {
  id: string;
  ledger: number;
  contract: string;
  topics: string[];
  value: string;
  txHash: string;
  closedAt: number;
}

export interface EventPage {
  events: ChainEvent[];
  latestLedger: number;
  oldestLedger: number;
}

export interface SimulationResult {
  ok: boolean;
  error?: string;
  assembledXdr?: string;
}

export interface RawTransactionPage {
  transactions: {
    txHash: string;
    status: string;
    ledger: number;
    createdAt: number;
    envelopeXdr: string;
    diagnosticEventsXdr: string[];
  }[];
  latestLedger: number;
  oldestLedger: number;
}

export interface RpcProvider {
  readonly name: string;
  latestLedger(): Promise<LedgerInfo>;
  simulate(txXdr: string): Promise<SimulationResult>;
  send(signedXdr: string): Promise<SendResult>;
  getTransaction(hash: string): Promise<TxLookup>;
  balance(account: string): Promise<bigint>;
  contractBalance(asset: string, holder: string): Promise<{ amount: bigint; ledger: number }>;
  sequence(account: string): Promise<string>;
  events(contracts: string[], startLedger: number, endLedger: number): Promise<EventPage>;
  transactions(startLedger: number, endLedger: number): Promise<RawTransactionPage>;
  rawTransaction(hash: string): Promise<RawTransactionPage['transactions'][number] | undefined>;
  poolCap(token: string): Promise<{ cap: bigint | null; ledger: number }>;
}

export class RpcUnavailable extends Error {}

export class RpcPool {
  private active = 0;

  constructor(readonly providers: RpcProvider[], private readonly onFailover: (from: string, to: string, error: unknown) => void = () => {}) {
    if (providers.length === 0) throw new Error('at least one RPC provider is required');
  }

  get current(): RpcProvider {
    return this.providers[this.active]!;
  }

  async call<T>(op: (rpc: RpcProvider) => Promise<T>): Promise<T> {
    let last: unknown;
    for (let i = 0; i < this.providers.length; i++) {
      const index = (this.active + i) % this.providers.length;
      const rpc = this.providers[index]!;
      try {
        const result = await op(rpc);
        if (index !== this.active) {
          this.onFailover(this.current.name, rpc.name, last);
          this.active = index;
        }
        return result;
      } catch (error) {
        last = error;
      }
    }
    throw new RpcUnavailable(`all RPC providers failed: ${String(last)}`);
  }

  async lookupEverywhere(hash: string): Promise<{ status: TxStatus; seenBy: string[]; answered: number; ledger?: number; error?: string }> {
    const seenBy: string[] = [];
    let answered = 0;
    let found: TxLookup | undefined;
    for (const rpc of this.providers) {
      try {
        const r = await rpc.getTransaction(hash);
        answered += 1;
        if (r.status !== 'NOT_FOUND') {
          seenBy.push(rpc.name);
          found = found ?? r;
        }
      } catch {
        continue;
      }
    }
    if (found) return { status: found.status, seenBy, answered, ledger: found.ledger, error: found.error };
    return { status: 'NOT_FOUND', seenBy, answered };
  }
}
