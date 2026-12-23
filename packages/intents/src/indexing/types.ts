export interface IndexedBlock {
  blockNumber: number;
  blockHash: string;
}

export interface IndexedEvent extends IndexedBlock {
  eventId: string;
  txHash: string;
  eventKey: string;
  payload: string[];
}

export interface IndexCursor extends IndexedBlock {
  providerId: string;
  stream: string;
  headBlockNumber: number;
  reorgs: number;
  updatedAt: string;
}

export interface ChainIndexer {
  readonly providerId: string;
  readonly stream: string;
  readonly startBlock: number;
  readonly confirmations: number;
  head(): Promise<IndexedBlock>;
  blockHashAt(blockNumber: number): Promise<string | null>;
  fetch(range: { fromBlock: number; toBlock: number }): Promise<IndexedEvent[]>;
}

export interface IndexStore {
  readCursor(providerId: string, stream: string): Promise<IndexCursor | null>;
  commit(input: {
    providerId: string;
    stream: string;
    events: readonly IndexedEvent[];
    cursor: IndexedBlock;
    headBlockNumber: number;
  }): Promise<number>;
  rewind(input: { providerId: string; stream: string; toBlock: number; blockHash: string }): Promise<number>;
  countEvents(providerId: string, stream: string): Promise<number>;
}

export interface IndexSyncResult {
  stream: string;
  fromBlock: number;
  toBlock: number;
  ingested: number;
  rewound: number;
  caughtUp: boolean;
}

export class IndexError extends Error {
  constructor(readonly code: 'HEAD_UNAVAILABLE' | 'FETCH_FAILED' | 'STORE_FAILED' | 'REORG_TOO_DEEP', message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'IndexError';
  }
}
