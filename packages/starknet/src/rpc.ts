import { hexEquals, normalizeHex } from './assets';
import { EVENT_KEYS, selectorFor } from './selectors';
import type {
  StarknetCallPayload,
  StarknetChainClient,
  StarknetEmittedEvent,
  StarknetOperationType,
  StarknetTxReceipt,
} from './types';

export class Strk20SubmissionRejected extends Error {}

const definiteRejections = new Set([53, 54, 55]);

class StarknetRpcError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

export interface RelayerSubmitter {
  submit(input: {
    actorAddress: string;
    calls: StarknetCallPayload[];
    opId: string;
    outsideNonce: string | null;
  }): Promise<{ txHash: string }>;
}

export class RpcStarknetClient implements StarknetChainClient {
  private reqId = 1;

  constructor(
    private readonly rpcUrl: string,
    private readonly submitter?: RelayerSubmitter,
    private readonly timeoutMs = 15_000,
  ) {}

  private async rpc<T>(method: string, params: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: this.reqId++, method, params }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error('RPC request failed');
      }
      const json = (await res.json()) as { result?: T; error?: { code?: number; message?: string; data?: unknown } };
      if (json.error) {
        const data = json.error.data;
        const detail = data === undefined ? '' : ' ' + (typeof data === 'string' ? data : JSON.stringify(data));
        throw new StarknetRpcError(((json.error.message || 'RPC error') + detail).slice(0, 400), json.error.code);
      }
      return json.result as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async getChainId(): Promise<string> {
    return this.rpc<string>('starknet_chainId', []);
  }

  async getBlockNumber(): Promise<number> {
    return this.rpc<number>('starknet_blockNumber', []);
  }

  async getSpecVersion(): Promise<string> {
    return this.rpc<string>('starknet_specVersion', []);
  }

  async getBlockProtocolVersion(block: number | 'latest' = 'latest'): Promise<{ number: number; starknetVersion: string }> {
    const blockId = typeof block === 'number' ? { block_number: block } : block;
    const result = await this.rpc<{ block_number: number; starknet_version?: string }>(
      'starknet_getBlockWithTxHashes', [blockId],
    );
    return { number: result.block_number, starknetVersion: result.starknet_version ?? '' };
  }

  async getBlockTime(block: number): Promise<number> {
    const result = await this.rpc<{ block_number: number; timestamp: number }>('starknet_getBlockWithTxHashes', [{ block_number: block }]);
    if (result.block_number !== block || !Number.isSafeInteger(result.timestamp) || result.timestamp <= 0) {
      throw new Error('Starknet block time unavailable');
    }
    return result.timestamp;
  }

  async getBlockHashAt(block: number): Promise<string | null> {
    try {
      const result = await this.rpc<{ block_hash: string; block_number: number }>(
        'starknet_getBlockWithTxHashes', [{ block_number: block }],
      );
      return result.block_number === block ? normalizeHex(result.block_hash) : null;
    } catch (error) {
      if (error instanceof StarknetRpcError && error.code === 24) return null;
      throw error;
    }
  }

  async getClassHashAt(address: string, block: number | 'latest' | { block_hash: string } = 'latest'): Promise<string | null> {
    try {
      const blockId = typeof block === 'number' ? { block_number: block } : block;
      return normalizeHex(await this.rpc<string>('starknet_getClassHashAt', [blockId, normalizeHex(address)]));
    } catch (error) {
      if (error instanceof StarknetRpcError && error.code === 20) return null;
      throw error;
    }
  }

  async callContract(
    contractAddress: string,
    entrypoint: string,
    calldata: string[],
  ): Promise<string[]> {
    return this.callContractAt(contractAddress, entrypoint, calldata, 'latest');
  }

  async callContractAt(contractAddress: string, entrypoint: string, calldata: string[], block: number | 'latest' | { block_hash: string }): Promise<string[]> {
    return this.rpc<string[]>('starknet_call', [
      {
        contract_address: normalizeHex(contractAddress),
        entry_point_selector: selectorFor(entrypoint),
        calldata: calldata.map(normalizeHex),
      },
      typeof block === 'number' ? { block_number: block } : block,
    ]);
  }

  async getL1AcceptedBlock(): Promise<{ number: number; hash: string }> {
    const block = await this.rpc<{ status: string; block_hash: string; block_number: number }>(
      'starknet_getBlockWithTxHashes', ['l1_accepted'],
    );
    if (block.status !== 'ACCEPTED_ON_L1' || !Number.isSafeInteger(block.block_number) || block.block_number < 0) {
      throw new Error('Starknet finalized block unavailable');
    }
    return { number: block.block_number, hash: normalizeHex(block.block_hash) };
  }

  async getL1InvokesAtNonce(block: { number: number; hash: string }, sender: string, nonce: string): Promise<string[]> {
    const result = await this.rpc<{
      status: string; block_number: number; block_hash: string;
      transactions: Array<{ type: string; version: string; sender_address?: string; nonce?: string; transaction_hash: string }>;
    }>('starknet_getBlockWithTxs', [{ block_hash: normalizeHex(block.hash) }]);
    if (result.status !== 'ACCEPTED_ON_L1' || result.block_number !== block.number ||
        normalizeHex(result.block_hash) !== normalizeHex(block.hash) || !Array.isArray(result.transactions)) {
      throw new Error('Starknet finalized transactions unavailable');
    }
    return result.transactions.filter((item) => item.type === 'INVOKE' && item.sender_address !== undefined &&
      item.nonce !== undefined && normalizeHex(item.sender_address) === normalizeHex(sender) && normalizeHex(item.nonce) === normalizeHex(nonce))
      .map((item) => normalizeHex(item.transaction_hash));
  }

  async getNonceAt(account: string, block: 'latest' | { block_hash: string }): Promise<string> {
    return normalizeHex(await this.rpc<string>('starknet_getNonce', [block, normalizeHex(account)]));
  }

  async getGasPrices(): Promise<{ l1_gas: bigint; l1_data_gas: bigint; l2_gas: bigint }> {
    const block = await this.rpc<Record<'l1_gas_price' | 'l1_data_gas_price' | 'l2_gas_price', { price_in_fri: string }>>(
      'starknet_getBlockWithTxHashes', ['latest']);
    return { l1_gas: BigInt(block.l1_gas_price.price_in_fri), l1_data_gas: BigInt(block.l1_data_gas_price.price_in_fri),
      l2_gas: BigInt(block.l2_gas_price.price_in_fri) };
  }

  async submitSignedInvoke(transaction: import('./strk20-invoke').Strk20Invoke): Promise<string> {
    try {
      const result = await this.rpc<{ transaction_hash: string }>('starknet_addInvokeTransaction', [transaction]);
      return normalizeHex(result.transaction_hash);
    } catch (error) {
      if (error instanceof StarknetRpcError && error.code !== undefined && definiteRejections.has(error.code)) {
        throw new Strk20SubmissionRejected('STRK20 submission refused', { cause: error });
      }
      throw new Error('STRK20 submission delivery unknown', { cause: error });
    }
  }

  async getTransactionReceipt(txHash: string): Promise<StarknetTxReceipt | null> {
    try {
      const raw = await this.rpc<{
        transaction_hash: string;
        block_number?: number;
        block_hash?: string;
        finality_status: StarknetTxReceipt['finalityStatus'];
        execution_status: StarknetTxReceipt['executionStatus'];
        actual_fee?: StarknetTxReceipt['actualFee'];
        events?: Array<{ from_address: string; keys: string[]; data: string[] }>;
      }>('starknet_getTransactionReceipt', [normalizeHex(txHash)]);
      return {
        transactionHash: normalizeHex(raw.transaction_hash),
        blockNumber: typeof raw.block_number === 'number' ? raw.block_number : null,
        blockHash: raw.block_hash ? normalizeHex(raw.block_hash) : null,
        finalityStatus: raw.finality_status,
        executionStatus: raw.execution_status,
        actualFee: raw.actual_fee,
        events: (raw.events ?? []).map((e) => ({
          fromAddress: normalizeHex(e.from_address),
          keys: e.keys.map(normalizeHex),
          data: e.data.map(normalizeHex),
        })),
      };
    } catch (e) {
      const msg = String(e);
      if (/transaction hash not found/i.test(msg)) return null;
      throw e;
    }
  }

  async getEvents(filter: {
    address: string;
    fromBlock: number;
    toBlock: number | 'latest' | 'pre_confirmed';
    keys?: string[][];
  }): Promise<StarknetEmittedEvent[]> {
    const out: StarknetEmittedEvent[] = [];
    let continuationToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await this.rpc<{
        events: Array<{
          transaction_hash: string;
          block_number?: number;
          from_address: string;
          keys: string[];
          data: string[];
        }>;
        continuation_token?: string;
      }>('starknet_getEvents', [
        {
          address: normalizeHex(filter.address),
          from_block: { block_number: filter.fromBlock },
          to_block: typeof filter.toBlock === 'string' ? filter.toBlock : { block_number: filter.toBlock },
          keys: filter.keys,
          chunk_size: 200,
          ...(continuationToken ? { continuation_token: continuationToken } : {}),
        },
      ]);
      for (let i = 0; i < res.events.length; i++) {
        const e = res.events[i]!;
        if (typeof e.block_number !== 'number' && filter.toBlock !== 'pre_confirmed') continue;
        out.push({
          transactionHash: normalizeHex(e.transaction_hash),
          blockNumber: e.block_number ?? -1,
          fromAddress: normalizeHex(e.from_address),
          keys: e.keys.map(normalizeHex),
          data: e.data.map(normalizeHex),
          eventIndex: out.length,
        });
      }
      continuationToken = res.continuation_token;
      if (!continuationToken) break;
    }
    if (continuationToken) throw new Error('Starknet event page limit reached');
    return out;
  }

  async submitRelayedCalls(input: {
    actorAddress: string;
    calls: StarknetCallPayload[];
    opId: string;
    outsideNonce: string | null;
  }): Promise<{ txHash: string }> {
    if (!this.submitter) {
      throw new Error('Relayer signer not configured');
    }
    return this.submitter.submit(input);
  }
}

export function expectedEventForOperation(
  opType: StarknetOperationType,
  contracts: {
    gatewayAddress: string;
    shieldedPoolAddress?: string;
    businessAccountAddress?: string;
  },
): { contractAddress: string; eventKey: string } | null {
  switch (opType) {
    case 'DEPOSIT_SHIELD':
      return { contractAddress: contracts.gatewayAddress, eventKey: EVENT_KEYS.PublicToConfidential };
    case 'CONFIDENTIAL_TRANSFER':
      return { contractAddress: contracts.gatewayAddress, eventKey: EVENT_KEYS.ConfidentialTransferRouted };
    case 'CONFIDENTIAL_ROLLOVER':
      return { contractAddress: contracts.gatewayAddress, eventKey: EVENT_KEYS.ConfidentialRolloverRouted };
    case 'CONFIDENTIAL_WITHDRAW':
    case 'CONFIDENTIAL_RAGEQUIT':
      return { contractAddress: contracts.gatewayAddress, eventKey: EVENT_KEYS.ConfidentialToPublic };
    case 'PUBLIC_TRANSFER':
      return { contractAddress: contracts.gatewayAddress, eventKey: EVENT_KEYS.PublicTransferExternal };
    case 'KEY_REGISTER':
      return { contractAddress: contracts.gatewayAddress, eventKey: EVENT_KEYS.KeyRegistered };
    case 'KEY_ROTATE':
      return { contractAddress: contracts.gatewayAddress, eventKey: EVENT_KEYS.KeyRotated };
    case 'SHIELDED_POOL_FUND':
      return contracts.shieldedPoolAddress
        ? { contractAddress: contracts.shieldedPoolAddress, eventKey: EVENT_KEYS.Funded }
        : null;
    case 'SHIELDED_POOL_CLAIM':
      return contracts.shieldedPoolAddress
        ? { contractAddress: contracts.shieldedPoolAddress, eventKey: EVENT_KEYS.Claimed }
        : null;
    case 'SHIELDED_POOL_REFUND':
      return contracts.shieldedPoolAddress
        ? { contractAddress: contracts.shieldedPoolAddress, eventKey: EVENT_KEYS.Refunded }
        : null;
    case 'SHIELDED_POOL_RECLAIM':
      return contracts.shieldedPoolAddress
        ? { contractAddress: contracts.shieldedPoolAddress, eventKey: EVENT_KEYS.Reclaimed }
        : null;
    case 'BUSINESS_PROPOSAL_EXECUTE':
      return contracts.businessAccountAddress
        ? { contractAddress: contracts.businessAccountAddress, eventKey: EVENT_KEYS.ProposalExecuted }
        : null;
  }
}

export function verifyReceiptConfirmed(
  receipt: StarknetTxReceipt,
  expected: { contractAddress: string; eventKey: string } | null,
): { confirmed: boolean; reverted: boolean; reason?: string } {
  if (receipt.finalityStatus === 'REJECTED' || receipt.executionStatus === 'REVERTED') {
    return { confirmed: false, reverted: true, reason: 'REVERTED' };
  }
  const final =
    receipt.finalityStatus === 'ACCEPTED_ON_L2' || receipt.finalityStatus === 'ACCEPTED_ON_L1';
  if (!final || receipt.executionStatus !== 'SUCCEEDED') {
    return { confirmed: false, reverted: false };
  }
  if (!expected) {
    return { confirmed: true, reverted: false };
  }
  const matched = receipt.events.some(
    (ev) =>
      hexEquals(ev.fromAddress, expected.contractAddress) &&
      ev.keys.length > 0 &&
      hexEquals(ev.keys[0]!, expected.eventKey),
  );
  if (!matched) {
    return { confirmed: false, reverted: false, reason: 'EXPECTED_EVENT_MISSING' };
  }
  return { confirmed: true, reverted: false };
}
