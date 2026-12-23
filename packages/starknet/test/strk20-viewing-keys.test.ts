import { randomBytes, webcrypto } from 'node:crypto';
import type { Pool } from 'pg';
import { createStrk20Vault } from '../src/strk20-custody';
import {
  createStrk20KeyStore,
  openStrk20ViewingKey,
  sealStrk20ViewingKey,
  strk20KekId,
  strk20ViewingKek,
} from '../src/strk20-viewing-keys';

const KEY_INFO = new TextEncoder().encode('obiba-strk20-viewing-key');
const decodeBase64 = (value: string) => Uint8Array.from(Buffer.from(value, 'base64'));
const encodeBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const KEK = randomBytes(32).toString('base64');

async function deviceSeal(agentPublicKey: string, viewingKey: Uint8Array) {
  const agentRaw = decodeBase64(agentPublicKey);
  const agent = await webcrypto.subtle.importKey('raw', agentRaw, { name: 'X25519' }, false, []);
  const ephemeral = (await webcrypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const epk = new Uint8Array(await webcrypto.subtle.exportKey('raw', ephemeral.publicKey));
  const shared = new Uint8Array(await webcrypto.subtle.deriveBits({ name: 'X25519', public: agent }, ephemeral.privateKey, 256));
  const salt = new Uint8Array(epk.length + agentRaw.length);
  salt.set(epk, 0);
  salt.set(agentRaw, epk.length);
  const material = await webcrypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  const secret = new Uint8Array(await webcrypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: KEY_INFO }, material, 256));
  const aes = await webcrypto.subtle.importKey('raw', secret, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, viewingKey));
  return { epk: encodeBase64(epk), iv: encodeBase64(iv), ct: encodeBase64(sealed) };
}

function fakeDb() {
  const rows = new Map<string, { account_id: string; owner_uid: string; kek_id: string; sealed: Buffer }>();
  const db = {
    rows,
    async query(text: string, values: unknown[] = []) {
      if (text.includes('insert into starknet.strk20_viewing_keys')) {
        const [address, kekId, sealed] = values as [string, string, Buffer];
        if (address === '0xdead') return { rowCount: 0, rows: [] };
        rows.set(address, { account_id: 'acct-1', owner_uid: 'uid-1', kek_id: kekId, sealed: Buffer.from(sealed) });
        return { rowCount: 1, rows: [] };
      }
      if (text.includes('k.account_id, k.owner_uid, k.kek_id, k.sealed')) {
        const row = rows.get(values[0] as string);
        return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
      }
      if (text.includes('set sealed = decode')) {
        const removed = rows.delete(values[0] as string);
        return { rowCount: removed ? 1 : 0, rows: [] };
      }
      if (text.includes('last_used_at = now()')) return { rowCount: 1, rows: [] };
      if (text.includes('insert into audit.log')) return { rowCount: 1, rows: [] };
      if (text.includes('select k.account_address')) {
        return { rowCount: rows.size, rows: [...rows].map(([account_address, row]) => ({ account_address, ...row })) };
      }
      throw new Error(`unexpected query: ${text}`);
    },
  };
  return db as unknown as Pool & { rows: typeof rows };
}

describe('strk20 viewing key store', () => {
  it('round trips a key under the service key', () => {
    const kek = strk20ViewingKek(KEK);
    const key = randomBytes(32);
    const sealed = sealStrk20ViewingKey(kek, key);
    expect(sealed.length).toBe(60);
    expect(Buffer.from(openStrk20ViewingKey(kek, sealed))).toEqual(key);
  });

  it('refuses a key sealed under a different service key', () => {
    const sealed = sealStrk20ViewingKey(strk20ViewingKek(KEK), randomBytes(32));
    expect(() => openStrk20ViewingKey(strk20ViewingKek(randomBytes(32).toString('base64')), sealed)).toThrow();
  });

  it('refuses tampered ciphertext', () => {
    const kek = strk20ViewingKek(KEK);
    const sealed = sealStrk20ViewingKey(kek, randomBytes(32));
    sealed[20] ^= 0xff;
    expect(() => openStrk20ViewingKey(kek, sealed)).toThrow();
  });

  it('refuses a service key that is not 32 bytes', () => {
    expect(() => strk20ViewingKek(randomBytes(16).toString('base64'))).toThrow();
    expect(() => strk20ViewingKek(undefined)).toThrow();
    expect(() => strk20ViewingKek('')).toThrow();
  });

  it('names the service key without revealing it', () => {
    const id = strk20KekId(strk20ViewingKek(KEK));
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(Buffer.from(KEK, 'base64').toString('hex')).not.toContain(id);
  });

  it('stores, reads back and revokes a key', async () => {
    const store = createStrk20KeyStore(fakeDb(), KEK);
    const key = randomBytes(32);
    expect(await store.put('0xabc', key)).toBe(true);
    const stored = await store.get('0xabc');
    expect(Buffer.from(stored!.bytes)).toEqual(key);
    expect(stored!.accountId).toBe('acct-1');
    expect(await store.revoke('0xabc')).toBe(true);
    expect(await store.get('0xabc')).toBeNull();
    expect(await store.revoke('0xabc')).toBe(false);
  });

  it('does not store a key for an account the ledger does not own', async () => {
    const store = createStrk20KeyStore(fakeDb(), KEK);
    expect(await store.put('0xdead', randomBytes(32))).toBe(false);
    expect(await store.get('0xdead')).toBeNull();
  });

  it('refuses a key sealed under a retired service key', async () => {
    const db = fakeDb();
    await createStrk20KeyStore(db, KEK).put('0xabc', randomBytes(32));
    const rotated = createStrk20KeyStore(db, randomBytes(32).toString('base64'));
    await expect(rotated.get('0xabc')).rejects.toThrow();
  });

  it('rehydrates a key from the store after the agent forgets it', async () => {
    const db = fakeDb();
    const store = createStrk20KeyStore(db, KEK);
    const vault = createStrk20Vault(store, 60_000);
    const viewingKey = webcrypto.getRandomValues(new Uint8Array(32));
    await vault.seal('0xabc', await deviceSeal(vault.publicKey, viewingKey), 60_000);
    vault.clear();
    expect(() => vault.take('0xabc')).toThrow();
    expect(Buffer.from(await vault.resolve('0xabc'))).toEqual(Buffer.from(viewingKey));
    expect(Buffer.from(vault.take('0xabc'))).toEqual(Buffer.from(viewingKey));
  });

  it('stops serving a key once it is revoked', async () => {
    const store = createStrk20KeyStore(fakeDb(), KEK);
    const vault = createStrk20Vault(store, 60_000);
    await vault.seal('0xabc', await deviceSeal(vault.publicKey, webcrypto.getRandomValues(new Uint8Array(32))), 60_000);
    await vault.release('0xabc');
    await expect(vault.resolve('0xabc')).rejects.toThrow();
  });

  it('has no key to resolve when no store is configured', async () => {
    const vault = createStrk20Vault();
    await expect(vault.resolve('0xabc')).rejects.toThrow();
  });
});
