import type { SalaryRecord } from '@obiba/confidential';
import { amountOf, claimDefinitions, claimProblem, evaluateClaim, type QualifyingPayment } from '../src/modules/financial-proofs/claims';
import { matchEvidence, type SettledPayout } from '../src/modules/financial-proofs/evidence';

const NOW = new Date('2026-12-26T12:00:00Z');
const AMA = { name: 'Ama Studio', legalName: 'Ama Studio Ltd' };
const pay = (day: string, dollars = 1000, employer = AMA): QualifyingPayment => ({ payoutId: day, businessId: employer.name.replace(' ', '-'), employer, units: BigInt(dollars) * 1_000_000n, settledAt: new Date(`${day}T09:00:00Z`) });
const months = (...list: string[]) => list.map((m) => pay(`${m}-25`));
const six = months('2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12');
const check = (claim: string, payments: QualifyingPayment[], n: number | null = 6, minimum: number | null = null, now = NOW) => evaluateClaim({ claim, months: n, minimum }, payments, now);

describe('claims', () => {
  test('six consecutive months', () => {
    expect(check('SALARY_CONSECUTIVE', six)).toMatchObject({ ok: true, statement: 'Received verified salary payments for 6 consecutive months.', period: { from: '2026-07-01', to: '2026-12-26', text: 'July 2026 to December 2026' } });
    expect(check('SALARY_CONSECUTIVE', six, 6, null, new Date('2027-01-05T00:00:00Z'))).toMatchObject({ ok: true, period: { from: '2026-07-01', to: '2026-12-31' } });
    expect(check('SALARY_CONSECUTIVE', six, 6, null, new Date('2027-02-01T00:00:00Z'))).toEqual({ ok: false, reason: 'MISSED_MONTHS' });
  });

  test('the full statement lists every payment exactly and hides no missed month', () => {
    const list = [pay('2026-08-25', 1500), { ...pay('2026-07-25'), units: 1_000_123_456n }, pay('2026-10-25', 2000, { name: 'Kova', legalName: 'Kova Audio Ltd' }), pay('2026-12-25', 10), pay('2026-06-30', 9999)];
    const found = check('INCOME_STATEMENT', list);
    expect(found).toMatchObject({ ok: true, statement: 'Received 4,510.123456 USDC in verified salary over 6 months.', period: { text: 'July 2026 to December 2026' } });
    if (!found.ok) throw new Error('expected a statement');
    expect(found.payoutIds).toHaveLength(4);
    expect(found.detail).toEqual({
      currency: 'USDC', total: '4510.123456', average: '751.68', months: 6, monthsPaid: 4, partial: false,
      employers: [AMA, { name: 'Kova', legalName: 'Kova Audio Ltd' }],
      payments: [{ date: '2026-07-25', employer: 0, amount: '1000.123456' }, { date: '2026-08-25', employer: 0, amount: '1500.00' }, { date: '2026-10-25', employer: 1, amount: '2000.00' }, { date: '2026-12-25', employer: 0, amount: '10.00' }],
    });
    expect(check('INCOME_STATEMENT', months('2026-10', '2026-11'), 3)).toMatchObject({ ok: true, period: { text: 'September 2026 to November 2026' }, detail: { monthsPaid: 2 } });
    expect(check('INCOME_STATEMENT', months('2026-02'), 3)).toEqual({ ok: false, reason: 'NO_VERIFIED_SALARY' });
    expect(check('INCOME_STATEMENT', Array.from({ length: 201 }, () => pay('2026-12-01', 1)))).toEqual({ ok: false, reason: 'TOO_MANY_PAYMENTS' });
    expect([0n, 1n, 1_250_000n, 1_200_500_000n].map(amountOf)).toEqual(['0.00', '0.000001', '1.25', '1200.50']);
  });

  test('a chosen employer hides the others and says so', () => {
    const KOVA = { name: 'Kova', legalName: 'Kova Audio Ltd' };
    const both = [...months('2026-10', '2026-11', '2026-12'), pay('2026-11-05', 700, KOVA), pay('2026-12-05', 800, KOVA)];
    const choose = (employers: string[] | null, list = both) => evaluateClaim({ claim: 'INCOME_STATEMENT', months: 3, minimum: null, employers }, list, NOW);
    expect(choose(null)).toMatchObject({ ok: true, detail: { total: '4500.00', monthsPaid: 3, partial: false, employers: [AMA, KOVA] } });
    expect(choose(['Ama-Studio', 'Kova'])).toEqual(choose(null));
    const one = choose(['Kova']);
    expect(one).toMatchObject({ ok: true, statement: 'Received 1,500.00 USDC in verified salary from selected employers over 3 months.', payoutIds: ['2026-11-05', '2026-12-05'], detail: { total: '1500.00', monthsPaid: 2, partial: true, employers: [KOVA] } });
    expect(JSON.stringify(one)).not.toContain('Ama');
    expect(choose(['nobody'])).toEqual({ ok: false, reason: 'NO_VERIFIED_SALARY' });
    expect(choose(['Ama-Studio'], [...months('2026-12'), pay('2026-01-05', 700, KOVA)])).toMatchObject({ detail: { partial: false } });
    const twins = choose(null, [pay('2026-12-01'), { ...pay('2026-12-02'), businessId: 'other' }]);
    expect(twins).toMatchObject({ detail: { employers: [AMA, AMA], payments: [{ employer: 0 }, { employer: 1 }] } });
    for (const employers of [[], [''], ['a b'], Array.from({ length: 51 }, (_, i) => `b${i}`)]) expect(claimProblem({ claim: 'INCOME_STATEMENT', months: 3, minimum: null, employers })).toBe('employers');
    expect(claimProblem({ claim: 'SALARY_CONSECUTIVE', months: 3, minimum: null, employers: ['Kova'] })).toBe('employers');
  });

  test('only the full statement ever carries employers or amounts', () => {
    for (const d of claimDefinitions().filter((x) => x.type !== 'INCOME_STATEMENT')) {
      const found = check(d.type, months('2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'), d.months.length ? 6 : null, d.needsMinimum ? 500 : null);
      expect(found.ok).toBe(true);
      expect(d.detailed).toBe(false);
      expect(found).not.toHaveProperty('detail');
      expect(JSON.stringify({ ...found, payoutIds: [] })).not.toMatch(/Ama|1,?000/);
    }
  });

  test('a missed month fails consecutive but not five of six', () => {
    const five = six.filter((p) => p.payoutId !== '2026-09-25');
    expect(check('SALARY_CONSECUTIVE', five)).toEqual({ ok: false, reason: 'MISSED_MONTHS' });
    expect(check('SALARY_MOST_MONTHS', five)).toMatchObject({ ok: true, statement: 'Received verified salary payments in at least 5 of the last 6 months.' });
    expect(check('SALARY_MOST_MONTHS', five.slice(1))).toMatchObject({ ok: false });
  });

  test('two payments in one month never count as two months', () => {
    expect(check('SALARY_CONSECUTIVE', [...months('2026-11', '2026-12'), pay('2026-12-01')], 3)).toMatchObject({ ok: false });
  });

  test('new employees are told their history is short', () => {
    expect(check('SALARY_CONSECUTIVE', months('2026-11', '2026-12'))).toEqual({ ok: false, reason: 'NOT_ENOUGH_HISTORY' });
    expect(check('SALARY_CONSECUTIVE', [])).toEqual({ ok: false, reason: 'NO_VERIFIED_SALARY' });
  });

  test('regular pay allows no gap over 35 days', () => {
    expect(check('SALARY_REGULAR', months('2026-09', '2026-10', '2026-11', '2026-12'), 3)).toMatchObject({ ok: true, period: { from: '2026-09-26', to: '2026-12-26' } });
    expect(check('SALARY_REGULAR', [pay('2026-10-10'), pay('2026-12-20')], 3)).toEqual({ ok: false, reason: 'MISSED_MONTHS' });
    expect(check('SALARY_REGULAR', [pay('2026-12-20')], 3)).toEqual({ ok: false, reason: 'NOT_ENOUGH_HISTORY' });
  });

  test('amount claims hold at the boundary and never reveal the real figure', () => {
    expect(check('INCOME_MONTHLY_MINIMUM', six, 6, 1000)).toMatchObject({ ok: true });
    expect(check('INCOME_MONTHLY_MINIMUM', six, 6, 1001)).toEqual({ ok: false, reason: 'BELOW_AMOUNT' });
    const uneven = [pay('2026-10-25', 500), pay('2026-11-25', 1700), pay('2026-12-25', 800)];
    const average = check('INCOME_AVERAGE_MINIMUM', uneven, 3, 1000);
    expect(average).toMatchObject({ ok: true, statement: 'Received verified salary averaging at least 1,000 USDC a month over 3 months.' });
    expect(JSON.stringify({ ...average, payoutIds: [] })).not.toMatch(/500|1,?700|800/);
    expect(check('INCOME_AVERAGE_MINIMUM', uneven, 3, 1001)).toEqual({ ok: false, reason: 'BELOW_AMOUNT' });
    expect(check('INCOME_AVERAGE_MINIMUM', [pay('2026-12-25', 9000)], 6, 1000)).toMatchObject({ ok: false });
  });

  test('payment timing uses UTC months at the edges', () => {
    const edge: QualifyingPayment = { payoutId: 'edge', businessId: 'ama', employer: AMA, units: 1n, settledAt: new Date('2026-11-30T23:59:59Z') };
    expect(check('SALARY_CONSECUTIVE', [edge, ...months('2026-10')], 3, null, new Date('2026-12-01T00:00:00Z'))).toMatchObject({ ok: false });
    expect(check('SALARY_CONSECUTIVE', [edge, ...months('2026-09', '2026-10')], 3, null, new Date('2026-12-01T00:00:00Z'))).toMatchObject({ ok: true });
  });

  test('only offered claims, periods and whole amounts are accepted', () => {
    expect(claimDefinitions().map((d) => d.type)).toHaveLength(7);
    expect(claimProblem({ claim: 'BALANCE', months: 6, minimum: null })).toBe('claim');
    expect(claimProblem({ claim: 'SALARY_CONSECUTIVE', months: 5, minimum: null })).toBe('months');
    expect(claimProblem({ claim: 'SALARY_CONSECUTIVE', months: 6, minimum: 5 })).toBe('minimum');
    for (const minimum of [null, 0, -1, 1.5, 1_000_001]) expect(claimProblem({ claim: 'INCOME_MONTHLY_MINIMUM', months: 6, minimum })).toBe('minimum');
    expect(claimProblem({ claim: 'SALARY_RECENT', months: 3, minimum: null })).toBe('months');
  });
});

describe('matching the two payroll records', () => {
  const payout: SettledPayout = { payout_id: 'p1', business_id: 'b1', destination: null, units: '5', settled_at: NOW, problem: null, employer: 'Ama Studio', employer_legal: 'Ama Studio Ltd' };
  const record: SalaryRecord = { payoutId: 'p1', businessId: 'b1', recipient: 'me', units: '5', period: '2026-12', settled: true, approved: true, intact: true, ownDecision: false };
  const result = (p: Partial<SettledPayout>, r: Partial<SalaryRecord>) => {
    const m = matchEvidence('me', [{ ...payout, ...p }], [{ ...record, ...r }]);
    return m.payments.length ? 'counted' : [...m.problems][0];
  };

  test('counts only when both records agree', () => {
    expect(result({}, {})).toBe('counted');
    expect(result({}, { payoutId: 'other' })).toBe('record_mismatch');
    expect(result({}, { recipient: 'someone' })).toBe('record_mismatch');
    expect(result({}, { units: '50' })).toBe('record_mismatch');
    expect(result({}, { businessId: 'b2' })).toBe('record_mismatch');
    expect(result({}, { intact: false })).toBe('record_mismatch');
    expect(result({}, { settled: false })).toBe('record_mismatch');
    expect(result({}, { approved: false })).toBe('not_approved');
    expect(result({}, { ownDecision: true })).toBe('own_decision');
    expect(result({ problem: 'returned' }, {})).toBe('returned');
  });

  test('a second payment for the same employer and period is a duplicate', () => {
    const m = matchEvidence('me', [payout, { ...payout, payout_id: 'p2' }], [record, { ...record, payoutId: 'p2' }]);
    expect(m.payments).toHaveLength(1);
    expect(m.problems.has('duplicate')).toBe(true);
  });
});
