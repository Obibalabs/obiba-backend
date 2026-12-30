import { hkdfSync } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { boxPublicKey } from '@obiba/domain';
import { signCouncil, type StarkSignature } from '@obiba/starknet-service';
import { ec } from 'starknet';

export class RecoveryKeys {
  readonly boxSecret: Buffer;
  readonly boxPublic: string;
  readonly starkPublic: string;
  private readonly stark: string;

  constructor(seed: Uint8Array) {
    const derive = (use: string) => Buffer.from(hkdfSync('sha256', seed, Buffer.from('obiba/guardian-recovery/v1'), Buffer.from(use), 32));
    this.boxSecret = derive('box');
    this.boxPublic = boxPublicKey(this.boxSecret);
    this.stark = `0x${ec.starkCurve.grindKey(derive('stark'))}`;
    this.starkPublic = ec.starkCurve.getStarkKey(this.stark);
  }

  signStark(digest: string): StarkSignature {
    return signCouncil(this.stark, digest);
  }
}

export function readRecoverySeed(file: string): Buffer {
  if ((statSync(file).mode & 0o077) !== 0) throw new Error('the recovery seed file must be readable by its owner only');
  const text = readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(text)) throw new Error('the recovery seed file must hold 32 bytes in hex');
  return Buffer.from(text, 'hex');
}
