import { readFileSync } from 'node:fs';
import { STRK20_OFFICIAL_SEPOLIA_POOL, STRK20_SEPOLIA_POOL_CLASS, strk20Pool } from '../src/strk20-pool';
import {
  Strk20Screener, strk20LocalScreeningSigner, strk20ScreeningMessageHash, verifyStrk20ScreeningAttestation,
  type Strk20ScreeningBackend, type Strk20ScreeningSigner,
} from '../src/strk20-screener';

type ScreeningVector = { name: string; chain_id: string; depositor: string; issued_at: number; message_hash: string; sig_r: string; sig_s: string };
const vectors = JSON.parse(readFileSync(`${__dirname}/fixtures-screening-vectors.json`, 'utf8')) as
  { signer_private_key: string; signer_public_key: string; vectors: ScreeningVector[] };

const SEPOLIA = '0x534e5f5345504f4c4941';
const isolated = strk20Pool('0x44c1cf0f2d4a4d2c6d7eb6cbb1a2c71cb0d4c07f4b2e9b3d2b6e2a3f4c5d6e7', STRK20_SEPOLIA_POOL_CLASS);
const depositor = '0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7';
const approve: Strk20ScreeningBackend = { review: async () => true };
const asset = '0x512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';

function screener(overrides: {
  backend?: Strk20ScreeningBackend; clock?: () => number; signer?: Strk20ScreeningSigner; maxAge?: number;
} = {}) {
  const signer = overrides.signer ?? strk20LocalScreeningSigner(vectors.signer_private_key);
  return new Strk20Screener(signer, isolated, SEPOLIA, overrides.backend ?? approve,
    overrides.maxAge ?? 300, overrides.clock ?? (() => 1716579600_000));
}

test('reproduces every upstream SNIP-12 screening vector', () => {
  const signer = strk20LocalScreeningSigner(vectors.signer_private_key);
  expect(signer.publicKey).toBe(vectors.signer_public_key);
  for (const vector of vectors.vectors) {
    expect(strk20ScreeningMessageHash(vector.depositor, vector.issued_at, vector.chain_id, vectors.signer_public_key))
      .toBe(vector.message_hash);
  }
});

test('accepts every upstream signature and rejects a tampered one', () => {
  for (const vector of vectors.vectors) {
    const attestation = { issued_at: vector.issued_at, sig_r: vector.sig_r, sig_s: vector.sig_s };
    const common = { depositor: vector.depositor, signerPublicKey: vectors.signer_public_key,
      chainId: vector.chain_id, maxAgeSeconds: 300, now: (vector.issued_at + 10) * 1000 };
    expect(verifyStrk20ScreeningAttestation({ ...common, attestation })).toBe(true);
    expect(verifyStrk20ScreeningAttestation({ ...common, attestation: { ...attestation, sig_s: vector.sig_r } })).toBe(false);
    expect(verifyStrk20ScreeningAttestation({ ...common, attestation, depositor: '0x1' })).toBe(false);
    expect(verifyStrk20ScreeningAttestation({ ...common, attestation, chainId: '0x4f42494241' })).toBe(false);
    expect(verifyStrk20ScreeningAttestation({ ...common, attestation, signerPublicKey: '0x7f1fff02c3801d82c9b233faefb45f99631c4c85a3325b785884e38ee56ae47' })).toBe(false);
  }
});

test('rejects expired, future-dated and zero attestations', () => {
  const vector = vectors.vectors[1]!;
  const attestation = { issued_at: vector.issued_at, sig_r: vector.sig_r, sig_s: vector.sig_s };
  const common = { depositor: vector.depositor, signerPublicKey: vectors.signer_public_key, chainId: vector.chain_id, maxAgeSeconds: 300 };
  expect(verifyStrk20ScreeningAttestation({ ...common, attestation, now: (vector.issued_at + 300) * 1000 })).toBe(true);
  expect(verifyStrk20ScreeningAttestation({ ...common, attestation, now: (vector.issued_at + 301) * 1000 })).toBe(false);
  expect(verifyStrk20ScreeningAttestation({ ...common, attestation, now: (vector.issued_at - 1) * 1000 })).toBe(false);
  expect(verifyStrk20ScreeningAttestation({ ...common, attestation: { ...attestation, sig_r: '0x0' }, now: vector.issued_at * 1000 })).toBe(false);
  expect(verifyStrk20ScreeningAttestation({ ...common, attestation: { ...attestation, issued_at: 0 }, now: vector.issued_at * 1000 })).toBe(false);
  expect(verifyStrk20ScreeningAttestation({ ...common, attestation, maxAgeSeconds: 0, now: vector.issued_at * 1000 })).toBe(false);
});

test('refuses to act as the screener for the official shared pool', () => {
  const signer = strk20LocalScreeningSigner(vectors.signer_private_key);
  expect(() => new Strk20Screener(signer, strk20Pool(STRK20_OFFICIAL_SEPOLIA_POOL, STRK20_SEPOLIA_POOL_CLASS), SEPOLIA, approve, 300)).toThrow('STRK20 screening unavailable');
  expect(() => new Strk20Screener(signer, isolated, SEPOLIA, approve, 0)).toThrow('STRK20 screening unavailable');
  expect(() => new Strk20Screener(signer, isolated, '0x0', approve, 300)).toThrow('Invalid STRK20 screening request');
});

test('signs an attestation the verifier and the configured pool accept', async () => {
  const subject = screener();
  const attestation = await subject.attest({ depositor, asset, amountUnits: 10_000_000n });
  expect(attestation).not.toBeNull();
  expect(subject.poolAddress).toBe(isolated.address);
  expect(verifyStrk20ScreeningAttestation({ depositor, attestation: attestation!, signerPublicKey: subject.publicKey,
    chainId: SEPOLIA, maxAgeSeconds: 300, now: 1716579600_000 })).toBe(true);
  expect(attestation!.issued_at).toBe(1716579600);
  expect(attestation!.sig_r).toBe(vectors.vectors[1]!.sig_r);
});

test('refuses to re-sign the same depositor and second, and honours the backend decision', async () => {
  const subject = screener();
  await expect(subject.attest({ depositor, asset, amountUnits: 1n })).resolves.not.toBeNull();
  await expect(subject.attest({ depositor, asset, amountUnits: 1n })).resolves.toBeNull();
  await expect(subject.attest({ depositor: '0x1234', asset, amountUnits: 1n })).resolves.not.toBeNull();
  const declining = screener({ backend: { review: async () => false } });
  await expect(declining.attest({ depositor, asset, amountUnits: 1n })).resolves.toBeNull();
});

test('rejects unusable screening requests', async () => {
  const subject = screener();
  await expect(subject.attest({ depositor: '0x0', asset, amountUnits: 1n })).rejects.toThrow('Invalid STRK20 screening request');
  await expect(subject.attest({ depositor, asset, amountUnits: 0n })).rejects.toThrow('Invalid STRK20 screening request');
  await expect(subject.attest({ depositor, asset, amountUnits: 1n << 128n })).rejects.toThrow('Invalid STRK20 screening request');
  expect(() => strk20LocalScreeningSigner('0x0')).toThrow('STRK20 screening key unavailable');
});

test('passes the screening request through to a replaceable backend', async () => {
  const review = jest.fn(async () => true);
  const subject = screener({ backend: { review } });
  await subject.attest({ depositor, asset, amountUnits: 3_000_000n });
  expect(review).toHaveBeenCalledWith({ depositor, asset, amountUnits: 3_000_000n, chainId: SEPOLIA });
});

test('never signs with a key the caller cannot verify', async () => {
  const wrong = strk20LocalScreeningSigner('0xdeadbeef');
  const mismatched: Strk20ScreeningSigner = { publicKey: vectors.signer_public_key, sign: wrong.sign };
  await expect(screener({ signer: mismatched }).attest({ depositor, asset, amountUnits: 1n }))
    .rejects.toThrow('STRK20 screening unavailable');
});
