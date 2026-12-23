import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  createStrk20KmsCipher, createStrk20MetadataTokens, createStrk20ServiceAccountTokens, strk20KmsKeyName,
  strk20KmsKekId, strk20ServiceAccount,
} from '../src/strk20-kms';
import { createStrk20KmsSealer, createStrk20LocalSealer } from '../src/strk20-viewing-keys';

const keyName = 'projects/obiba-test-project/locations/us-central1/keyRings/obiba-strk20/cryptoKeys/viewing-key-kek';
const LOCAL_KEK = Buffer.alloc(32, 7).toString('base64');

function fakeKms(master = randomBytes(32)) {
  const calls: Array<{ operation: string; aad: string }> = [];
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target.endsWith('/token')) return json({ access_token: 'token-' + calls.length, expires_in: 3600 });
    const body = JSON.parse(String(init?.body));
    const aad = Buffer.from(body.additionalAuthenticatedData ?? '', 'base64');
    if (target.endsWith(':encrypt')) {
      calls.push({ operation: 'encrypt', aad: aad.toString('utf8') });
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', master, iv);
      cipher.setAAD(aad);
      const sealed = Buffer.concat([cipher.update(Buffer.from(body.plaintext, 'base64')), cipher.final(), cipher.getAuthTag()]);
      return json({ ciphertext: Buffer.concat([iv, sealed]).toString('base64'), name: keyName });
    }
    if (target.endsWith(':decrypt')) {
      calls.push({ operation: 'decrypt', aad: aad.toString('utf8') });
      const raw = Buffer.from(body.ciphertext, 'base64');
      try {
        const decipher = createDecipheriv('aes-256-gcm', master, raw.subarray(0, 12));
        decipher.setAAD(aad);
        decipher.setAuthTag(raw.subarray(raw.length - 16));
        const plain = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
        return json({ plaintext: plain.toString('base64') });
      } catch {
        return new Response('{}', { status: 400 });
      }
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function sealerFor(kms: ReturnType<typeof fakeKms>) {
  return createStrk20KmsSealer(createStrk20KmsCipher({
    keyName, fetchImpl: kms.fetchImpl, accessToken: createStrk20MetadataTokens(kms.fetchImpl),
  }));
}

describe('STRK20 viewing key sealing under Cloud KMS', () => {
  it('rejects a key name that is not a Cloud KMS crypto key', () => {
    for (const value of ['', 'viewing-key-kek', 'projects/p/locations/l/keyRings/r', keyName + '/cryptoKeyVersions/1',
      'projects/p/locations/l/keyRings/r/cryptoKeys/k/../..']) {
      expect(() => strk20KmsKeyName(value)).toThrow('STRK20 viewing key store unavailable');
    }
    expect(strk20KmsKeyName(' ' + keyName + ' ')).toBe(keyName);
  });

  it('derives a stable key id that survives a key rotation', () => {
    expect(strk20KmsKekId(keyName)).toMatch(/^[0-9a-f]{16}$/);
    expect(strk20KmsKekId(keyName)).toBe(strk20KmsKekId(keyName));
    expect(strk20KmsKekId(keyName.replace('viewing-key-kek', 'other'))).not.toBe(strk20KmsKekId(keyName));
  });

  it('seals and opens a viewing key through the service', async () => {
    const kms = fakeKms();
    const sealer = sealerFor(kms);
    const key = randomBytes(32);
    const sealed = await sealer.seal(key);
    expect(sealed.length).toBeGreaterThan(60);
    expect(sealed.length).toBeLessThanOrEqual(4096);
    expect(sealed.includes(key)).toBe(false);
    expect(Buffer.from(await sealer.open(sealed))).toEqual(key);
    expect(kms.calls.map((call) => call.operation)).toEqual(['encrypt', 'decrypt']);
    expect(new Set(kms.calls.map((call) => call.aad))).toEqual(new Set(['obiba-strk20-viewing-key-at-rest']));
  });

  it('never reuses a data key between two seals', async () => {
    const kms = fakeKms();
    const sealer = sealerFor(kms);
    const key = randomBytes(32);
    const first = await sealer.seal(key);
    const second = await sealer.seal(key);
    expect(first.equals(second)).toBe(false);
    expect(Buffer.from(await sealer.open(second))).toEqual(key);
  });

  it('refuses a key sealed under a different Cloud KMS key', async () => {
    const mine = sealerFor(fakeKms());
    const theirs = sealerFor(fakeKms());
    const sealed = await mine.seal(randomBytes(32));
    await expect(theirs.open(sealed)).rejects.toThrow('STRK20 viewing key');
  });

  it('refuses a tampered envelope', async () => {
    const sealer = sealerFor(fakeKms());
    const sealed = await sealer.seal(randomBytes(32));
    for (const index of [0, 1, 8, sealed.length - 1]) {
      const copy = Buffer.from(sealed);
      copy[index] ^= 0xff;
      await expect(sealer.open(copy)).rejects.toThrow('STRK20 viewing key');
    }
    await expect(sealer.open(sealed.subarray(0, sealed.length - 1))).rejects.toThrow('STRK20 viewing key');
    await expect(sealer.open(await createStrk20LocalSealer(LOCAL_KEK).seal(randomBytes(32))))
      .rejects.toThrow('STRK20 viewing key unavailable');
  });

  it('refuses a viewing key that is not 32 bytes', async () => {
    const sealer = sealerFor(fakeKms());
    await expect(sealer.seal(randomBytes(31))).rejects.toThrow('Invalid viewing key');
  });

  it('reuses one access token and refreshes it before expiry', async () => {
    const issued: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      if (String(url).endsWith('/token')) {
        issued.push('t' + issued.length);
        return new Response(JSON.stringify({ access_token: issued[issued.length - 1], expires_in: 120 }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    let clock = 1_000_000;
    const tokens = createStrk20MetadataTokens(fetchImpl, () => clock);
    expect(await tokens()).toBe('t0');
    expect(await tokens()).toBe('t0');
    clock += 100_000;
    expect(await tokens()).toBe('t1');
    expect(issued).toHaveLength(2);
  });

  it('refuses a metadata server that does not answer with a token', async () => {
    const fetchImpl = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
    await expect(createStrk20MetadataTokens(fetchImpl)()).rejects.toThrow('STRK20 viewing key store unavailable');
  });

  it('keeps the local sealer working for a stack without Cloud KMS', async () => {
    const sealer = createStrk20LocalSealer(LOCAL_KEK);
    const key = randomBytes(32);
    const sealed = await sealer.seal(key);
    expect(sealed).toHaveLength(60);
    expect(Buffer.from(await sealer.open(sealed))).toEqual(key);
    expect(sealer.kekId).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('STRK20 Cloud KMS service account credentials', () => {
  const pem = () => {
    const { generateKeyPairSync } = require('node:crypto') as typeof import('node:crypto');
    return generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  };
  const account = () => ({
    client_email: 'savings-indexer@obiba-test-project.iam.gserviceaccount.com',
    private_key: pem(),
    token_uri: 'https://oauth2.googleapis.com/token',
  });

  it('refuses a credential file that is not a usable service account', () => {
    for (const raw of ['', '{', '{}', JSON.stringify({ client_email: 'a@b', private_key: 'nope', token_uri: 'https://x' }),
      JSON.stringify({ client_email: 'a@b', private_key: 'PRIVATE KEY', token_uri: 'http://x' })]) {
      expect(() => strk20ServiceAccount(raw)).toThrow('STRK20 viewing key store unavailable');
    }
    expect(strk20ServiceAccount(JSON.stringify(account())).client_email).toContain('savings-indexer@');
  });

  it('exchanges a signed assertion for an access token and caches it', async () => {
    const assertions: string[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://oauth2.googleapis.com/token');
      const params = new URLSearchParams(String(init?.body));
      expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
      assertions.push(params.get('assertion')!);
      return new Response(JSON.stringify({ access_token: 'kms-token', expires_in: 3600 }), { status: 200 });
    }) as unknown as typeof fetch;
    const tokens = createStrk20ServiceAccountTokens(account(), fetchImpl, () => 1_700_000_000_000);
    expect(await tokens()).toBe('kms-token');
    expect(await tokens()).toBe('kms-token');
    expect(assertions).toHaveLength(1);
    const [header, claims] = assertions[0]!.split('.').slice(0, 2).map((part) => JSON.parse(Buffer.from(part, 'base64url').toString()));
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(claims.scope).toBe('https://www.googleapis.com/auth/cloudkms');
    expect(claims.iss).toContain('savings-indexer@');
    expect(claims.exp - claims.iat).toBe(3600);
  });

  it('refuses a token endpoint that rejects the assertion', async () => {
    const fetchImpl = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch;
    await expect(createStrk20ServiceAccountTokens(account(), fetchImpl)()).rejects
      .toThrow('STRK20 viewing key store unavailable');
  });
});
