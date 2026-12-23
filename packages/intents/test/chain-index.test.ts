import { IndexError, syncChainIndex, type ChainIndexer, type IndexCursor, type IndexStore, type IndexedBlock, type IndexedEvent } from '../src/indexing';

const hashOf = (chain: string, block: number) => '0x' + (BigInt(block) * 7n + BigInt(chain.length)).toString(16);

class FakeChain implements ChainIndexer {
  readonly providerId = 'test-provider';
  readonly stream = 'test-stream';
  calls: Array<{ fromBlock: number; toBlock: number }> = [];

  constructor(
    private state: { head: number; fork: string; events: IndexedEvent[] },
    readonly startBlock = 100,
    readonly confirmations = 3,
  ) {}

  async head(): Promise<IndexedBlock> {
    return { blockNumber: this.state.head, blockHash: hashOf(this.state.fork, this.state.head) };
  }

  async blockHashAt(blockNumber: number): Promise<string | null> {
    if (blockNumber > this.state.head || blockNumber < 0) return null;
    return hashOf(this.state.fork, blockNumber);
  }

  async fetch(range: { fromBlock: number; toBlock: number }): Promise<IndexedEvent[]> {
    this.calls.push(range);
    return this.state.events
      .filter((event) => event.blockNumber >= range.fromBlock && event.blockNumber <= range.toBlock)
      .map((event) => ({ ...event, blockHash: hashOf(this.state.fork, event.blockNumber) }));
  }
}

class MemoryStore implements IndexStore {
  cursor: IndexCursor | null = null;
  events = new Map<string, IndexedEvent>();
  rewinds = 0;

  async readCursor(): Promise<IndexCursor | null> {
    return this.cursor;
  }

  async commit(input: {
    providerId: string;
    stream: string;
    events: readonly IndexedEvent[];
    cursor: IndexedBlock;
    headBlockNumber: number;
  }): Promise<number> {
    let written = 0;
    for (const event of input.events) {
      if (this.events.has(event.eventId)) continue;
      this.events.set(event.eventId, event);
      written += 1;
    }
    this.cursor = {
      providerId: input.providerId,
      stream: input.stream,
      blockNumber: input.cursor.blockNumber,
      blockHash: input.cursor.blockHash,
      headBlockNumber: input.headBlockNumber,
      reorgs: this.cursor?.reorgs ?? 0,
      updatedAt: new Date().toISOString(),
    };
    return written;
  }

  async rewind(input: { providerId: string; stream: string; toBlock: number; blockHash: string }): Promise<number> {
    let removed = 0;
    for (const [id, event] of [...this.events]) {
      if (event.blockNumber > input.toBlock) {
        this.events.delete(id);
        removed += 1;
      }
    }
    this.rewinds += 1;
    this.cursor = {
      providerId: input.providerId,
      stream: input.stream,
      blockNumber: input.toBlock,
      blockHash: input.blockHash,
      headBlockNumber: this.cursor?.headBlockNumber ?? 0,
      reorgs: (this.cursor?.reorgs ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    return removed;
  }

  async countEvents(): Promise<number> {
    return this.events.size;
  }
}

const note = (block: number, id: string): IndexedEvent => ({
  eventId: id,
  blockNumber: block,
  blockHash: '0x0',
  txHash: '0xaa',
  eventKey: '0x1',
  payload: ['0x5'],
});

test('indexes only settled blocks and stops at the confirmation depth', async () => {
  const state = { head: 120, fork: 'a', events: [note(101, '0x1'), note(118, '0x2'), note(119, '0x3')] };
  const chain = new FakeChain(state);
  const store = new MemoryStore();
  const result = await syncChainIndex(chain, store, { batchBlocks: 50 });
  expect(result.toBlock).toBe(117);
  expect(result.ingested).toBe(1);
  expect(store.events.has('0x2')).toBe(false);
  expect(store.cursor?.blockNumber).toBe(117);
});

test('resumes from the stored cursor after a restart and never re-reads old blocks', async () => {
  const state = { head: 200, fork: 'a', events: [note(101, '0x1'), note(150, '0x2')] };
  const chain = new FakeChain(state);
  const store = new MemoryStore();
  await syncChainIndex(chain, store, { batchBlocks: 50 });
  const first = chain.calls.length;
  state.head = 220;
  state.events.push(note(205, '0x3'));
  const second = await syncChainIndex(chain, store, { batchBlocks: 50 });
  expect(second.fromBlock).toBe(198);
  expect(chain.calls.slice(first).every((call) => call.fromBlock >= 198)).toBe(true);
  expect(store.events.size).toBe(3);
});

test('ignores duplicate events when a range is replayed', async () => {
  const state = { head: 150, fork: 'a', events: [note(101, '0x1')] };
  const store = new MemoryStore();
  await syncChainIndex(new FakeChain(state), store, { batchBlocks: 50 });
  store.cursor = { ...store.cursor!, blockNumber: 100, blockHash: hashOf('a', 100) };
  const replay = await syncChainIndex(new FakeChain(state), store, { batchBlocks: 50 });
  expect(replay.ingested).toBe(0);
  expect(store.events.size).toBe(1);
});

test('rewinds and re-ingests when the chain reorganises under the cursor', async () => {
  const state = { head: 200, fork: 'a', events: [note(150, '0x1'), note(190, '0x2')] };
  const chain = new FakeChain(state);
  const store = new MemoryStore();
  await syncChainIndex(chain, store, { batchBlocks: 100 });
  expect(store.events.size).toBe(2);
  state.fork = 'bb';
  state.events = [note(150, '0x1'), note(190, '0x9')];
  const after = await syncChainIndex(chain, store, { batchBlocks: 100 });
  expect(after.rewound).toBeGreaterThan(0);
  expect(store.rewinds).toBe(1);
  expect(store.events.has('0x2')).toBe(false);
  expect(store.events.has('0x9')).toBe(true);
  expect(store.cursor?.blockHash).toBe(hashOf('bb', store.cursor!.blockNumber));
});

test('re-anchors to the canonical chain once and then resumes forward', async () => {
  const state = { head: 5_000, fork: 'a', events: [note(4_000, '0x1'), note(4_990, '0x2')] };
  const chain = new FakeChain(state);
  const store = new MemoryStore();
  await syncChainIndex(chain, store, { batchBlocks: 5_000 });
  expect(store.events.size).toBe(2);
  state.fork = 'cc';
  state.events = [note(4_000, '0x1'), note(4_990, '0x7')];
  const first = await syncChainIndex(chain, store, { batchBlocks: 5_000, maxRewindBlocks: 64 });
  expect(first.rewound).toBe(1);
  expect(store.rewinds).toBe(1);
  expect(store.events.has('0x2')).toBe(false);
  expect(store.events.has('0x7')).toBe(true);
  const second = await syncChainIndex(chain, store, { batchBlocks: 5_000, maxRewindBlocks: 64 });
  expect(second.rewound).toBe(0);
  expect(store.rewinds).toBe(1);
});

test('refuses to guess when a reorganisation reaches before the indexed range', async () => {
  const state = { head: 150, fork: 'a', events: [] as IndexedEvent[] };
  const chain = new FakeChain(state, 100, 3);
  const store = new MemoryStore();
  await syncChainIndex(chain, store, { batchBlocks: 100 });
  store.cursor = { ...store.cursor!, blockNumber: 101, blockHash: hashOf('zz', 101) };
  await expect(syncChainIndex(chain, store, { maxRewindBlocks: 64 })).rejects.toMatchObject({ code: 'REORG_TOO_DEEP' });
});

test('reports an unreachable chain instead of advancing the cursor', async () => {
  const chain = new FakeChain({ head: 200, fork: 'a', events: [] });
  chain.head = async () => {
    throw new Error('rpc down');
  };
  const store = new MemoryStore();
  await expect(syncChainIndex(chain, store)).rejects.toMatchObject({ code: 'HEAD_UNAVAILABLE' });
  expect(store.cursor).toBeNull();
});

test('walks forward in bounded batches so one pass cannot stall on a long backlog', async () => {
  const state = { head: 10_000, fork: 'a', events: [] as IndexedEvent[] };
  const chain = new FakeChain(state);
  const store = new MemoryStore();
  const result = await syncChainIndex(chain, store, { batchBlocks: 1_000, maxBatches: 3 });
  expect(chain.calls).toHaveLength(3);
  expect(result.caughtUp).toBe(false);
  expect(store.cursor?.blockNumber).toBe(3_099);
});
