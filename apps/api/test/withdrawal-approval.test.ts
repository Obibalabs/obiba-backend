import { approvedByPasskey } from '../src/modules/withdrawal-orders.service';

test('every withdrawal whose transaction is not itself signed by a passkey needs an approval', () => {
  expect(approvedByPasskey({ execution: 'LEDGER_PAYOUT', providerId: null })).toBe(true);
  expect(approvedByPasskey({ execution: 'COMBINED', providerId: null })).toBe(true);
  expect(approvedByPasskey({ execution: 'SAVINGS_ROUTED', providerId: 'starknet-strk20' })).toBe(true);
  expect(approvedByPasskey({ execution: 'SAVINGS_ROUTED', providerId: 'stellar-confidential' })).toBe(true);
  expect(approvedByPasskey({ execution: 'SAVINGS_DIRECT', providerId: 'stellar-confidential' })).toBe(true);
  expect(approvedByPasskey({ execution: 'SAVINGS_DIRECT', providerId: 'a-future-provider' })).toBe(true);
});

test('leaves out only transactions the passkey signs on chain', () => {
  expect(approvedByPasskey({ execution: 'SAVINGS_DIRECT', providerId: 'starknet-strk20' })).toBe(false);
  expect(approvedByPasskey({ execution: 'ACCOUNT_TRANSFER', providerId: null })).toBe(false);
});
