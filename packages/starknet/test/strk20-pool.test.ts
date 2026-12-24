import { readFileSync, readdirSync } from 'node:fs';
import { hash } from 'starknet';
import { STARKNET_SEPOLIA_CHAIN_ID } from '../src/assets';
import {
  isOfficialStrk20Pool, isOfficialStrk20PoolAddress, resolveStrk20Pool, strk20Pool,
  STRK20_OFFICIAL_SEPOLIA_POOL, STRK20_SEPOLIA_POOL_CLASS,
} from '../src/strk20-pool';
import * as poolModule from '../src/strk20-pool';
import { Strk20SepoliaPool } from '../src/strk20-sepolia';
import { Strk20SubmissionRecovery } from '../src/strk20-submission-recovery';
import type { StarknetTxReceipt } from '../src/types';

const isolatedAddress = '0x15f6ee7675ebdcc3fec295d44497733dadd3b98f93b17a056d2d363c286f4dd';
const isolatedClass = STRK20_SEPOLIA_POOL_CLASS;
const isolated = strk20Pool(isolatedAddress, isolatedClass);
const official = strk20Pool(STRK20_OFFICIAL_SEPOLIA_POOL, STRK20_SEPOLIA_POOL_CLASS);
const configured = { STRK20_POOL_CONTRACT: isolatedAddress, STRK20_POOL_CLASS_HASH: isolatedClass };
const blockHash = '0x1001';

function provider() {
  return {
    getChainId: jest.fn(async () => STARKNET_SEPOLIA_CHAIN_ID),
    getBlockNumber: jest.fn(async () => 150),
    getBlockHashAt: jest.fn(async () => blockHash),
    getBlockTime: jest.fn(async () => 1_000_000),
    getClassHashAt: jest.fn(async () => isolatedClass),
    callContractAt: jest.fn(async () => ['0x0']),
    getTransactionReceipt: jest.fn(async (): Promise<StarknetTxReceipt | null> => null),
  };
}

test('normalizes a pool address and class hash into a frozen configuration', () => {
  expect(isolated.address).toBe('0x15f6ee7675ebdcc3fec295d44497733dadd3b98f93b17a056d2d363c286f4dd');
  expect(BigInt(official.address)).toBe(BigInt(STRK20_OFFICIAL_SEPOLIA_POOL));
  expect(Object.isFrozen(isolated)).toBe(true);
  expect(isOfficialStrk20Pool(official)).toBe(true);
  expect(isOfficialStrk20Pool(isolated)).toBe(false);
});

test('rejects unusable pool configuration', () => {
  expect(() => strk20Pool('0x0', isolatedClass)).toThrow('Invalid STRK20 pool configuration');
  expect(() => strk20Pool(isolatedAddress, '0x0')).toThrow('Invalid STRK20 pool configuration');
  expect(() => strk20Pool('not-hex', isolatedClass)).toThrow('Invalid STRK20 pool configuration');
  expect(() => strk20Pool('0x' + 'f'.repeat(64), isolatedClass)).toThrow('Invalid STRK20 pool configuration');
  expect(() => strk20Pool(isolatedAddress, '0x' + 'f'.repeat(64))).toThrow('Invalid STRK20 pool configuration');
});

test('refuses to resolve a pool when configuration is missing or incomplete', () => {
  expect(() => resolveStrk20Pool({})).toThrow('Missing STRK20 pool configuration');
  expect(() => resolveStrk20Pool({ STRK20_POOL_CONTRACT: isolatedAddress })).toThrow('Missing STRK20 pool configuration');
  expect(() => resolveStrk20Pool({ STRK20_POOL_CLASS_HASH: isolatedClass })).toThrow('Missing STRK20 pool configuration');
  expect(() => resolveStrk20Pool({ ...configured, STRK20_POOL_CONTRACT: '' })).toThrow('Missing STRK20 pool configuration');
  expect(() => resolveStrk20Pool({ ...configured, STRK20_POOL_CLASS_HASH: '' })).toThrow('Missing STRK20 pool configuration');
  expect(() => resolveStrk20Pool({ ...configured, STRK20_POOL_CONTRACT: 'not-hex' })).toThrow('Invalid STRK20 pool configuration');
  expect(resolveStrk20Pool(configured)).toEqual({ address: isolated.address, classHash: isolated.classHash });
});

test('refuses the official shared pool however it is written', () => {
  const padded = `0x${BigInt(STRK20_OFFICIAL_SEPOLIA_POOL).toString(16).padStart(64, '0')}`;
  const bare = `0x${BigInt(STRK20_OFFICIAL_SEPOLIA_POOL).toString(16)}`;
  for (const written of [STRK20_OFFICIAL_SEPOLIA_POOL, padded, bare, bare.toUpperCase().replace('0X', '0x')]) {
    expect(isOfficialStrk20PoolAddress(written)).toBe(true);
    expect(() => resolveStrk20Pool({ ...configured, STRK20_POOL_CONTRACT: written }))
      .toThrow('Refusing the shared STRK20 pool');
  }
  expect(isOfficialStrk20PoolAddress(isolatedAddress)).toBe(false);
  expect(isOfficialStrk20PoolAddress(undefined)).toBe(false);
  expect(isOfficialStrk20PoolAddress('')).toBe(false);
  expect(isOfficialStrk20PoolAddress('not-hex')).toBe(false);
});

test('exports no ready-to-use pool and no implicit fallback remains in source', () => {
  const pools = Object.values(poolModule).filter((value) => typeof value === 'object' && value !== null && 'address' in value);
  expect(pools).toEqual([]);
  const dir = `${__dirname}/../src`;
  const offenders = readdirSync(dir).filter((name) => name.endsWith('.ts')).filter((name) => {
    const source = readFileSync(`${dir}/${name}`, 'utf8');
    return /Strk20Pool\s*=\s*\w/.test(source) || /pool\s*\?\?\s*\w/.test(source) || /pool\?:\s*Strk20Pool/.test(source);
  });
  expect(offenders).toEqual([]);
});

test('queries the configured isolated pool and never the official pool', async () => {
  const chain = provider();
  const verifier = provider();
  const pool = new Strk20SepoliaPool(chain, verifier, isolated);
  await expect(pool.getRegisteredViewingPublicKey('0x456')).resolves.toBeNull();
  expect(chain.getClassHashAt).toHaveBeenCalledWith(isolated.address, { block_hash: blockHash });
  expect(chain.callContractAt).toHaveBeenCalledWith(isolated.address, hash.getSelectorFromName('get_public_key'), ['0x456'], { block_hash: blockHash });
  const touched = [...chain.callContractAt.mock.calls, ...chain.getClassHashAt.mock.calls].flat();
  expect(touched).not.toContain(official.address);
  expect(touched).toContain(isolated.address);
});

test('rejects an isolated pool deployed under an unexpected class', async () => {
  const chain = provider();
  const verifier = provider();
  chain.getClassHashAt.mockResolvedValue(official.classHash);
  verifier.getClassHashAt.mockResolvedValue(official.classHash);
  const pool = new Strk20SepoliaPool(chain, verifier, strk20Pool(isolatedAddress, '0x1234'));
  await expect(pool.getRegisteredViewingPublicKey('0x456')).rejects.toThrow('Unexpected STRK20 pool class');
});

test('submission recovery checks nullifiers on the configured pool', async () => {
  const first = { ...provider(), getL1AcceptedBlock: jest.fn(async () => ({ number: 150, hash: blockHash })), getNonceAt: jest.fn(async () => '0x1'), getL1InvokesAtNonce: jest.fn(async () => []) };
  const second = { ...provider(), getL1AcceptedBlock: jest.fn(async () => ({ number: 150, hash: blockHash })), getNonceAt: jest.fn(async () => '0x1'), getL1InvokesAtNonce: jest.fn(async () => []) };
  const recovery = new Strk20SubmissionRecovery(first, second, isolated);
  await expect(recovery.replacement({ transactionHash: '0x9', account: '0x456', nonce: '0x5',
    proofBlock: { number: 100, hash: blockHash }, reservedNullifiers: ['0x7'] })).resolves.toBeNull();
  expect(first.getClassHashAt).not.toHaveBeenCalledWith(official.address, expect.anything());
});
