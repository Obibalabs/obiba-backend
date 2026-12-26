import { generateKeyPairSync, sign } from 'node:crypto';
import { base58 } from '@scure/base';
import { RedisNonceSource, RpcError } from '@obiba/near';
import { Provisioner } from '../src/core';

const FACTORY = 'obiba.testnet';
const RELAYER = 'relay.testnet';
const TOKEN = 'usdc.testnet';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUBLIC_KEY = `ed25519:${base58.encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))}`;
const signer = { publicKey: async () => PUBLIC_KEY, sign: async (hash: Uint8Array) => new Uint8Array(sign(null, hash, privateKey)) };

const memory = (seed: Record<string, string>) => {
  const map = new Map(Object.entries(seed));
  return {
    map,
    set: async (key: string, value: string) => (map.has(key) ? null : (map.set(key, value), 'OK' as const)),
    incr: async (key: string) => { const next = Number(map.get(key) ?? 0) + 1; map.set(key, String(next)); return next; },
    del: async (key: string) => Number(map.delete(key)),
  };
};

function setup(failure: Error, exists: boolean) {
  const store = memory({ [`nonce:${FACTORY}:${PUBLIC_KEY}`]: '5', [`nonce:${RELAYER}:${PUBLIC_KEY}`]: '5' });
  const rpc = {
    accountExists: async () => exists,
    finalBlock: async () => ({ hash: base58.encode(new Uint8Array(32).fill(1)), height: 1 }),
    viewAccessKey: async () => ({ nonce: 900, permission: 'FullAccess' }),
    sendTx: async () => { throw failure; },
    view: async () => null,
  };
  const pool = { query: async () => ({ rows: [{ status: 'active', pilot_allowed: true, device_key: PUBLIC_KEY, account_status: 'provisioning', account_id: `u-abc.${FACTORY}` }], rowCount: 1 }) };
  const cfg = {
    factoryAccount: FACTORY, relayerAccount: RELAYER, guardianPublicKey: PUBLIC_KEY, payContract: 'pay.testnet', networkId: 'testnet',
    tokens: [{ token: TOKEN, decimals: 6 }], dailyLimitUsd: 0n, maxOpAmountUsd: 0n, fundingYocto: 1n, deviceAllowanceYocto: 1n,
    storageDepositYocto: 1n, dailyProvisionCap: 10, code: { codeHash: '02'.repeat(32) }, expectedCode: {},
  };
  const provisioner = new Provisioner(pool as never, rpc as never, signer as never, signer as never, new RedisNonceSource(store as never),
    { take: async () => true }, cfg as never, { error: () => undefined } as never);
  return { store, provisioner };
}

describe('account creation when the cached nonce is stale', () => {
  it('forgets the cached nonce so the retry starts from the chain', async () => {
    const { store, provisioner } = setup(new RpcError('INVALID_TRANSACTION: InvalidNonce', 'handler'), false);
    await expect(provisioner.provision('user')).rejects.toThrow('InvalidNonce');
    expect(store.map.has(`nonce:${FACTORY}:${PUBLIC_KEY}`)).toBe(false);
    await expect(provisioner.provision('user')).rejects.toThrow('InvalidNonce');
    expect(store.map.has(`nonce:${FACTORY}:${PUBLIC_KEY}`)).toBe(false);
  });

  it('keeps the nonce when the outcome is unknown', async () => {
    const { store, provisioner } = setup(new Error('timeout'), false);
    await expect(provisioner.provision('user')).rejects.toThrow('timeout');
    expect(store.map.get(`nonce:${FACTORY}:${PUBLIC_KEY}`)).toBe('6');
  });
});
