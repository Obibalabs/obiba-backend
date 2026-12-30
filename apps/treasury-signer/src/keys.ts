import { createPrivateKey, createPublicKey, hkdfSync, sign, type KeyObject } from 'node:crypto';
import { base58 } from '@scure/base';
import type { RawEd25519SignedPayload } from '@obiba/intents';

const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SALT = Buffer.from('obiba/treasury-signer/v1');
const MAX_RUNS = 36;
const HEX16 = /^[0-9a-f]{32}$/;

export class RunKey {
  readonly publicKey: string;
  readonly accountId: string;
  private readonly signing: KeyObject;

  constructor(privateKeySeed: Uint8Array) {
    this.signing = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, privateKeySeed]), format: 'der', type: 'pkcs8' });
    const rawPublic = createPublicKey(this.signing).export({ format: 'der', type: 'spki' }).subarray(-32);
    this.publicKey = `ed25519:${base58.encode(rawPublic)}`;
    this.accountId = Buffer.from(rawPublic).toString('hex');
  }

  signRaw(payload: string): RawEd25519SignedPayload {
    const signature = `ed25519:${base58.encode(sign(null, Buffer.from(payload, 'utf8'), this.signing))}`;
    return { standard: 'raw_ed25519', payload, public_key: this.publicKey, signature };
  }

  signBytes(digest: Uint8Array): string {
    return sign(null, digest, this.signing).toString('base64');
  }
}

export class SignerKeys {
  readonly auditKey: RunKey;
  private readonly seed: Buffer;

  constructor(
    seed: Uint8Array,
    private readonly networkId: string,
    private readonly treasury: string,
  ) {
    if (seed.length !== 32) throw new Error('signer seed must be 32 bytes');
    this.seed = Buffer.from(seed);
    this.auditKey = new RunKey(Buffer.from(hkdfSync('sha256', this.seed, SALT, Buffer.from(`audit|${networkId}|${treasury}`), 32)));
  }

  runKey(business: string, orderId: string, run: number): RunKey {
    if (!HEX16.test(business) || !HEX16.test(orderId)) throw new Error('invalid order identifier');
    if (!Number.isInteger(run) || run < 0 || run >= MAX_RUNS) throw new Error('invalid run number');
    const derived = Buffer.from(hkdfSync('sha256', this.seed, SALT, Buffer.from(`run|${this.networkId}|${this.treasury}|${business}|${orderId}|${run}`), 32));
    return new RunKey(derived);
  }

  accounts(business: string, orderId: string, count: number): string[] {
    if (!Number.isInteger(count) || count < 1 || count > MAX_RUNS) throw new Error('invalid run count');
    return Array.from({ length: count }, (_, run) => this.runKey(business, orderId, run).accountId);
  }
}
