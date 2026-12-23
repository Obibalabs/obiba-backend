import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import service from '../../dist/index.js';
import { loadStrk20Discovery } from '../../strk20-runtime/discovery.mjs';

const { STARKNET_SEPOLIA_CHAIN_ID, STRK20_OFFICIAL_SEPOLIA_POOL, STRK20_SEPOLIA_POOL_CLASS, strk20Pool, strk20Felt } = service;
const POOL = strk20Pool(STRK20_OFFICIAL_SEPOLIA_POOL, STRK20_SEPOLIA_POOL_CLASS);

const SDK_SOURCES = {
  'internal/contract-discovery.js':
    'export class ContractDiscoveryProvider {\n' +
    '  pool;\n' +
    '  constructor(pool) { this.pool = pool; }\n' +
    '  async discoverNotes() { return { notes: [] }; }\n' +
    '  async discoverChannels() { return { channels: [] }; }\n' +
    '}\n',
  'utils/crypto.js': 'export const derivePublicKey = (key) => key;\n',
  'utils/hashes.js': 'export const compute_nullifier = () => 0n;\n',
};

async function fakeSdk() {
  const root = await mkdtemp(resolve(tmpdir(), 'strk20-sdk-'));
  await writeFile(resolve(root, 'package.json'),
    JSON.stringify({ name: '@starkware-libs/starknet-privacy-sdk', version: '0.14.4-rc.2', type: 'module' }));
  for (const [file, source] of Object.entries(SDK_SOURCES)) {
    const target = resolve(root, 'dist', file);
    await mkdir(resolve(target, '..'), { recursive: true });
    await writeFile(target, source);
  }
  return root;
}

const BLOCK = { number: 100, hash: '0xabc' };
const NOTE_VALUE = '0x2a';
const NOTE_TOKEN = '0x7';

const rpc = () => ({
  chainId: async () => STARKNET_SEPOLIA_CHAIN_ID,
  blockHash: async (blockNumber) => (blockNumber === BLOCK.number ? BLOCK.hash : '0x0'),
  classHash: async () => POOL.classHash,
  call: async (address, entrypoint) => {
    if (strk20Felt(address) !== strk20Felt(POOL.address)) throw new Error('unexpected pool');
    if (entrypoint === 'get_note') return [NOTE_VALUE, NOTE_TOKEN];
    if (entrypoint === 'get_public_key') return ['0x5'];
    throw new Error(`unexpected entrypoint ${entrypoint}`);
  },
});

try {
  const discovery = await loadStrk20Discovery(await fakeSdk(), rpc(), rpc(), POOL);
  const at = await discovery.providerAt(BLOCK);
  const note = await at.reader.get_note('0x1');
  process.stdout.write(JSON.stringify({
    ok: true,
    keys: Object.keys(at).sort(),
    providerDiscoversNotes: typeof at.provider?.discoverNotes === 'function',
    providerHasGetNote: typeof at.provider?.get_note === 'function',
    readerHasGetNote: typeof at.reader?.get_note === 'function',
    note: { packed_value: note.packed_value.toString(), token: note.token.toString() },
  }) + '\n');
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: error.message }) + '\n');
  process.exit(1);
}
