export type Frequency = 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'yearly' | 'custom';
export type IntervalUnit = 'day' | 'week' | 'month' | 'year';

export interface ScheduleRule {
  frequency: Frequency;
  firstPayDate: string;
  monthLast: boolean;
  prepareDays: number;
  approveDays: number;
  endsOn: string | null;
  maxPayments: number | null;
  intervalCount: number | null;
  intervalUnit: IntervalUnit | null;
}

export interface Occurrence {
  index: number;
  payDate: string;
  prepareOn: string;
  approveBy: string;
  adjusted: boolean;
}

export type RuleProblem = 'INVALID_DATE' | 'INVALID_LEAD' | 'TOO_SOON' | 'NOT_LAST_DAY' | 'INVALID_END' | 'ENDS_BEFORE_START' | 'INVALID_INTERVAL';

export const MAX_LEAD_DAYS = 14;
export const MAX_PAYMENTS = 520;
export const MAX_INTERVAL: Record<IntervalUnit, number> = { day: 365, week: 52, month: 24, year: 10 };

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parts(date: string): [number, number, number] | null {
  const m = DATE.exec(date);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null;
  return [y, mo, d];
}

export function isDate(date: string): boolean {
  return parts(date) !== null;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function format(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

function epoch(date: string): number {
  const [y, m, d] = parts(date)!;
  return Date.UTC(y, m - 1, d);
}

export function addDays(date: string, days: number): string {
  return format(epoch(date) + days * 86_400_000);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((epoch(to) - epoch(from)) / 86_400_000);
}

export function weekday(date: string): number {
  return new Date(epoch(date)).getUTCDay();
}

export function todayIn(timeZone: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function cadence(rule: Pick<ScheduleRule, 'frequency' | 'intervalCount' | 'intervalUnit'>): { days: number } | { months: number } {
  switch (rule.frequency) {
    case 'daily':
      return { days: 1 };
    case 'weekly':
      return { days: 7 };
    case 'biweekly':
      return { days: 14 };
    case 'monthly':
      return { months: 1 };
    case 'quarterly':
      return { months: 3 };
    case 'yearly':
      return { months: 12 };
    case 'custom': {
      const n = rule.intervalCount ?? 1;
      if (rule.intervalUnit === 'year') return { months: n * 12 };
      return rule.intervalUnit === 'month' ? { months: n } : { days: rule.intervalUnit === 'week' ? n * 7 : n };
    }
  }
}

function monthBased(rule: ScheduleRule): boolean {
  return 'months' in cadence(rule);
}

function monthly(rule: ScheduleRule, k: number, months: number): { date: string; adjusted: boolean } {
  const [y, m, d] = parts(rule.firstPayDate)!;
  const total = m - 1 + k * months;
  const year = y + Math.floor(total / 12);
  const month = (total % 12) + 1;
  const last = daysInMonth(year, month);
  const day = rule.monthLast ? last : Math.min(d, last);
  return { date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, adjusted: !rule.monthLast && d > last };
}

export function occurrence(rule: ScheduleRule, k: number): Occurrence | null {
  if (k < 0 || (rule.maxPayments !== null && k >= rule.maxPayments)) return null;
  const step = cadence(rule);
  const { date, adjusted } = 'days' in step ? { date: addDays(rule.firstPayDate, step.days * k), adjusted: false } : monthly(rule, k, step.months);
  if (rule.endsOn !== null && date > rule.endsOn) return null;
  return { index: k, payDate: date, prepareOn: addDays(date, -rule.prepareDays), approveBy: addDays(date, -rule.approveDays), adjusted };
}

function firstIndexFrom(rule: ScheduleRule, from: string): number {
  const gap = daysBetween(rule.firstPayDate, from);
  if (gap <= 0) return 0;
  const step = cadence(rule);
  if ('days' in step) return Math.ceil(gap / step.days);
  const [fy, fm] = parts(rule.firstPayDate)!;
  const [ty, tm] = parts(from)!;
  let k = Math.max(0, Math.floor(((ty - fy) * 12 + (tm - fm)) / step.months) - 1);
  while (monthly(rule, k, step.months).date < from) k += 1;
  return k;
}

export function upcoming(rule: ScheduleRule, from: string, count: number): Occurrence[] {
  const out: Occurrence[] = [];
  for (let k = firstIndexFrom(rule, from); out.length < count; k += 1) {
    const o = occurrence(rule, k);
    if (!o) break;
    out.push(o);
  }
  return out;
}

export function isOccurrence(rule: ScheduleRule, date: string): boolean {
  if (!isDate(date) || date < rule.firstPayDate) return false;
  return upcoming(rule, date, 1)[0]?.payDate === date;
}

export function checkRule(rule: ScheduleRule, today: string): RuleProblem | null {
  if (!isDate(rule.firstPayDate)) return 'INVALID_DATE';
  if (rule.frequency === 'custom') {
    if (rule.intervalUnit === null || !(rule.intervalUnit in MAX_INTERVAL) || rule.intervalCount === null || !Number.isInteger(rule.intervalCount) || rule.intervalCount < 1 || rule.intervalCount > MAX_INTERVAL[rule.intervalUnit]) return 'INVALID_INTERVAL';
  } else if (rule.intervalCount !== null || rule.intervalUnit !== null) return 'INVALID_INTERVAL';
  if (!Number.isInteger(rule.prepareDays) || !Number.isInteger(rule.approveDays) || rule.prepareDays < 0 || rule.prepareDays > MAX_LEAD_DAYS || rule.approveDays < 0 || rule.approveDays > rule.prepareDays) return 'INVALID_LEAD';
  if (addDays(rule.firstPayDate, -rule.prepareDays) < today) return 'TOO_SOON';
  if (rule.monthLast) {
    if (!monthBased(rule)) return 'NOT_LAST_DAY';
    const [y, m, d] = parts(rule.firstPayDate)!;
    if (d !== daysInMonth(y, m)) return 'NOT_LAST_DAY';
  }
  if (rule.endsOn !== null && rule.maxPayments !== null) return 'INVALID_END';
  if (rule.maxPayments !== null && (!Number.isInteger(rule.maxPayments) || rule.maxPayments < 1 || rule.maxPayments > MAX_PAYMENTS)) return 'INVALID_END';
  if (rule.endsOn !== null && (!isDate(rule.endsOn) || rule.endsOn < rule.firstPayDate)) return 'ENDS_BEFORE_START';
  return null;
}
