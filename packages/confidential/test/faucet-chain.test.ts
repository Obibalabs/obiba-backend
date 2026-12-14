import { Account, Keypair, Networks, TransactionBuilder, rpc, xdr } from '@stellar/stellar-sdk';
import { SorobanPersonalChain } from '../src/personal/chain';

const key = Keypair.random();
const envelope = new TransactionBuilder(new Account(key.publicKey(), '0'), { fee: '100', networkPassphrase: Networks.TESTNET }).setTimebounds(100, 160).build().toXDR();

function setup(status: string, value?: xdr.ScVal, oldest = 90, latest = 170) {
  const server = {
    getTransaction: jest.fn(async () => ({ status, returnValue: value, oldestLedgerCloseTime: oldest, latestLedgerCloseTime: latest })),
    sendTransaction: jest.fn(async () => ({ status: 'PENDING' })),
  };
  const chain = new SorobanPersonalChain(server as unknown as rpc.Server, Networks.TESTNET, 'token', 'auditor', { funder: key, registrar: key, owner: key });
  return { chain, server };
}

it.each([['Deposited', 'sent'], ['PoolCapExceeded', 'failed'], ['PoolCapUnset', 'failed']])('checks the confirmed deposit receipt %s', async (receipt, state) => {
  const { chain, server } = setup('SUCCESS', xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(receipt)]));
  expect(await chain.settleDeposit(envelope)).toBe(state);
  expect(server.sendTransaction).not.toHaveBeenCalled();
});

it('keeps an unreadable confirmed result pending for reconciliation', async () => {
  const { chain } = setup('SUCCESS');
  await expect(chain.settleDeposit(envelope)).rejects.toThrow('missing deposit result');
});

it('retries the persisted envelope while it can still be accepted', async () => {
  const { chain, server } = setup('NOT_FOUND', undefined, 90, 140);
  expect(await chain.settleDeposit(envelope)).toBe('sending');
  expect(server.sendTransaction.mock.calls).toHaveLength(1);
});

it('allows retry after expiry only when retained ledgers cover its submission window', async () => {
  const { chain, server } = setup('NOT_FOUND');
  expect(await chain.settleDeposit(envelope)).toBe('failed');
  expect(server.sendTransaction).not.toHaveBeenCalled();
  const old = setup('NOT_FOUND', undefined, 150);
  expect(await old.chain.settleDeposit(envelope)).toBe('sending');
});

it('allows retry after a definitive chain failure', async () => {
  const { chain } = setup('FAILED');
  expect(await chain.settleDeposit(envelope)).toBe('failed');
});

it('keeps an unknown confirmed receipt pending instead of permitting a second payment', async () => {
  const { chain } = setup('SUCCESS', xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Unknown')]));
  await expect(chain.settleDeposit(envelope)).rejects.toThrow('unknown deposit result');
});
