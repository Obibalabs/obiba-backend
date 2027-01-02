import { FREE_KINDS, PROVIDER_FEE_RECIPIENT, appFeesOf, chargedBps, decideFee, obibaFeeUnits } from '../src';

test.each([...FREE_KINDS])('%s is free whatever the policy says', (kind) => {
  expect(appFeesOf(decideFee(kind, 100, 'fees.near'))).toEqual({});
});

test('withdrawals carry one fee and never run without somewhere to send it', () => {
  expect(appFeesOf(decideFee('WITHDRAWAL', 100, 'fees.near'))).toEqual({ appFees: [{ recipient: 'fees.near', fee: 100 }] });
  expect(appFeesOf(decideFee('WITHDRAWAL', 0, 'fees.near'))).toEqual({});
  expect(() => decideFee('WITHDRAWAL', 100, undefined)).toThrow();
  expect(() => decideFee('WITHDRAWAL', 301, 'fees.near')).toThrow();
  expect(() => decideFee('BUSINESS_COLLECTION', 101, null)).toThrow();
});

test('rounds the fee up so the fee and the amount received always add up', () => {
  for (const [amount, fee] of [[50_000_000n, 500_000n], [199n, 2n], [1n, 1n], [100n, 1n], [101n, 2n], [0n, 0n]] as const) {
    expect(obibaFeeUnits(amount, 100)).toBe(fee);
    expect(amount - obibaFeeUnits(amount, 100)).toBe((amount * 9_900n) / 10_000n);
  }
  expect(() => obibaFeeUnits(-1n, 100)).toThrow();
});

test('reads the fee from the quote itself', () => {
  expect(chargedBps({ appFees: [{ recipient: 'a', fee: 100 }] })).toBe(100);
  expect(chargedBps({ appFees: [] })).toBe(0);
  expect(chargedBps(null)).toBe(0);
  expect(chargedBps({ appFees: [{ recipient: PROVIDER_FEE_RECIPIENT, fee: 20 }, { recipient: 'a', fee: 100 }] })).toBe(100);
});
