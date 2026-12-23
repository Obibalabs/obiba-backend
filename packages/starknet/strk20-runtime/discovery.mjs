import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import service from '../dist/index.js';

const { CIRCLE_SEPOLIA_USDC, STARKNET_SEPOLIA_CHAIN_ID, STRK20_SEPOLIA, strk20Felt, STRK20_VIEWING_KEY_LIMIT } = service;
const usdc = BigInt(CIRCLE_SEPOLIA_USDC.address);
const maxChannels = 4096n;
const u128 = 1n << 128n;
const asFelt = (value) => strk20Felt('0x' + BigInt(value).toString(16));

export async function loadStrk20Discovery(sdkDirectory, primary, witness, poolConfig = STRK20_SEPOLIA) {
  if (process.versions.node.split('.')[0] !== '24' || process.env.SDK_DEBUG || primary === witness) {
    throw new Error('STRK20 discovery runtime unavailable');
  }
  const pool = strk20Felt(poolConfig.address);
  const poolClass = strk20Felt(poolConfig.classHash);
  const root = resolve(sdkDirectory);
  const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  if (manifest.name !== '@starkware-libs/starknet-privacy-sdk' || manifest.version !== '0.14.4-rc.2') {
    throw new Error('Unexpected STRK20 SDK release');
  }
  const load = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const [{ ContractDiscoveryProvider }, { derivePublicKey }, { compute_nullifier }] = await Promise.all([
    load('internal/contract-discovery.js'), load('utils/crypto.js'), load('utils/hashes.js'),
  ]);
  const matching = async (request, equal) => {
    const [first, second] = await Promise.all([request(primary), request(witness)]);
    if (!equal(first, second)) throw new Error('STRK20 RPC disagreement');
    return first;
  };
  const equalFelt = (first, second) => strk20Felt(first) === strk20Felt(second);
  const equalWords = (first, second) => first.length === second.length && first.every((value, i) => equalFelt(value, second[i]));

  async function providerAt(block) {
    const blockHash = strk20Felt(block.hash);
    const blockId = { block_hash: blockHash };
    async function verifyBlock() {
      const [chain, canonical, classHash] = await Promise.all([
        matching((rpc) => rpc.chainId(), equalFelt),
        matching((rpc) => rpc.blockHash(block.number), equalFelt),
        matching((rpc) => rpc.classHash(pool, blockId), equalFelt),
      ]);
      if (!equalFelt(chain, STARKNET_SEPOLIA_CHAIN_ID) || !equalFelt(canonical, blockHash) || !equalFelt(classHash, poolClass)) {
        throw new Error('Unexpected STRK20 deployment');
      }
    }
    await verifyBlock();
    const view = async (name, calldata, size) => {
      const values = await matching((rpc) => rpc.call(pool, name, calldata.map(asFelt), blockId), equalWords);
      if (values.length !== size) throw new Error('Invalid STRK20 pool response');
      return values.map(BigInt);
    };
    const readBool = async (entrypoint, input) => {
      const [exists] = await view(entrypoint, [input], 1);
      if (exists !== 0n && exists !== 1n) throw new Error('Invalid STRK20 pool response');
      return exists === 1n;
    };
    const reader = {
      async get_public_key(account) { return (await view('get_public_key', [account], 1))[0]; },
      channel_exists: (id) => readBool('channel_exists', id),
      subchannel_exists: (id) => readBool('subchannel_exists', id),
      nullifier_exists: (id) => readBool('nullifier_exists', id),
      async get_num_of_channels(recipient) {
        const [count] = await view('get_num_of_channels', [recipient], 1);
        if (count > maxChannels) throw new Error('STRK20 discovery limit reached');
        return count;
      },
      async get_channel_info(recipient, index) {
        const [ephemeral_pubkey, enc_channel_key, enc_sender_addr] = await view('get_channel_info', [recipient, index], 3);
        return { ephemeral_pubkey, enc_channel_key, enc_sender_addr };
      },
      async get_subchannel_info(id) {
        const [salt, enc_token] = await view('get_subchannel_info', [id], 2);
        return { salt, enc_token };
      },
      async get_outgoing_channel_info(id) {
        const [salt, enc_recipient_addr] = await view('get_outgoing_channel_info', [id], 2);
        return { salt, enc_recipient_addr };
      },
      async get_note(id) {
        const [packed_value, token] = await view('get_note', [id], 2);
        return { packed_value, token };
      },
    };
    const provider = new ContractDiscoveryProvider(reader);
    return { provider, reader, view, verifyBlock };
  }

  async function discover({ accountAddress, viewingKeyBytes, block, poolStartBlock, includeWitness = false }) {
    try {
      if (!(viewingKeyBytes instanceof Uint8Array) || viewingKeyBytes.length !== 32 ||
          !Number.isSafeInteger(block.number) || !Number.isSafeInteger(poolStartBlock) || poolStartBlock < 0 ||
          poolStartBlock > block.number) throw new Error('Invalid discovery request');
      const account = strk20Felt(accountAddress);
      const blockHash = strk20Felt(block.hash);
      if (account === '0x0' || account === pool || blockHash === '0x0') throw new Error('Invalid discovery request');
      const viewingKey = BigInt('0x' + Buffer.from(viewingKeyBytes.buffer, viewingKeyBytes.byteOffset, viewingKeyBytes.byteLength).toString('hex'));
      if (viewingKey <= 0n || viewingKey >= STRK20_VIEWING_KEY_LIMIT) throw new Error('Invalid STRK20 viewing key');
      const { provider, view, verifyBlock } = await providerAt(block);
      const [registered] = await view('get_public_key', [account], 1);
      if (registered === 0n) return { registered: false, notes: [] };
      if (derivePublicKey(viewingKey) !== registered) throw new Error('STRK20 viewing key mismatch');
      const { notes } = await provider.discoverNotes(BigInt(account), viewingKey, { tokens: [usdc] });
      const verified = [];
      const seen = new Set();
      for (const note of notes.get(usdc) ?? []) {
        if (note.open) continue;
        const id = asFelt(note.id);
        if (seen.has(id) || note.amount <= 0n || note.amount >= u128) throw new Error('Invalid STRK20 note');
        seen.add(id);
        const [packed] = await view('get_note', [id], 2);
        const event = await matching((rpc) => rpc.encryptedNoteEvent(pool, id, poolStartBlock, block.number), (a, b) =>
          !!a && !!b && a.blockNumber === b.blockNumber && equalFelt(a.blockHash, b.blockHash) &&
          equalFelt(a.transactionHash, b.transactionHash) && equalFelt(a.packedValue, b.packedValue));
        const canonical = await matching((rpc) => rpc.blockHash(event.blockNumber), equalFelt);
        if (!Number.isSafeInteger(event.blockNumber) || event.blockNumber < poolStartBlock || event.blockNumber > block.number ||
            !equalFelt(event.blockHash, canonical) || packed !== BigInt(event.packedValue)) throw new Error('Invalid STRK20 note event');
        const nullifier = asFelt(compute_nullifier(note.witness.channelKey, usdc, note.witness.nonce, viewingKey));
        verified.push({ id, nullifier, amountUnits: note.amount.toString(), createdBlock: event.blockNumber,
          spendable: block.number >= event.blockNumber + 10, transactionHash: strk20Felt(event.transactionHash),
          ...(includeWitness ? { sdkNote: { ...note, created: event.blockNumber } } : {}) });
      }
      await verifyBlock();
      return { registered: true, block: { number: block.number, hash: blockHash }, notes: verified };
    } catch (error) {
      throw new Error('STRK20 note discovery unavailable', { cause: error });
    }
  }
  const publicDiscovery = (input) => discover({ ...input, includeWitness: false });
  publicDiscovery.providerAt = async (block) => {
    const { provider, reader } = await providerAt(block);
    return { provider, reader };
  };
  publicDiscovery.reservedNotes = async (input, noteIds) => {
    const found = await discover({ ...input, includeWitness: true });
    const ids = new Set(noteIds);
    return found.notes.filter((note) => note.spendable && ids.has(note.id)).map((note) => note.sdkNote);
  };
  return publicDiscovery;
}
