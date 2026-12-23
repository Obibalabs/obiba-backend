import service from '../dist/index.js';

const { RpcStarknetClient, STRK20_SEPOLIA, STRK20_ENCRYPTED_NOTE_SELECTOR, STARKNET_SEPOLIA_CHAIN_ID, strk20Felt,
  strk20NoteReceiptAccepted } = service;

const loopback = new Set(['127.0.0.1', '[::1]', 'localhost']);
const insecureLoopback = (url) => url.protocol === 'http:' && loopback.has(url.hostname);

export function makeStrk20DiscoveryRpc(rpcUrl, poolConfig = STRK20_SEPOLIA, noteIndex = null) {
  const url = new URL(rpcUrl);
  if ((url.protocol !== 'https:' && !insecureLoopback(url)) || url.username || url.password || url.hash) throw new Error('Invalid STRK20 RPC configuration');
  const client = new RpcStarknetClient(url.toString());
  const selector = strk20Felt(STRK20_ENCRYPTED_NOTE_SELECTOR);
  const pool = strk20Felt(poolConfig.address);
  return {
    chainId: () => client.getChainId(),
    blockHash: (blockNumber) => client.getBlockHashAt(blockNumber),
    classHash: (address, blockId) => client.getClassHashAt(address, blockId),
    call: (address, entrypoint, calldata, blockId) => client.callContractAt(address, entrypoint, calldata, blockId),
    async encryptedNoteEvent(address, id, fromBlock, toBlock) {
      if (strk20Felt(address) !== pool) throw new Error('Invalid STRK20 pool event');
      const matching = (event) => event.fromAddress === pool && event.keys.length === 2 &&
        event.keys[0] === selector && event.keys[1] === id && event.data.length === 1;
      const indexed = noteIndex === null ? null : await noteIndex.find(strk20Felt(id)).catch(() => null);
      const candidate = indexed !== null && indexed.blockNumber >= fromBlock && indexed.blockNumber <= toBlock &&
        indexed.eventKey === selector && indexed.payload.length === 1
        ? { transactionHash: indexed.txHash, blockNumber: indexed.blockNumber, fromAddress: pool,
            keys: [selector, strk20Felt(id)], data: [indexed.payload[0]] }
        : await (async () => {
            const candidates = await client.getEvents({ address, fromBlock, toBlock, keys: [[selector], [id]] });
            if (candidates.length !== 1 || !matching(candidates[0])) throw new Error('STRK20 note event unavailable');
            return candidates[0];
          })();
      if (!matching(candidate)) throw new Error('STRK20 note event unavailable');
      const receipt = await client.getTransactionReceipt(candidate.transactionHash);
      if (!strk20NoteReceiptAccepted(receipt, candidate)) throw new Error('STRK20 note receipt unavailable');
      const events = receipt.events.filter(matching);
      if (events.length !== 1 || events[0].data[0] !== candidate.data[0]) throw new Error('STRK20 note receipt unavailable');
      return { blockNumber: receipt.blockNumber, blockHash: receipt.blockHash,
        transactionHash: receipt.transactionHash, packedValue: events[0].data[0] };
    },
  };
}

export function makeStrk20Submission(primaryUrl, witnessUrl, bounds, poolConfig = STRK20_SEPOLIA) {
  const endpoints = [new URL(primaryUrl), new URL(witnessUrl)];
  if (endpoints[0].origin === endpoints[1].origin || endpoints.some((url) =>
    (url.protocol !== 'https:' && !insecureLoopback(url)) || url.username || url.password || url.hash)) throw new Error('Invalid STRK20 submission configuration');
  const [primary, witness] = endpoints.map((url) => new RpcStarknetClient(url.toString()));
  const resolveBounds = typeof bounds === 'function' ? bounds : async () => bounds;
  const nonce = async (account, block) => {
    const [first, second] = await Promise.all([primary.getNonceAt(account, block), witness.getNonceAt(account, block)]);
    if (strk20Felt(first) !== strk20Felt(second)) throw new Error('STRK20 nonce unavailable');
    return first;
  };
  return {
    poolNonce: (block) => nonce(strk20Felt(poolConfig.address), { block_hash: block.hash }),
    bounds: async (account) => ({ nonce: await nonce(account, 'latest'), bounds: structuredClone(await resolveBounds()) }),
    async broadcast(transaction) {
      const chains = await Promise.all([primary.getChainId(), witness.getChainId()]);
      if (chains.some((id) => strk20Felt(id) !== STARKNET_SEPOLIA_CHAIN_ID)) throw new Error('STRK20 requires Starknet Sepolia');
      return primary.submitSignedInvoke(transaction);
    },
  };
}
