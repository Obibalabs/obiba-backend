import { createHash, createSign } from 'node:crypto';

const METADATA_TOKEN_URL =
  'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token';
const KMS_HOST = 'https://cloudkms.googleapis.com/v1/';
const KEY_NAME = /^projects\/[a-z0-9-]{1,64}\/locations\/[a-z0-9-]{1,32}\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63}$/;

export type Strk20Fetch = typeof fetch;

export function strk20KmsKeyName(value: string | undefined): string {
  if (typeof value !== 'string' || !KEY_NAME.test(value.trim())) throw new Error('STRK20 viewing key store unavailable');
  return value.trim();
}

export function strk20KmsKekId(keyName: string): string {
  return createHash('sha256').update('obiba-strk20-kms').update(keyName).digest('hex').slice(0, 16);
}

export function createStrk20MetadataTokens(fetchImpl: Strk20Fetch = fetch, now: () => number = Date.now) {
  let token: { value: string; expiresAt: number } | null = null;
  return async function accessToken(): Promise<string> {
    if (token && token.expiresAt - 60_000 > now()) return token.value;
    const response = await fetchImpl(METADATA_TOKEN_URL, { headers: { 'metadata-flavor': 'Google' } });
    if (!response.ok) throw new Error('STRK20 viewing key store unavailable');
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== 'string' || !body.access_token ||
        typeof body.expires_in !== 'number' || !Number.isFinite(body.expires_in)) {
      throw new Error('STRK20 viewing key store unavailable');
    }
    token = { value: body.access_token, expiresAt: now() + Math.min(body.expires_in, 3_600) * 1_000 };
    return token.value;
  };
}

const KMS_SCOPE = 'https://www.googleapis.com/auth/cloudkms';
const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

export type Strk20ServiceAccount = { client_email: string; private_key: string; token_uri: string };

export function strk20ServiceAccount(raw: string): Strk20ServiceAccount {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('STRK20 viewing key store unavailable');
  }
  const account = parsed as Partial<Strk20ServiceAccount>;
  if (typeof account.client_email !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(account.client_email) ||
      typeof account.private_key !== 'string' || !account.private_key.includes('PRIVATE KEY') ||
      typeof account.token_uri !== 'string' || !account.token_uri.startsWith('https://')) {
    throw new Error('STRK20 viewing key store unavailable');
  }
  return { client_email: account.client_email, private_key: account.private_key, token_uri: account.token_uri };
}

export function createStrk20ServiceAccountTokens(
  account: Strk20ServiceAccount,
  fetchImpl: Strk20Fetch = fetch,
  now: () => number = Date.now,
) {
  let token: { value: string; expiresAt: number } | null = null;
  const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return async function accessToken(): Promise<string> {
    if (token && token.expiresAt - 60_000 > now()) return token.value;
    const issuedAt = Math.floor(now() / 1_000);
    const unsigned = segment({ alg: 'RS256', typ: 'JWT' }) + '.' +
      segment({ iss: account.client_email, scope: KMS_SCOPE, aud: account.token_uri, iat: issuedAt, exp: issuedAt + 3_600 });
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    const assertion = unsigned + '.' + signer.sign(account.private_key, 'base64url');
    const response = await fetchImpl(account.token_uri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: JWT_BEARER, assertion }).toString(),
    });
    if (!response.ok) throw new Error('STRK20 viewing key store unavailable');
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== 'string' || !body.access_token ||
        typeof body.expires_in !== 'number' || !Number.isFinite(body.expires_in)) {
      throw new Error('STRK20 viewing key store unavailable');
    }
    token = { value: body.access_token, expiresAt: now() + Math.min(body.expires_in, 3_600) * 1_000 };
    return token.value;
  };
}

export function createStrk20KmsCipher(input: {
  keyName: string;
  accessToken: () => Promise<string>;
  fetchImpl?: Strk20Fetch;
}) {
  const keyName = strk20KmsKeyName(input.keyName);
  const fetchImpl = input.fetchImpl ?? fetch;
  const call = async (operation: 'encrypt' | 'decrypt', payload: Record<string, string>) => {
    const response = await fetchImpl(KMS_HOST + keyName + ':' + operation, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + (await input.accessToken()), 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      throw new Error(operation === 'decrypt' ? 'STRK20 viewing key unavailable' : 'STRK20 viewing key store unavailable');
    }
    return (await response.json()) as Record<string, unknown>;
  };
  return {
    keyName,
    kekId: strk20KmsKekId(keyName),
    async wrap(plaintext: Buffer, aad: Buffer): Promise<Buffer> {
      const body = await call('encrypt', {
        plaintext: plaintext.toString('base64'),
        additionalAuthenticatedData: aad.toString('base64'),
      });
      if (typeof body.ciphertext !== 'string') throw new Error('STRK20 viewing key store unavailable');
      const wrapped = Buffer.from(body.ciphertext, 'base64');
      if (wrapped.length === 0 || wrapped.length > 4_096) throw new Error('STRK20 viewing key store unavailable');
      return wrapped;
    },
    async unwrap(wrapped: Buffer, aad: Buffer): Promise<Buffer> {
      const body = await call('decrypt', {
        ciphertext: wrapped.toString('base64'),
        additionalAuthenticatedData: aad.toString('base64'),
      });
      if (typeof body.plaintext !== 'string') throw new Error('STRK20 viewing key unavailable');
      return Buffer.from(body.plaintext, 'base64');
    },
  };
}

export type Strk20KmsCipher = ReturnType<typeof createStrk20KmsCipher>;
