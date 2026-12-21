import { normalizeHex } from './assets';

export const STRK20_OFFICIAL_SEPOLIA_POOL = '0x0254a6b2997ef52e9f830ce1f543f6b29768295e8d17e2267d672c552cfe0d91';
export const STRK20_SEPOLIA_POOL_CLASS = '0x6d163f2b27df0f53c5b0d019366261ba8034af1bef949dee920a60fe58bcf83';

const FELT_LIMIT = (1n << 251n) + (17n << 192n) + 1n;
const ADDRESS_LIMIT = (1n << 251n) - 256n;

export type Strk20Pool = { readonly address: string; readonly classHash: string };

function felt(value: unknown, limit: bigint): string {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value) || BigInt(value) >= limit || BigInt(value) === 0n) {
    throw new Error('Invalid STRK20 pool configuration');
  }
  return normalizeHex(value);
}

export function strk20Pool(address: string, classHash: string): Strk20Pool {
  return Object.freeze({ address: felt(address, ADDRESS_LIMIT), classHash: felt(classHash, FELT_LIMIT) });
}

export function isOfficialStrk20PoolAddress(address: unknown): boolean {
  return typeof address === 'string' && /^0x[0-9a-f]{1,64}$/i.test(address) &&
    BigInt(address) === BigInt(STRK20_OFFICIAL_SEPOLIA_POOL);
}

export function isOfficialStrk20Pool(pool: Strk20Pool): boolean {
  return isOfficialStrk20PoolAddress(pool.address);
}

export function resolveStrk20Pool(env: Record<string, string | undefined> = process.env): Strk20Pool {
  const address = env.STRK20_POOL_CONTRACT;
  const classHash = env.STRK20_POOL_CLASS_HASH;
  if (!address || !classHash) throw new Error('Missing STRK20 pool configuration');
  const pool = strk20Pool(address, classHash);
  if (isOfficialStrk20Pool(pool)) throw new Error('Refusing the shared STRK20 pool');
  return pool;
}
