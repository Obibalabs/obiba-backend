import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { KmsRelaySigner, SignerUnavailable, chooseSigner, type KmsClientLike } from '../src/signer';

function fakeKms(options: { algorithm?: string; tamper?: boolean; down?: boolean } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
  const client: KmsClientLike = {
    async getPublicKey() {
      return [{ pem: publicKey.export({ format: 'pem', type: 'spki' }).toString(), algorithm: options.algorithm ?? 'EC_SIGN_ED25519' }];
    },
    async asymmetricSign({ data }) {
      if (options.down) throw new Error('unavailable');
      const sig = edSign(null, Buffer.from(data), privateKey);
      if (options.tamper) sig[0] = sig[0]! ^ 1;
      return [{ signature: sig }];
    },
  };
  return { client, account: StrKey.encodeEd25519PublicKey(raw) };
}

const hash = Buffer.alloc(32, 5);

describe('relayer signer selection (no real KMS; KMS is a local Ed25519 fake behind the client interface)', () => {
  test('production refuses a raw relayer secret even when a KMS key is also set', () => {
    const secret = Keypair.random().secret();
    expect(() => chooseSigner({ NODE_ENV: 'production', CONFIDENTIAL_RELAYER_SECRET: secret }, 'testnet')).toThrow('must not hold the relayer secret');
    expect(() => chooseSigner({ CONFIDENTIAL_RELAYER_SECRET: secret, CONFIDENTIAL_RELAYER_KMS_KEY: 'k', CONFIDENTIAL_RELAYER_ACCOUNT: Keypair.random().publicKey() }, 'mainnet')).toThrow('must not hold the relayer secret');
  });

  test('production requires a KMS key and a valid relayer account', () => {
    expect(() => chooseSigner({ NODE_ENV: 'production' }, 'testnet')).toThrow('requires CONFIDENTIAL_RELAYER_KMS_KEY');
    expect(() => chooseSigner({ NODE_ENV: 'production', CONFIDENTIAL_RELAYER_KMS_KEY: 'k' }, 'testnet')).toThrow('CONFIDENTIAL_RELAYER_ACCOUNT');
    const account = Keypair.random().publicKey();
    expect(chooseSigner({ NODE_ENV: 'production', CONFIDENTIAL_RELAYER_KMS_KEY: 'k', CONFIDENTIAL_RELAYER_ACCOUNT: account }, 'testnet')).toEqual({ mode: 'kms', keyVersion: 'k', account });
  });

  test('outside production a local secret is still accepted', () => {
    const secret = Keypair.random().secret();
    expect(chooseSigner({ CONFIDENTIAL_RELAYER_SECRET: secret }, 'testnet')).toEqual({ mode: 'local', secret });
  });

  test('a KMS key that does not match the relayer account is refused at start-up', async () => {
    const { client } = fakeKms();
    await expect(KmsRelaySigner.connect(client, 'k', Keypair.random().publicKey())).rejects.toThrow('does not match the relayer account');
  });

  test('a non-Ed25519 KMS key is refused', async () => {
    const { client, account } = fakeKms({ algorithm: 'EC_SIGN_P256_SHA256' });
    await expect(KmsRelaySigner.connect(client, 'k', account)).rejects.toThrow(SignerUnavailable);
  });

  test('a matching KMS key signs and the signature verifies against the relayer account', async () => {
    const { client, account } = fakeKms();
    const signer = await KmsRelaySigner.connect(client, 'k', account);
    const sig = await signer.signHash(hash);
    expect(Keypair.fromPublicKey(account).verify(hash, sig)).toBe(true);
  });

  test('a KMS signature that does not verify is refused', async () => {
    const { client, account } = fakeKms({ tamper: true });
    const signer = await KmsRelaySigner.connect(client, 'k', account);
    await expect(signer.signHash(hash)).rejects.toThrow('does not verify');
  });

  test('KMS unavailability fails closed', async () => {
    const { client, account } = fakeKms({ down: true });
    const signer = await KmsRelaySigner.connect(client, 'k', account);
    await expect(signer.signHash(hash)).rejects.toThrow(SignerUnavailable);
  });
});
