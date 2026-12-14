import { createPublicKey } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';

export interface RelaySigner {
  readonly account: string;
  signHash(hash: Uint8Array): Promise<Buffer>;
}

export class SignerUnavailable extends Error {}

export class KeypairSigner implements RelaySigner {
  readonly account: string;

  constructor(private readonly keypair: Keypair) {
    this.account = keypair.publicKey();
  }

  async signHash(hash: Uint8Array): Promise<Buffer> {
    return Buffer.from(this.keypair.sign(Buffer.from(hash)));
  }
}

export interface KmsClientLike {
  getPublicKey(request: { name: string }): Promise<[{ pem?: string | null; algorithm?: string | null }, ...unknown[]]>;
  asymmetricSign(
    request: { name: string; data: Uint8Array },
    options?: { timeout?: number },
  ): Promise<[{ signature?: Uint8Array | string | null }, ...unknown[]]>;
}

export async function kmsAccount(client: KmsClientLike, keyVersion: string): Promise<string> {
  const [res] = await client.getPublicKey({ name: keyVersion });
  if (res.algorithm !== 'EC_SIGN_ED25519' || !res.pem) throw new SignerUnavailable('KMS key is not EC_SIGN_ED25519');
  const jwk = createPublicKey(res.pem).export({ format: 'jwk' });
  return StrKey.encodeEd25519PublicKey(Buffer.from(jwk.x!, 'base64url'));
}

export class KmsRelaySigner implements RelaySigner {
  private constructor(
    private readonly client: KmsClientLike,
    private readonly keyVersion: string,
    readonly account: string,
  ) {}

  static async connect(client: KmsClientLike, keyVersion: string, account: string): Promise<KmsRelaySigner> {
    const actual = await kmsAccount(client, keyVersion);
    if (actual !== account) throw new SignerUnavailable('KMS key does not match the relayer account');
    return new KmsRelaySigner(client, keyVersion, account);
  }

  async signHash(hash: Uint8Array): Promise<Buffer> {
    let res;
    try {
      [res] = await this.client.asymmetricSign({ name: this.keyVersion, data: hash }, { timeout: 10_000 });
    } catch {
      throw new SignerUnavailable('KMS signing failed');
    }
    const sig = typeof res.signature === 'string' ? Buffer.from(res.signature, 'base64') : Buffer.from(res.signature ?? []);
    if (sig.length !== 64 || !Keypair.fromPublicKey(this.account).verify(Buffer.from(hash), sig)) {
      throw new SignerUnavailable('KMS returned a signature that does not verify');
    }
    return sig;
  }
}

export type SignerChoice = { mode: 'kms'; keyVersion: string; account: string } | { mode: 'local'; secret: string };

export function chooseSigner(env: Record<string, string | undefined>, network: string): SignerChoice {
  const production = env.NODE_ENV === 'production' || network === 'mainnet';
  const secret = env.CONFIDENTIAL_RELAYER_SECRET;
  const keyVersion = env.CONFIDENTIAL_RELAYER_KMS_KEY;
  if (production && secret) throw new Error('production must not hold the relayer secret; use CONFIDENTIAL_RELAYER_KMS_KEY');
  if (keyVersion) {
    const account = env.CONFIDENTIAL_RELAYER_ACCOUNT;
    if (!account || !StrKey.isValidEd25519PublicKey(account)) throw new Error('CONFIDENTIAL_RELAYER_ACCOUNT is required with a KMS key');
    return { mode: 'kms', keyVersion, account };
  }
  if (production) throw new Error('production requires CONFIDENTIAL_RELAYER_KMS_KEY');
  if (!secret) throw new Error('CONFIDENTIAL_RELAYER_SECRET or CONFIDENTIAL_RELAYER_KMS_KEY is required for the relayer');
  return { mode: 'local', secret };
}
