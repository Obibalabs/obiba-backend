import { IndexError, type ChainIndexer, type IndexStore, type IndexSyncResult } from './types';

export interface IndexSyncOptions {
  batchBlocks?: number;
  maxBatches?: number;
  maxRewindBlocks?: number;
}

const DEFAULT_BATCH_BLOCKS = 2_000;
const DEFAULT_MAX_BATCHES = 8;
const DEFAULT_MAX_REWIND = 512;

export async function syncChainIndex(
  indexer: ChainIndexer,
  store: IndexStore,
  options: IndexSyncOptions = {},
): Promise<IndexSyncResult> {
  const batchBlocks = Math.max(1, options.batchBlocks ?? DEFAULT_BATCH_BLOCKS);
  const maxBatches = Math.max(1, options.maxBatches ?? DEFAULT_MAX_BATCHES);
  const maxRewind = Math.max(indexer.confirmations, options.maxRewindBlocks ?? DEFAULT_MAX_REWIND);

  const head = await indexer.head().catch((error: unknown) => {
    throw new IndexError('HEAD_UNAVAILABLE', 'chain head unavailable', { cause: error });
  });
  const settled = head.blockNumber - indexer.confirmations;
  const cursor = await store.readCursor(indexer.providerId, indexer.stream);

  let rewound = 0;
  let from = cursor === null ? indexer.startBlock : cursor.blockNumber + 1;

  if (cursor !== null && cursor.blockHash !== '') {
    const canonical = await indexer.blockHashAt(cursor.blockNumber);
    if (canonical === null || canonical.toLowerCase() !== cursor.blockHash.toLowerCase()) {
      const window = Math.min(maxRewind, Math.max(indexer.confirmations * 4, 1));
      const target = cursor.blockNumber - window;
      if (target < indexer.startBlock - 1) {
        throw new IndexError('REORG_TOO_DEEP', 'chain reorganisation reaches before the indexed range');
      }
      const targetHash = target < indexer.startBlock ? '' : ((await indexer.blockHashAt(target)) ?? '');
      rewound = await store
        .rewind({ providerId: indexer.providerId, stream: indexer.stream, toBlock: target, blockHash: targetHash })
        .catch((error: unknown) => {
          throw new IndexError('STORE_FAILED', 'index rewind failed', { cause: error });
        });
      from = target + 1;
    }
  }

  if (from < indexer.startBlock) from = indexer.startBlock;

  let ingested = 0;
  let to = from - 1;
  for (let batch = 0; batch < maxBatches && from <= settled; batch += 1) {
    const upper = Math.min(settled, from + batchBlocks - 1);
    const events = await indexer.fetch({ fromBlock: from, toBlock: upper }).catch((error: unknown) => {
      throw new IndexError('FETCH_FAILED', 'chain events unavailable', { cause: error });
    });
    const blockHash = await indexer.blockHashAt(upper);
    if (blockHash === null || blockHash === '') throw new IndexError('FETCH_FAILED', 'chain block unavailable');
    ingested += await store
      .commit({
        providerId: indexer.providerId,
        stream: indexer.stream,
        events,
        cursor: { blockNumber: upper, blockHash },
        headBlockNumber: head.blockNumber,
      })
      .catch((error: unknown) => {
        throw new IndexError('STORE_FAILED', 'index write failed', { cause: error });
      });
    to = upper;
    from = upper + 1;
  }

  return {
    stream: indexer.stream,
    fromBlock: cursor === null ? indexer.startBlock : cursor.blockNumber + 1 - rewound,
    toBlock: to,
    ingested,
    rewound,
    caughtUp: from > settled,
  };
}
