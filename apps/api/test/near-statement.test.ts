import { defaultEarnInstrument, PRIVATE_USDC_ASSET_ID } from '@obiba/intents';
import { statementOf, type ConfidentialMove } from '../src/modules/savings/near-confidential.provider';

const EARN = defaultEarnInstrument().assetId;
const ONE = 10n ** 18n;
const move = (day: number, m: Partial<ConfidentialMove>): ConfidentialMove => ({
  id: `m${day}`, kind: 'ADD', fromAsset: 'bnb', toAsset: PRIVATE_USDC_ASSET_ID, amountUnits: '0', outUnits: '0', decimals: 18, label: null, at: `2026-11-${String(day).padStart(2, '0')}T10:00:00.000Z`, ...m,
});
const day = (d: number) => new Date(`2026-11-${String(d).padStart(2, '0')}T00:00:00.000Z`);
const moves = [
  move(2, { amountUnits: (10n * ONE).toString(), outUnits: '9990000' }),
  move(5, { kind: 'EARN_ON', fromAsset: PRIVATE_USDC_ASSET_ID, toAsset: EARN, amountUnits: '4000000', outUnits: (3n * ONE).toString(), decimals: 6 }),
  move(8, { kind: 'EARN_OFF', fromAsset: EARN, toAsset: PRIVATE_USDC_ASSET_ID, amountUnits: (3n * ONE).toString(), outUnits: '4100000', decimals: 6 }),
  move(12, { kind: 'WITHDRAW', fromAsset: PRIVATE_USDC_ASSET_ID, toAsset: 'bnb', amountUnits: '1000000', outUnits: '1' }),
  move(15, { kind: 'SALARY', fromAsset: null, toAsset: null, amountUnits: '2000000', outUnits: '2000000', decimals: 6, label: 'Shop' }),
];
const adds = (b: ReturnType<typeof statementOf>) => b.rows.reduce((sum, r) => sum + BigInt(r.units), b.opening.balance) === b.closing.balance;

test('every kind of move is listed and the balance adds up once Earn is off', () => {
  const b = statementOf(moves, day(1), day(20));
  expect(b.rows.map((r) => [r.verb, r.units])).toEqual([['ADD', '9990000'], ['EARN_ON', '-4000000'], ['EARN_OFF', '4100000'], ['WITHDRAW', '-1000000'], ['SALARY', '2000000']]);
  expect(b).toMatchObject({ provable: true, opening: { balance: 0n }, closing: { balance: 11_090_000n, shares: 0n } });
  expect(adds(b)).toBe(true);
});

test('no balance is claimed while money is in Earn at either end', () => {
  expect(statementOf(moves, day(1), day(6)).provable).toBe(false);
  expect(statementOf(moves, day(6), day(20)).provable).toBe(false);
  expect(statementOf(moves, day(10), day(20))).toMatchObject({ provable: true, opening: { balance: 10_090_000n } });
});

test('money added to or taken from Earn directly is shown as two lines that leave the balance alone', () => {
  const direct = [
    move(2, { toAsset: EARN, amountUnits: (5n * ONE).toString(), outUnits: (4n * ONE).toString() }),
    move(9, { kind: 'WITHDRAW', fromAsset: EARN, toAsset: 'bnb', amountUnits: (4n * ONE).toString(), outUnits: (51n * ONE / 10n).toString() }),
  ];
  const b = statementOf(direct, day(1), day(20));
  expect(b.rows.map((r) => [r.id, r.verb, r.units])).toEqual([['m2', 'ADD', '5000000'], ['m2:earn', 'EARN_ON', '-5000000'], ['m9', 'EARN_OFF', '5100000'], ['m9:earn', 'WITHDRAW', '-5100000']]);
  expect(b).toMatchObject({ provable: true, closing: { balance: 0n, shares: 0n } });
  expect(adds(b)).toBe(true);
});

test('records that would go below zero are not trusted, and the end of a period belongs to the next', () => {
  expect(statementOf(moves.slice(3), day(1), day(20)).provable).toBe(false);
  expect(statementOf([move(5, { outUnits: '1000000', at: day(5).toISOString() })], day(1), day(5)).rows).toEqual([]);
});
