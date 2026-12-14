import { Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { AssemblyRejected, SorobanTxFactory, type InvocationRequest } from '../src/soroban';
import { KeypairSigner } from '../src/signer';

const contract = StrKey.encodeContract(Buffer.alloc(32, 7));
const signer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const factory = new SorobanTxFactory(new KeypairSigner(signer), Networks.TESTNET, '1000', 5_000_000n);

function request(fn = 'merge'): InvocationRequest {
  return { contract, fn, args: [nativeToScVal(1, { type: 'u32' }).toXDR('base64')], auth: [] };
}

function rebuild(xdrText: string, change: { fee?: string; maxTime?: number }): string {
  const tx = TransactionBuilder.fromXDR(xdrText, Networks.TESTNET);
  const b = TransactionBuilder.cloneFrom(tx as never, {
    fee: change.fee ?? (tx as { fee: string }).fee,
    timebounds: { minTime: 0, maxTime: change.maxTime ?? Number((tx as { timeBounds: { maxTime: string } }).timeBounds.maxTime) },
  } as never);
  return b.build().toXDR();
}

test('an assembled transaction with a higher fee under the cap is signed', async () => {
  const built = factory.build(request(), signer.publicKey(), '41', 1_800_000_000);
  const signed = await factory.sign(rebuild(built.xdr, { fee: '400000' }), built.xdr);
  expect(signed.hash).toHaveLength(64);
});

test('a fee above the cap is refused', async () => {
  const built = factory.build(request(), signer.publicKey(), '41', 1_800_000_000);
  await expect(factory.sign(rebuild(built.xdr, { fee: '9000000' }), built.xdr)).rejects.toThrow(AssemblyRejected);
});

test('changed time bounds are refused', async () => {
  const built = factory.build(request(), signer.publicKey(), '41', 1_800_000_000);
  await expect(factory.sign(rebuild(built.xdr, { maxTime: 1_900_000_000 }), built.xdr)).rejects.toThrow('time bounds changed');
});

test('a different invocation is refused', async () => {
  const built = factory.build(request('merge'), signer.publicKey(), '41', 1_800_000_000);
  const other = factory.build(request('withdraw'), signer.publicKey(), '41', 1_800_000_000);
  await expect(factory.sign(other.xdr, built.xdr)).rejects.toThrow('invocation changed');
});

test('a different source or sequence is refused', async () => {
  const built = factory.build(request(), signer.publicKey(), '41', 1_800_000_000);
  const other = factory.build(request(), signer.publicKey(), '42', 1_800_000_000);
  await expect(factory.sign(other.xdr, built.xdr)).rejects.toThrow('source or sequence changed');
  expect(xdr.TransactionEnvelope.fromXDR(built.xdr, 'base64')).toBeDefined();
});

test('a transaction whose source is not the relayer account is never signed', async () => {
  const stranger = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
  const built = factory.build(request(), stranger, '41', 1_800_000_000);
  await expect(factory.sign(built.xdr, built.xdr)).rejects.toThrow('source is not the relayer account');
});
