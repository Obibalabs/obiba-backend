import { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from 'node:crypto';
import { normalizeHex } from './assets';
import type { Strk20ApprovalStore } from './strk20-approval-store';
import type { Strk20KeyStore } from './strk20-viewing-keys';

const KEY_INFO = Buffer.from('obiba-strk20-viewing-key', 'utf8');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const base64 = /^[A-Za-z0-9+/]+={0,2}$/;

export type Strk20Envelope = { epk: string; iv: string; ct: string };
export type Strk20ApprovalRequest = { digest: string; [field: string]: unknown };

function decodeBase64(value: unknown, bytes: number): Buffer {
  if (typeof value !== 'string' || !base64.test(value)) throw new Error('Invalid envelope');
  const buffer = Buffer.from(value, 'base64');
  if (buffer.length !== bytes) throw new Error('Invalid envelope');
  return buffer;
}

export function createStrk20Vault(store: Strk20KeyStore | null = null, residentTtlMs = 900_000) {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const agentPublic = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const entries = new Map<string, { bytes: Buffer; expiresAt: number }>();
  const key = (address: string) => {
    try {
      return normalizeHex(address);
    } catch {
      throw new Error('Invalid envelope');
    }
  };
  const expire = () => {
    const now = Date.now();
    for (const [address, entry] of entries) {
      if (entry.expiresAt <= now) {
        entry.bytes.fill(0);
        entries.delete(address);
      }
    }
  };
  return {
    publicKey: agentPublic.toString('base64'),
    async seal(raw: string, envelope: Partial<Strk20Envelope>, ttlMs: number) {
      expire();
      if (!raw) throw new Error('Invalid envelope');
      const address = key(raw);
      const ephemeral = decodeBase64(envelope.epk, 32);
      const iv = decodeBase64(envelope.iv, 12);
      const sealed = decodeBase64(envelope.ct, 48);
      const shared = diffieHellman({
        privateKey,
        publicKey: createPublicKey({
          key: Buffer.concat([X25519_SPKI_PREFIX, ephemeral]),
          format: 'der',
          type: 'spki',
        }),
      });
      const secret = Buffer.from(hkdfSync('sha256', shared, Buffer.concat([ephemeral, agentPublic]), KEY_INFO, 32));
      shared.fill(0);
      try {
        const decipher = createDecipheriv('aes-256-gcm', secret, iv);
        decipher.setAuthTag(sealed.subarray(32));
        const bytes = Buffer.concat([decipher.update(sealed.subarray(0, 32)), decipher.final()]);
        if (bytes.length !== 32) throw new Error('Invalid envelope');
        const existing = entries.get(address);
        if (existing) existing.bytes.fill(0);
        entries.set(address, { bytes, expiresAt: Date.now() + ttlMs });
        if (store) await store.put(address, bytes);
      } finally {
        secret.fill(0);
      }
    },
    sealed(): Array<{ accountAddress: string; expiresAt: string }> {
      expire();
      return [...entries].map(([address, entry]) => ({ accountAddress: address, expiresAt: new Date(entry.expiresAt).toISOString() }));
    },
    take(raw: string): Uint8Array {
      expire();
      const entry = entries.get(key(raw));
      if (!entry) throw new Error('STRK20 viewing key unavailable');
      return Uint8Array.from(entry.bytes);
    },
    async resolve(raw: string): Promise<Uint8Array> {
      expire();
      const address = key(raw);
      const entry = entries.get(address);
      if (entry) return Uint8Array.from(entry.bytes);
      if (!store) throw new Error('STRK20 viewing key unavailable');
      const stored = await store.get(address);
      if (!stored) throw new Error('STRK20 viewing key unavailable');
      entries.set(address, { bytes: Buffer.from(stored.bytes), expiresAt: Date.now() + residentTtlMs });
      return Uint8Array.from(stored.bytes);
    },
    async release(raw: string) {
      const address = key(raw);
      const entry = entries.get(address);
      if (entry) {
        entry.bytes.fill(0);
        entries.delete(address);
      }
      if (store) await store.revoke(address);
    },
    clear() {
      for (const [, entry] of entries) entry.bytes.fill(0);
      entries.clear();
    },
  };
}

export function createStrk20Approvals(
  timeoutMs: number,
  store: Strk20ApprovalStore | null = null,
  pollMs = 1_000,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  type Entry = {
    challenge: Strk20ApprovalRequest;
    resolve: (signature: string[]) => void;
    reject: (error: Error) => void;
  };
  const pending = new Map<string, Entry>();
  const settled = async (digest: string): Promise<string[] | null> => {
    if (!store) return null;
    const outcome = await store.outcome(digest).catch(() => ({ state: 'PENDING' as const }));
    if (outcome.state === 'APPROVED') return outcome.signature;
    if (outcome.state === 'PENDING') return null;
    throw new Error(
      outcome.state === 'DENIED' ? 'STRK20 approval declined'
        : outcome.state === 'SUPERSEDED' ? 'STRK20 approval superseded'
        : 'STRK20 approval timed out',
    );
  };
  return {
    async list(userId: string): Promise<Strk20ApprovalRequest | null> {
      const held = pending.get(userId)?.challenge;
      if (held) return held;
      return store ? store.pending(userId) : null;
    },
    async request(userId: string, challenge: Strk20ApprovalRequest): Promise<string[]> {
      pending.get(userId)?.reject(new Error('STRK20 approval superseded'));
      if (store) await store.open(userId, challenge, timeoutMs);
      const waited = new Promise<string[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(userId);
          reject(new Error('STRK20 approval timed out'));
        }, timeoutMs);
        pending.set(userId, {
          challenge,
          resolve: (signature) => { clearTimeout(timer); pending.delete(userId); resolve(signature); },
          reject: (error) => { clearTimeout(timer); pending.delete(userId); reject(error); },
        });
      });
      if (!store) return waited;
      const deadline = Date.now() + timeoutMs;
      const polled = (async () => {
        while (Date.now() < deadline) {
          await sleep(pollMs);
          if (!pending.has(userId)) return waited;
          const signature = await settled(challenge.digest);
          if (signature) return signature;
        }
        throw new Error('STRK20 approval timed out');
      })();
      try {
        return await Promise.race([waited, polled]);
      } finally {
        pending.get(userId)?.reject(new Error('STRK20 approval superseded'));
        await store.forget(challenge.digest).catch(() => undefined);
      }
    },
    async approve(userId: string, digest: string, signature: string[]) {
      const entry = pending.get(userId);
      const held = entry && entry.challenge.digest === digest;
      const recorded = store
        ? await store.approve(userId, digest, signature).catch((error: unknown) => { if (!held) throw error; return false; })
        : false;
      if (held) {
        entry.resolve(signature);
        return;
      }
      if (!recorded) throw new Error('STRK20 approval unavailable');
    },
    async deny(userId: string) {
      if (store) await store.deny(userId).catch(() => undefined);
      pending.get(userId)?.reject(new Error('STRK20 approval declined'));
    },
  };
}
