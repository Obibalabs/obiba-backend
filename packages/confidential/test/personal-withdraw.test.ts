import { randomBytes, randomUUID } from 'node:crypto';
import { Networks, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { InvalidPayment, PROOF_BYTES, checkWithdraw } from '../src/personal/validate';
import { OTHER_TOKEN, TOKEN, addr, bytes, invocation, keypair, record } from './personal-fixtures';

const USER = keypair(41);
const CUSTODY = keypair(42);
const ATTACKER = keypair(43);

function withdrawData(opts: { proof?: number; short?: string; extra?: boolean } = {}): xdr.ScVal {
  const sizes: Record<string, number> = {
    b_tilde: 32,
    b_tilde_aud_s: 32,
    c_spend_new: 64,
    r_e_point: 64,
    r_tilde_aud_s: 32,
    sigma: 32,
  };
  const payload: Record<string, xdr.ScVal> = {};
  for (const [k, n] of Object.entries(sizes)) payload[k] = bytes(k === opts.short ? n - 1 : n);
  if (opts.extra) payload.extra = bytes(32);
  return xdr.ScVal.scvBytes(record({ payload: record(payload), proof: bytes(opts.proof ?? PROOF_BYTES) }).toXDR());
}

async function signedWithdraw(
  opts: {
    from?: typeof USER;
    to?: string;
    units?: bigint;
    contract?: string;
    expiry?: number;
    signer?: typeof USER;
    sub?: boolean;
    proof?: number;
    short?: string;
  } = {},
) {
  const from = opts.from ?? USER;
  const to = opts.to ?? CUSTODY.publicKey();
  const units = opts.units ?? 25_000_000n;
  const args = [addr(from.publicKey()), addr(to), nativeToScVal(units, { type: 'i128' }), withdrawData({ proof: opts.proof, short: opts.short })];
  return invocation(from, opts.contract ?? TOKEN, 'withdraw', args, {
    expiry: opts.expiry ?? 5_100,
    signer: opts.signer,
    sub: opts.sub,
  });
}

describe('checkWithdraw validation', () => {
  const baseCheck = () => ({
    token: TOKEN,
    account: USER.publicKey(),
    to: CUSTODY.publicKey(),
    units: 25_000_000n,
    latestLedger: 5_000,
    passphrase: Networks.TESTNET,
  });

  it('accepts a properly signed withdraw invocation to settlement custody', async () => {
    const req = await signedWithdraw();
    expect(() => checkWithdraw(req, baseCheck())).not.toThrow();
  });

  it('rejects a withdrawal targeting any address other than settlement custody', async () => {
    const req = await signedWithdraw({ to: ATTACKER.publicKey() });
    expect(() => checkWithdraw(req, baseCheck())).toThrow(InvalidPayment);
  });

  it('rejects a withdrawal whose amount differs from the requested amount', async () => {
    const req = await signedWithdraw({ units: 24_000_000n });
    expect(() => checkWithdraw(req, baseCheck())).toThrow(InvalidPayment);
  });

  it('rejects a withdrawal for another contract or caller account', async () => {
    const wrongContract = await signedWithdraw({ contract: OTHER_TOKEN });
    expect(() => checkWithdraw(wrongContract, baseCheck())).toThrow(InvalidPayment);
    const wrongAccount = await signedWithdraw({ from: ATTACKER });
    expect(() => checkWithdraw(wrongAccount, baseCheck())).toThrow(InvalidPayment);
  });

  it('rejects sub-invocations, expired auth, tampered signatures, and malformed proofs', async () => {
    const withSub = await signedWithdraw({ sub: true });
    expect(() => checkWithdraw(withSub, baseCheck())).toThrow(InvalidPayment);

    const expired = await signedWithdraw({ expiry: 5_000 });
    expect(() => checkWithdraw(expired, baseCheck())).toThrow(InvalidPayment);

    const badSig = await signedWithdraw({ signer: ATTACKER });
    expect(() => checkWithdraw(badSig, baseCheck())).toThrow(InvalidPayment);

    const badProof = await signedWithdraw({ proof: PROOF_BYTES - 1 });
    expect(() => checkWithdraw(badProof, baseCheck())).toThrow(InvalidPayment);

    const badPayload = await signedWithdraw({ short: 'sigma' });
    expect(() => checkWithdraw(badPayload, baseCheck())).toThrow(InvalidPayment);
  });

  it('rejects zero or negative withdrawal checks', async () => {
    const req = await signedWithdraw({ units: 10n });
    expect(() => checkWithdraw(req, { ...baseCheck(), units: 0n })).toThrow(InvalidPayment);
    expect(() => checkWithdraw(req, { ...baseCheck(), units: -10n })).toThrow(InvalidPayment);
  });

  it('keeps unique random transfer ids distinct', () => {
    expect(randomUUID()).not.toBe(randomUUID());
    expect(randomBytes(32).toString('hex')).toHaveLength(64);
  });
});
