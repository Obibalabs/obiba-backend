import { Keypair, xdr } from '@stellar/stellar-sdk';
import { spendable } from '../src/soroban';

const ID = xdr.PublicKey.fromXDR(Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).xdrPublicKey().toXDR()).toXdrObject();

function entry(balance: bigint, subentries: number, ext: xdr.AccountEntryWire['ext'] = { v: 0 }): xdr.AccountEntry {
  return xdr.AccountEntry.fromXdrObject({
    accountId: ID,
    balance,
    seqNum: 1n,
    numSubEntries: subentries,
    inflationDest: null,
    flags: 0,
    homeDomain: '' as never,
    thresholds: Buffer.from([1, 0, 0, 0]) as never,
    signers: [],
    ext,
  });
}

function v1(selling: bigint, sponsoring?: number, sponsored = 0): xdr.AccountEntryWire['ext'] {
  return {
    v: 1,
    v1: {
      liabilities: { buying: 0n, selling },
      ext: sponsoring === undefined ? { v: 0 } : { v: 2, v2: { numSponsored: sponsored, numSponsoring: sponsoring, signerSponsoringIDs: [], ext: { v: 0 } } },
    },
  };
}

test('an account at its minimum reserve has nothing to pay fees with', () => {
  expect(spendable(entry(10_000_000n, 0))).toBe(0n);
  expect(spendable(entry(10_000_100n, 0))).toBe(100n);
});

test('subentries, sponsorships and selling liabilities reduce what can pay fees', () => {
  expect(spendable(entry(30_000_000n, 3))).toBe(5_000_000n);
  expect(spendable(entry(30_000_000n, 0, v1(4_000_000n)))).toBe(16_000_000n);
  expect(spendable(entry(30_000_000n, 1, v1(0n, 2, 1)))).toBe(10_000_000n);
  expect(spendable(entry(9_000_000n, 4))).toBe(0n);
});
