import { hash } from 'starknet';
import { hexEquals, normalizeHex } from './assets';
import type { RpcStarknetClient } from './rpc';
import { STRK20_ENCRYPTED_NOTE_SELECTOR } from './strk20-sepolia';
import type { Strk20Pool } from './strk20-pool';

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

const NOTE_USED = hash.getSelectorFromName('NoteUsed');

type IndexerChain = Pick<RpcStarknetClient, 'getBlockNumber' | 'getBlockHashAt' | 'getEvents'>;

export const STRK20_NOTE_STREAM = 'strk20-notes';

export class Strk20NoteIndexer {
  readonly providerId = 'starknet-strk20';
  readonly stream = STRK20_NOTE_STREAM;

  constructor(
    private readonly chain: IndexerChain,
    private readonly witness: IndexerChain,
    private readonly pool: Strk20Pool,
    readonly startBlock: number,
    readonly confirmations = 10,
  ) {
    if (chain === witness) throw new Error('STRK20 requires independent RPC providers');
    if (!Number.isSafeInteger(startBlock) || startBlock < 0) throw new Error('Invalid STRK20 index start');
  }

  async head(): Promise<IndexedBlock> {
    const [primary, independent] = await Promise.all([this.chain.getBlockNumber(), this.witness.getBlockNumber()]);
    const blockNumber = Math.min(primary, independent);
    const blockHash = await this.blockHashAt(blockNumber);
    if (blockHash === null) throw new Error('STRK20 index head unavailable');
    return { blockNumber, blockHash };
  }

  async blockHashAt(blockNumber: number): Promise<string | null> {
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) return null;
    const [primary, independent] = await Promise.all([
      this.chain.getBlockHashAt(blockNumber).catch(() => null),
      this.witness.getBlockHashAt(blockNumber).catch(() => null),
    ]);
    if (!primary || !independent || !hexEquals(primary, independent)) return null;
    return normalizeHex(primary);
  }

  async fetch(range: { fromBlock: number; toBlock: number }): Promise<IndexedEvent[]> {
    const keys = [[normalizeHex(STRK20_ENCRYPTED_NOTE_SELECTOR), normalizeHex(NOTE_USED)]];
    const [primary, independent] = await Promise.all([
      this.chain.getEvents({ address: this.pool.address, fromBlock: range.fromBlock, toBlock: range.toBlock, keys }),
      this.witness.getEvents({ address: this.pool.address, fromBlock: range.fromBlock, toBlock: range.toBlock, keys }),
    ]);
    if (primary.length !== independent.length) throw new Error('STRK20 index providers disagree');
    const events: IndexedEvent[] = [];
    for (let i = 0; i < primary.length; i += 1) {
      const event = primary[i]!;
      const other = independent[i]!;
      const blockNumber = event.blockNumber;
      if (
        typeof blockNumber !== 'number' || !Number.isSafeInteger(blockNumber) ||
        blockNumber < range.fromBlock || blockNumber > range.toBlock ||
        other.blockNumber !== blockNumber ||
        !hexEquals(event.fromAddress, this.pool.address) ||
        !hexEquals(event.transactionHash, other.transactionHash) ||
        event.keys.length !== other.keys.length || event.data.length !== other.data.length ||
        !event.keys.every((key, at) => hexEquals(key, other.keys[at]!)) ||
        !event.data.every((word, at) => hexEquals(word, other.data[at]!))
      ) {
        throw new Error('STRK20 index providers disagree');
      }
      if (event.keys.length !== 2) continue;
      events.push({
        eventId: normalizeHex(event.keys[1]!),
        blockNumber,
        blockHash: '0x0',
        txHash: normalizeHex(event.transactionHash),
        eventKey: normalizeHex(event.keys[0]!),
        payload: event.data.map((word) => normalizeHex(word)),
      });
    }
    const hashes = new Map<number, string>();
    for (const event of events) {
      if (!hashes.has(event.blockNumber)) {
        const hash = await this.blockHashAt(event.blockNumber);
        if (hash === null) throw new Error('STRK20 index block unavailable');
        hashes.set(event.blockNumber, hash);
      }
      event.blockHash = hashes.get(event.blockNumber)!;
    }
    return events;
  }
}
