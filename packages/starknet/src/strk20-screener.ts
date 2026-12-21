import { ec, num, typedData } from 'starknet';
import { normalizeHex } from './assets';
import { strk20Felt } from './strk20-invoke';
import { isOfficialStrk20Pool, type Strk20Pool } from './strk20-pool';

const ADDRESS_LIMIT = (1n << 251n) - 256n;
const MAX_ISSUED_AT = 1n << 64n;

export type Strk20ScreeningAttestation = { issued_at: number; sig_r: string; sig_s: string };

export type Strk20ScreeningRequest = {
  depositor: string;
  asset: string;
  amountUnits: bigint;
};

export type Strk20ScreeningSigner = {
  readonly publicKey: string;
  sign(messageHash: string): Promise<{ r: string; s: string }>;
};

export type Strk20ScreeningBackend = {
  review(request: Strk20ScreeningRequest & { chainId: string }): Promise<boolean>;
};

function depositorFelt(value: string): string {
  const address = strk20Felt(value, ADDRESS_LIMIT);
  if (address === '0x0') throw new Error('Invalid STRK20 screening request');
  return address;
}

function chainIdShortString(chainId: string): string {
  const felt = strk20Felt(chainId);
  const digits = felt.slice(2);
  const text = Buffer.from(digits.length % 2 ? '0' + digits : digits, 'hex').toString('utf8');
  if (felt === '0x0' || !/^[\x20-\x7e]{1,31}$/.test(text) || normalizeHex('0x' + Buffer.from(text, 'utf8').toString('hex')) !== felt) {
    throw new Error('Invalid STRK20 screening request');
  }
  return text;
}

export function strk20ScreeningMessageHash(depositor: string, issuedAt: number, chainId: string, signerPublicKey: string): string {
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0 || BigInt(issuedAt) >= MAX_ISSUED_AT) {
    throw new Error('Invalid STRK20 screening request');
  }
  const message = {
    domain: { name: 'Screening', version: '2', chainId: chainIdShortString(chainId), revision: '1' },
    primaryType: 'DepositorValidation',
    types: {
      StarknetDomain: [
        { name: 'name', type: 'shortstring' },
        { name: 'version', type: 'shortstring' },
        { name: 'chainId', type: 'shortstring' },
        { name: 'revision', type: 'shortstring' },
      ],
      DepositorValidation: [
        { name: 'depositor', type: 'ContractAddress' },
        { name: 'issued_at', type: 'u128' },
      ],
    },
    message: { depositor: depositorFelt(depositor), issued_at: String(issuedAt) },
  };
  return strk20Felt(num.toHex(typedData.getMessageHash(message, strk20Felt(signerPublicKey))));
}

export function verifyStrk20ScreeningAttestation(input: {
  depositor: string;
  attestation: Strk20ScreeningAttestation;
  signerPublicKey: string;
  chainId: string;
  maxAgeSeconds: number;
  now: number;
}): boolean {
  try {
    const { issued_at: issuedAt, sig_r: r, sig_s: s } = input.attestation;
    const nowSeconds = Math.floor(input.now / 1000);
    if (!Number.isSafeInteger(input.maxAgeSeconds) || input.maxAgeSeconds <= 0 ||
        !Number.isSafeInteger(issuedAt) || issuedAt <= 0 || issuedAt > nowSeconds ||
        nowSeconds - issuedAt > input.maxAgeSeconds) return false;
    const publicKey = strk20Felt(input.signerPublicKey);
    if (publicKey === '0x0') return false;
    const messageHash = strk20ScreeningMessageHash(input.depositor, issuedAt, input.chainId, publicKey);
    const signature = strk20Felt(r).slice(2).padStart(64, '0') + strk20Felt(s).slice(2).padStart(64, '0');
    if (BigInt(strk20Felt(r)) === 0n || BigInt(strk20Felt(s)) === 0n) return false;
    const digest = messageHash.slice(2).padStart(64, '0');
    const x = publicKey.slice(2).padStart(64, '0');
    return ['02', '03'].some((parity) => {
      try {
        return ec.starkCurve.verify(signature, digest, parity + x);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export function strk20LocalScreeningSigner(privateKey: string): Strk20ScreeningSigner {
  const key = strk20Felt(privateKey);
  if (key === '0x0') throw new Error('STRK20 screening key unavailable');
  const publicKey = strk20Felt(num.toHex(ec.starkCurve.getStarkKey(key)));
  return {
    publicKey,
    async sign(messageHash: string) {
      const signature = ec.starkCurve.sign(strk20Felt(messageHash).slice(2).padStart(64, '0'), key.slice(2).padStart(64, '0'));
      return { r: strk20Felt(num.toHex(signature.r)), s: strk20Felt(num.toHex(signature.s)) };
    },
  };
}

export class Strk20Screener {
  private readonly issued = new Map<string, number>();

  constructor(
    private readonly signer: Strk20ScreeningSigner,
    private readonly pool: Strk20Pool,
    private readonly chainId: string,
    private readonly backend: Strk20ScreeningBackend,
    private readonly maxAgeSeconds: number,
    private readonly clock: () => number = Date.now,
  ) {
    if (isOfficialStrk20Pool(pool)) throw new Error('STRK20 screening unavailable');
    if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds <= 0) throw new Error('STRK20 screening unavailable');
    chainIdShortString(chainId);
    if (strk20Felt(signer.publicKey) === '0x0') throw new Error('STRK20 screening key unavailable');
  }

  get publicKey(): string {
    return strk20Felt(this.signer.publicKey);
  }

  get poolAddress(): string {
    return this.pool.address;
  }

  async attest(request: Strk20ScreeningRequest): Promise<Strk20ScreeningAttestation | null> {
    const depositor = depositorFelt(request.depositor);
    if (typeof request.amountUnits !== 'bigint' || request.amountUnits <= 0n || request.amountUnits >= 1n << 128n) {
      throw new Error('Invalid STRK20 screening request');
    }
    const issuedAt = Math.floor(this.clock() / 1000);
    if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) throw new Error('Invalid STRK20 screening request');
    for (const [key, at] of this.issued) if (issuedAt - at > this.maxAgeSeconds) this.issued.delete(key);
    const slot = `${depositor}:${issuedAt}`;
    if (this.issued.has(slot)) return null;
    if (!(await this.backend.review({ ...request, depositor, chainId: this.chainId }))) return null;
    const messageHash = strk20ScreeningMessageHash(depositor, issuedAt, this.chainId, this.publicKey);
    const { r, s } = await this.signer.sign(messageHash);
    const attestation = { issued_at: issuedAt, sig_r: strk20Felt(r), sig_s: strk20Felt(s) };
    if (!verifyStrk20ScreeningAttestation({ depositor, attestation, signerPublicKey: this.publicKey,
      chainId: this.chainId, maxAgeSeconds: this.maxAgeSeconds, now: this.clock() })) {
      throw new Error('STRK20 screening unavailable');
    }
    this.issued.set(slot, issuedAt);
    return attestation;
  }
}
