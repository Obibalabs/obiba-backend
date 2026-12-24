import { agentStepError } from '../src/modules/starknet.resolver';
import { Strk20SavingsProvider } from '../src/modules/savings/strk20.provider';

const code = (reason: string) => agentStepError(reason).extensions.code;

test('a repeated savings step is a conflict, not an outage', () => {
  expect(code('Private Savings is unavailable right now <- STRK20 operation already running')).toBe('CONFLICT');
  expect(code('Private Savings is unavailable right now <- STRK20 operation unavailable')).toBe('CONFLICT');
  expect(code('Private Savings is unavailable right now <- STRK20 approval unavailable')).toBe('CONFLICT');
  expect(code('Private Savings is unavailable right now <- status 502')).toBe('SERVICE_PAUSED');
});

test('money that left Savings for an outside wallet is told apart from a move to Public', async () => {
  const at = new Date('2026-12-24T14:28:22Z');
  const row = (id: string) => ({ id, direction: 'WITHDRAW', amount_units: '150000', state: 'SUBMITTED', tx_hash: null, updated_at: at });
  const query = jest.fn(async (sql: string) => ({
    rows: sql.includes('strk20_savings_history') ? [row('a'), row('b')] : sql.includes('ops.withdrawal_orders') ? [{ id: 'a' }] : [],
  }));
  const provider = Object.assign(Object.create(Strk20SavingsProvider.prototype), {
    id: 'starknet-strk20', pool: { connect: async () => ({ query, release: () => undefined }) }, explorer: () => null,
  }) as Strk20SavingsProvider;
  const account = { accountRef: '11111111-1111-4111-8111-111111111111', asset: { decimals: 6 } };
  const rows = await provider.readHistory({ uid: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAA', scope: 'PERSONAL' } as never, account as never, 10);
  expect(rows.map((r) => [r.id, r.verb])).toEqual([['a', 'PAYOUT'], ['b', 'WITHDRAW']]);
});
