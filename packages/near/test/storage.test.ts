import { LocalSigner, RpcError, StorageSponsor, type NearRpc } from '../src';
import { headroomFor, storageTopUp, STORAGE_MARGIN_BYTES, YOCTO_PER_BYTE, ZERO_BALANCE_LIMIT_BYTES } from '../src/storage';

const view = (storage_usage: number, amount = '0', locked = '0') => ({ storage_usage, amount, locked });

describe('storage top-up', () => {
  it('sponsors nothing while the account stays a zero-balance account', () => {
    expect(storageTopUp(view(650), headroomFor('execute'))).toBe(0n);
    expect(storageTopUp(view(Number(ZERO_BALANCE_LIMIT_BYTES) - 64), 64n)).toBe(0n);
  });

  it('stakes the whole account once it would cross the zero-balance limit', () => {
    const usage = 700;
    const expected = (BigInt(usage) + headroomFor('add_device') + STORAGE_MARGIN_BYTES) * YOCTO_PER_BYTE;
    expect(storageTopUp(view(usage, '1000'), headroomFor('add_device'))).toBe(expected - 1000n);
  });

  it('counts balance the account already holds', () => {
    const need = (900n + 64n + STORAGE_MARGIN_BYTES) * YOCTO_PER_BYTE;
    expect(storageTopUp(view(900, need.toString()), 64n)).toBe(0n);
    expect(storageTopUp(view(900, (need - 5n).toString()), 64n)).toBe(5n);
  });

  it('gives storage-heavy methods more headroom', () => {
    expect(headroomFor('add_device')).toBeGreaterThan(headroomFor('execute'));
    expect(headroomFor('unknown_method')).toBe(32n);
    expect(headroomFor(undefined)).toBe(32n);
  });
});

describe('storage sponsor', () => {
  const sponsor = (failures: number) => {
    const reset = jest.fn(async () => undefined);
    let sent = 0;
    const rpc = {
      viewAccount: async () => view(709, '1'), finalBlock: async () => ({ height: 1n, hash: '1'.repeat(32), timestampNs: 0n }), viewAccessKey: async () => ({ nonce: 1 }),
      sendTx: async () => {
        sent += 1;
        if (sent <= failures) throw new RpcError('INVALID_TRANSACTION: InvalidNonce', 'handler');
        return { status: { SuccessValue: '' }, receipts_outcome: [] };
      },
    };
    return { reset, sent: () => sent, it: new StorageSponsor(rpc as unknown as NearRpc, new LocalSigner('11'.repeat(32), false), { next: async () => 2n, reset }, 'relay.near') };
  };

  it('resets a rejected nonce and tries once more', async () => {
    const s = sponsor(1);
    expect(await s.it.ensure('user.near', 'add_device')).toBeGreaterThan(0n);
    expect(s.reset).toHaveBeenCalledTimes(1);
    expect(s.sent()).toBe(2);
  });

  it('stops after the second rejection and leaves the nonce fresh', async () => {
    const s = sponsor(9);
    await expect(s.it.ensure('user.near', 'add_device')).rejects.toThrow('InvalidNonce');
    expect(s.reset).toHaveBeenCalledTimes(2);
    expect(s.sent()).toBe(2);
  });
});
