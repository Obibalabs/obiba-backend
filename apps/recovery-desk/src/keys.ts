import { createHmac, createPrivateKey, createPublicKey, hkdfSync, sign, timingSafeEqual, type KeyObject } from 'node:crypto';
import { base58 } from '@scure/base';
import { boxPublicKey } from '@obiba/domain';
import { signCouncil, type StarkSignature } from '@obiba/starknet-service';
import { ec } from 'starknet';

const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');

export class DeskKeys {
  readonly publicKey: string;
  readonly boxPublic: string;
  readonly starkPublic: string;
  readonly boxSecret: Buffer;
  readonly storageKey: Buffer;
  private readonly signing: KeyObject;
  private readonly linkKey: Buffer;
  private readonly stark: string;

  constructor(seed: Uint8Array) {
    const derive = (use: string) => Buffer.from(hkdfSync('sha256', seed, Buffer.from('obiba/recovery-desk/v1'), Buffer.from(use), 32));
    this.signing = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, derive('sign')]), format: 'der', type: 'pkcs8' });
    this.publicKey = `ed25519:${base58.encode(createPublicKey(this.signing).export({ format: 'der', type: 'spki' }).subarray(-32))}`;
    this.boxSecret = derive('box');
    this.boxPublic = boxPublicKey(this.boxSecret);
    this.storageKey = derive('storage');
    this.linkKey = derive('link');
    this.stark = `0x${ec.starkCurve.grindKey(derive('stark'))}`;
    this.starkPublic = ec.starkCurve.getStarkKey(this.stark);
  }

  sign(digest: Uint8Array): string {
    return sign(null, digest, this.signing).toString('base64');
  }

  signStark(digest: string): StarkSignature {
    return signCouncil(this.stark, digest);
  }

  linkHash(id: string, secret: string): Buffer {
    return createHmac('sha256', this.linkKey).update(`${id}:${secret}`).digest();
  }

  sessionTag(body: string): Buffer {
    return createHmac('sha256', this.linkKey).update(`session|${body}`).digest();
  }
}

export class Keyring {
  readonly current: DeskKeys;
  private readonly all: readonly DeskKeys[];

  constructor(current: DeskKeys, retired: readonly DeskKeys[] = []) {
    this.current = current;
    this.all = [current, ...retired];
    if (new Set(this.all.map((k) => k.publicKey)).size !== this.all.length) throw new Error('each desk seed can be listed once');
  }

  get publicKeys(): string[] {
    return this.all.map((k) => k.publicKey);
  }

  find(publicKey: string | undefined): DeskKeys | null {
    return this.all.find((k) => k.publicKey === publicKey) ?? null;
  }

  opensLink(id: string, secret: string, hash: Buffer): boolean {
    return this.all.some((k) => timingSafeEqual(k.linkHash(id, secret), hash));
  }
}
