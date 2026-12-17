import { addDays, checkRule, isOccurrence, occurrence, todayIn, upcoming, weekday, type ScheduleRule } from '../src/business/schedule';

const base: ScheduleRule = { frequency: 'weekly', firstPayDate: '2026-12-11', monthLast: false, prepareDays: 3, approveDays: 1, endsOn: null, maxPayments: null, intervalCount: null, intervalUnit: null };
const dates = (r: ScheduleRule, from: string, n: number) => upcoming(r, from, n).map((o) => o.payDate);

test('weekly payroll repeats on the same weekday with its preparation and approval dates', () => {
  expect(weekday('2026-12-11')).toBe(5);
  expect(upcoming(base, '2026-12-08', 3)).toEqual([
    { index: 0, payDate: '2026-12-11', prepareOn: '2026-12-08', approveBy: '2026-12-10', adjusted: false },
    { index: 1, payDate: '2026-12-18', prepareOn: '2026-12-15', approveBy: '2026-12-17', adjusted: false },
    { index: 2, payDate: '2026-12-25', prepareOn: '2026-12-22', approveBy: '2026-12-24', adjusted: false },
  ]);
  expect(dates(base, '2026-12-26', 2)).toEqual(['2027-01-01', '2027-01-08']);
  expect(dates(base, '2026-12-18', 1)).toEqual(['2026-12-18']);
});

test('every two weeks skips alternate weeks across the year end', () => {
  const r = { ...base, frequency: 'biweekly' as const };
  expect(dates(r, '2026-12-12', 3)).toEqual(['2026-12-25', '2027-01-08', '2027-01-22']);
});

test('monthly payroll keeps its day and says when a short month moves it', () => {
  const r: ScheduleRule = { ...base, frequency: 'monthly', firstPayDate: '2027-01-31' };
  expect(upcoming(r, '2027-01-01', 4).map((o) => [o.payDate, o.adjusted])).toEqual([
    ['2027-01-31', false],
    ['2027-02-28', true],
    ['2027-03-31', false],
    ['2027-04-30', true],
  ]);
  const leap: ScheduleRule = { ...r, firstPayDate: '2028-01-30' };
  expect(occurrence(leap, 1)).toMatchObject({ payDate: '2028-02-29', adjusted: true });
  const last: ScheduleRule = { ...r, firstPayDate: '2028-01-31', monthLast: true };
  expect(dates(last, '2028-01-01', 3)).toEqual(['2028-01-31', '2028-02-29', '2028-03-31']);
  expect(occurrence(last, 1)!.adjusted).toBe(false);
});

test('daily payroll pays every day, including weekends and the year end', () => {
  const r: ScheduleRule = { ...base, frequency: 'daily', firstPayDate: '2026-12-30', prepareDays: 0, approveDays: 0 };
  expect(dates(r, '2026-12-29', 4)).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
  expect(dates(r, '2027-03-01', 1)).toEqual(['2027-03-01']);
  expect(isOccurrence(r, '2027-02-14')).toBe(true);
});

test('quarterly payroll repeats every three months and keeps month-end pay dates', () => {
  const r: ScheduleRule = { ...base, frequency: 'quarterly', firstPayDate: '2027-01-31' };
  expect(upcoming(r, '2027-01-01', 4).map((o) => [o.payDate, o.adjusted])).toEqual([
    ['2027-01-31', false],
    ['2027-04-30', true],
    ['2027-07-31', false],
    ['2027-10-31', false],
  ]);
  expect(dates(r, '2027-05-01', 1)).toEqual(['2027-07-31']);
  expect(dates({ ...r, monthLast: true, firstPayDate: '2027-02-28' }, '2027-03-01', 2)).toEqual(['2027-05-31', '2027-08-31']);
  expect(isOccurrence(r, '2027-03-31')).toBe(false);
});

test('yearly payroll repeats every twelve months and keeps month-end pay dates', () => {
  const r: ScheduleRule = { ...base, frequency: 'yearly', firstPayDate: '2028-02-29' };
  expect(upcoming(r, '2028-01-01', 3).map((o) => [o.payDate, o.adjusted])).toEqual([
    ['2028-02-29', false],
    ['2029-02-28', true],
    ['2030-02-28', true],
  ]);
  expect(dates({ ...r, monthLast: true }, '2028-01-01', 3)).toEqual(['2028-02-29', '2029-02-28', '2030-02-28']);
  expect(occurrence({ ...r, monthLast: true }, 1)!.adjusted).toBe(false);
  expect(isOccurrence(r, '2029-02-28')).toBe(true);
  expect(isOccurrence(r, '2028-08-29')).toBe(false);
});

test('custom payroll repeats every chosen number of days, weeks, months or years', () => {
  const days: ScheduleRule = { ...base, frequency: 'custom', intervalCount: 10, intervalUnit: 'day', firstPayDate: '2027-01-01' };
  expect(dates(days, '2027-01-05', 3)).toEqual(['2027-01-11', '2027-01-21', '2027-01-31']);
  const weeks: ScheduleRule = { ...base, frequency: 'custom', intervalCount: 3, intervalUnit: 'week', firstPayDate: '2027-01-01' };
  expect(dates(weeks, '2027-01-02', 2)).toEqual(['2027-01-22', '2027-02-12']);
  const months: ScheduleRule = { ...base, frequency: 'custom', intervalCount: 6, intervalUnit: 'month', firstPayDate: '2027-01-15' };
  expect(dates(months, '2027-01-16', 3)).toEqual(['2027-07-15', '2028-01-15', '2028-07-15']);
  expect(isOccurrence(months, '2027-04-15')).toBe(false);
  const years: ScheduleRule = { ...base, frequency: 'custom', intervalCount: 2, intervalUnit: 'year', firstPayDate: '2027-06-15' };
  expect(dates(years, '2027-01-01', 3)).toEqual(['2027-06-15', '2029-06-15', '2031-06-15']);
});

test('a schedule stops after its end date or its number of payments', () => {
  expect(dates({ ...base, endsOn: '2026-12-25' }, '2026-12-01', 10)).toEqual(['2026-12-11', '2026-12-18', '2026-12-25']);
  expect(dates({ ...base, maxPayments: 2 }, '2026-12-01', 10)).toEqual(['2026-12-11', '2026-12-18']);
  expect(occurrence({ ...base, maxPayments: 2 }, 2)).toBeNull();
});

test('only real schedule dates count as scheduled payments', () => {
  expect(isOccurrence(base, '2026-12-18')).toBe(true);
  expect(isOccurrence(base, '2026-12-19')).toBe(false);
  expect(isOccurrence(base, '2026-12-04')).toBe(false);
  expect(isOccurrence(base, '2026-02-30')).toBe(false);
});

test('rules are checked before a schedule can be saved', () => {
  expect(checkRule(base, '2026-12-08')).toBeNull();
  expect(checkRule(base, '2026-12-09')).toBe('TOO_SOON');
  expect(checkRule({ ...base, firstPayDate: '2026-02-30' }, '2026-01-01')).toBe('INVALID_DATE');
  expect(checkRule({ ...base, approveDays: 4 }, '2026-12-01')).toBe('INVALID_LEAD');
  expect(checkRule({ ...base, prepareDays: 15, approveDays: 1 }, '2026-11-01')).toBe('INVALID_LEAD');
  expect(checkRule({ ...base, frequency: 'monthly', firstPayDate: '2027-01-30', monthLast: true }, '2026-12-01')).toBe('NOT_LAST_DAY');
  expect(checkRule({ ...base, monthLast: true }, '2026-12-01')).toBe('NOT_LAST_DAY');
  expect(checkRule({ ...base, endsOn: '2026-12-10' }, '2026-12-01')).toBe('ENDS_BEFORE_START');
  expect(checkRule({ ...base, endsOn: '2027-01-01', maxPayments: 3 }, '2026-12-01')).toBe('INVALID_END');
  expect(checkRule({ ...base, maxPayments: 0 }, '2026-12-01')).toBe('INVALID_END');
});

test('new cadences are checked before a schedule can be saved', () => {
  const today = '2027-01-01';
  const custom: ScheduleRule = { ...base, frequency: 'custom', firstPayDate: '2027-01-29', intervalCount: 2, intervalUnit: 'month' };
  expect(checkRule(custom, today)).toBeNull();
  expect(checkRule({ ...custom, intervalCount: null }, today)).toBe('INVALID_INTERVAL');
  expect(checkRule({ ...custom, intervalCount: 25 }, today)).toBe('INVALID_INTERVAL');
  expect(checkRule({ ...custom, intervalCount: 1.5 }, today)).toBe('INVALID_INTERVAL');
  expect(checkRule({ ...custom, intervalUnit: 'year', intervalCount: 2 }, today)).toBeNull();
  expect(checkRule({ ...custom, intervalUnit: 'year', intervalCount: 11 }, today)).toBe('INVALID_INTERVAL');
  expect(checkRule({ ...custom, intervalUnit: 'decade' as never }, today)).toBe('INVALID_INTERVAL');
  expect(checkRule({ ...base, frequency: 'yearly', firstPayDate: '2027-02-28', monthLast: true }, today)).toBeNull();
  expect(checkRule({ ...base, firstPayDate: '2027-01-29', intervalCount: 2, intervalUnit: 'day' }, today)).toBe('INVALID_INTERVAL');
  expect(checkRule({ ...base, frequency: 'daily', firstPayDate: '2027-01-31', monthLast: true }, today)).toBe('NOT_LAST_DAY');
  expect(checkRule({ ...custom, intervalUnit: 'week', intervalCount: 2, firstPayDate: '2027-01-31', monthLast: true }, today)).toBe('NOT_LAST_DAY');
  expect(checkRule({ ...base, frequency: 'quarterly', firstPayDate: '2027-03-31', monthLast: true }, today)).toBeNull();
  expect(checkRule({ ...custom, firstPayDate: '2027-02-28', monthLast: true }, today)).toBeNull();
});

test('today is read in the business time zone, including across a daylight-saving change', () => {
  expect(todayIn('Africa/Accra', new Date('2026-12-07T23:30:00Z'))).toBe('2026-12-07');
  expect(todayIn('Pacific/Kiritimati', new Date('2026-12-07T23:30:00Z'))).toBe('2026-12-08');
  expect(todayIn('Europe/London', new Date('2026-03-29T00:30:00Z'))).toBe('2026-03-29');
  expect(todayIn('Europe/London', new Date('2026-10-24T23:30:00Z'))).toBe('2026-10-25');
  expect(todayIn('America/New_York', new Date('2026-11-01T03:30:00Z'))).toBe('2026-10-31');
  expect(addDays('2026-03-28', 1)).toBe('2026-03-29');
});
