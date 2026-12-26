export interface Employer {
  name: string;
  legalName: string;
}

export interface QualifyingPayment {
  payoutId: string;
  units: bigint;
  settledAt: Date;
  businessId: string;
  employer: Employer;
}

export interface IncomeDetail {
  currency: 'USDC';
  total: string;
  average: string;
  months: number;
  monthsPaid: number;
  partial: boolean;
  employers: Employer[];
  payments: Array<{ date: string; employer: number; amount: string }>;
}

export interface ClaimRequest {
  claim: string;
  months: number | null;
  minimum: number | null;
  employers?: string[] | null;
}

export type ClaimFailure = 'TOO_MANY_PAYMENTS' | 'NO_VERIFIED_SALARY' | 'NOT_ENOUGH_HISTORY' | 'MISSED_MONTHS' | 'BELOW_AMOUNT';

export interface ClaimPeriod {
  from: string;
  to: string;
  text: string;
}

export type ClaimOutcome =
  | { ok: true; statement: string; basis: string; period: ClaimPeriod; payoutIds: string[]; detail?: IncomeDetail }
  | { ok: false; reason: ClaimFailure };

export interface ClaimDefinition {
  type: string;
  title: string;
  description: string;
  months: readonly number[];
  needsMinimum: boolean;
  detailed: boolean;
  evaluate(payments: QualifyingPayment[], request: { months: number; minimum: number; employers: ReadonlySet<string> | null }, now: Date): ClaimOutcome;
}

const DAY = 86_400_000;
const UNITS_PER_DOLLAR = 1_000_000n;
const RECENT_DAYS = 31;
const MOST_PAYMENTS = 200;
const MOST_EMPLOYERS = 50;
const LONGEST_GAP_DAYS = 35;
const MOST: Record<number, number> = { 6: 5, 12: 10 };
export const MAX_MINIMUM = 1_000_000;
const NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const iso = (d: Date) => d.toISOString().slice(0, 10);
const monthIndex = (d: Date) => d.getUTCFullYear() * 12 + d.getUTCMonth();
const monthName = (index: number) => `${NAMES[index % 12]} ${Math.floor(index / 12)}`;
const dayName = (d: Date) => `${d.getUTCDate()} ${NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
const money = (minimum: number) => `${minimum.toLocaleString('en-US')} USDC`;

interface MonthWindow {
  start: number;
  end: number;
  payments: QualifyingPayment[];
  totals: bigint[];
}

function monthWindow(payments: QualifyingPayment[], end: number, months: number): MonthWindow {
  const start = end - months + 1;
  const inside = payments.filter((p) => monthIndex(p.settledAt) >= start && monthIndex(p.settledAt) <= end);
  const totals = Array.from({ length: months }, (_, i) => inside.reduce((sum, p) => (monthIndex(p.settledAt) === start + i ? sum + p.units : sum), 0n));
  return { start, end, payments: inside, totals };
}

function monthPeriod(w: MonthWindow, now: Date): ClaimPeriod {
  const last = new Date(Date.UTC(Math.floor(w.end / 12), (w.end % 12) + 1, 0));
  return {
    from: iso(new Date(Date.UTC(Math.floor(w.start / 12), w.start % 12, 1))),
    to: iso(last < now ? last : now),
    text: `${monthName(w.start)} to ${monthName(w.end)}`,
  };
}

function byMonth(
  payments: QualifyingPayment[],
  months: number,
  now: Date,
  test: (w: MonthWindow) => ClaimFailure | null,
  words: { statement: string; basis: string },
): ClaimOutcome {
  if (payments.length === 0) return { ok: false, reason: 'NO_VERIFIED_SALARY' };
  const current = monthIndex(now);
  const failures: ClaimFailure[] = [];
  for (const end of [current, current - 1]) {
    const w = monthWindow(payments, end, months);
    const failed = w.payments.length === 0 ? 'NO_VERIFIED_SALARY' : test(w);
    if (!failed) return { ok: true, ...words, period: monthPeriod(w, now), payoutIds: w.payments.map((p) => p.payoutId) };
    failures.push(failed);
  }
  if (failures.includes('BELOW_AMOUNT')) return { ok: false, reason: 'BELOW_AMOUNT' };
  const first = Math.min(...payments.map((p) => monthIndex(p.settledAt)));
  return { ok: false, reason: first > current - months + 1 ? 'NOT_ENOUGH_HISTORY' : 'MISSED_MONTHS' };
}

export function amountOf(units: bigint): string {
  const cents = (units % UNITS_PER_DOLLAR).toString().padStart(6, '0').replace(/0{1,4}$/, '');
  return `${units / UNITS_PER_DOLLAR}.${cents}`;
}

const grouped = (amount: string) => amount.replace(/^\d+/, (whole) => BigInt(whole).toLocaleString('en-US'));

function incomeDetail(w: MonthWindow, partial: boolean): IncomeDetail {
  const employers: Employer[] = [];
  const positions = new Map<string, number>();
  const position = (p: QualifyingPayment) => {
    if (!positions.has(p.businessId)) positions.set(p.businessId, employers.push({ name: p.employer.name, legalName: p.employer.legalName }) - 1);
    return positions.get(p.businessId)!;
  };
  const total = w.payments.reduce((sum, p) => sum + p.units, 0n);
  const cent = UNITS_PER_DOLLAR / 100n;
  return {
    currency: 'USDC',
    total: amountOf(total),
    average: amountOf((total / BigInt(w.totals.length) / cent) * cent),
    months: w.totals.length,
    monthsPaid: paidMonths(w),
    partial,
    payments: [...w.payments].sort((a, b) => a.settledAt.getTime() - b.settledAt.getTime()).map((p) => ({ date: iso(p.settledAt), employer: position(p), amount: amountOf(p.units) })),
    employers,
  };
}

const paidMonths = (w: MonthWindow) => w.totals.filter((t) => t > 0n).length;

const DEFINITIONS: ClaimDefinition[] = [
  {
    type: 'SALARY_CONSECUTIVE',
    title: 'Paid every month',
    description: 'You received a salary in every month of the period.',
    months: [3, 6, 12],
    needsMinimum: false,
    detailed: false,
    evaluate: (payments, { months }, now) =>
      byMonth(payments, months, now, (w) => (paidMonths(w) === months ? null : 'MISSED_MONTHS'), {
        statement: `Received verified salary payments for ${months} consecutive months.`,
        basis: 'A salary payment arrived in every month of the period.',
      }),
  },
  {
    type: 'SALARY_MOST_MONTHS',
    title: 'Paid in most months',
    description: 'You received a salary in at least 5 of 6 months, or 10 of 12.',
    months: [6, 12],
    needsMinimum: false,
    detailed: false,
    evaluate: (payments, { months }, now) => {
      const needed = MOST[months]!;
      return byMonth(payments, months, now, (w) => (paidMonths(w) >= needed ? null : 'MISSED_MONTHS'), {
        statement: `Received verified salary payments in at least ${needed} of the last ${months} months.`,
        basis: `A salary payment arrived in at least ${needed} months of the period.`,
      });
    },
  },
  {
    type: 'SALARY_REGULAR',
    title: 'Paid regularly',
    description: 'Your salary arrived steadily, with no long gap between payments.',
    months: [3, 6, 12],
    needsMinimum: false,
    detailed: false,
    evaluate: (payments, { months }, now) => {
      const start = new Date(now);
      start.setUTCDate(1);
      start.setUTCMonth(start.getUTCMonth() - months);
      start.setUTCDate(Math.min(now.getUTCDate(), new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate()));
      const inside = payments.filter((p) => p.settledAt >= start && p.settledAt <= now);
      if (inside.length === 0) return { ok: false, reason: 'NO_VERIFIED_SALARY' };
      const marks = [start.getTime(), ...inside.map((p) => p.settledAt.getTime()).sort((a, b) => a - b), now.getTime()];
      if (marks.some((at, i) => i > 0 && at - marks[i - 1]! > LONGEST_GAP_DAYS * DAY)) {
        return { ok: false, reason: marks[1]! - marks[0]! > LONGEST_GAP_DAYS * DAY ? 'NOT_ENOUGH_HISTORY' : 'MISSED_MONTHS' };
      }
      return {
        ok: true,
        statement: `Received verified salary payments regularly for ${months} months.`,
        basis: `No more than ${LONGEST_GAP_DAYS} days passed without a salary payment.`,
        period: { from: iso(start), to: iso(now), text: `${dayName(start)} to ${dayName(now)}` },
        payoutIds: inside.map((p) => p.payoutId),
      };
    },
  },
  {
    type: 'INCOME_MONTHLY_MINIMUM',
    title: 'Monthly income above an amount',
    description: 'Your salary was at least the amount you choose in every month.',
    months: [3, 6, 12],
    needsMinimum: true,
    detailed: false,
    evaluate: (payments, { months, minimum }, now) => {
      const floor = BigInt(minimum) * UNITS_PER_DOLLAR;
      return byMonth(payments, months, now, (w) => (paidMonths(w) < months ? 'MISSED_MONTHS' : w.totals.every((t) => t >= floor) ? null : 'BELOW_AMOUNT'), {
        statement: `Received verified salary of at least ${money(minimum)} every month for ${months} months.`,
        basis: 'Salary payments were added up for each month of the period.',
      });
    },
  },
  {
    type: 'INCOME_AVERAGE_MINIMUM',
    title: 'Average income above an amount',
    description: 'Your salary averaged at least the amount you choose each month.',
    months: [3, 6, 12],
    needsMinimum: true,
    detailed: false,
    evaluate: (payments, { months, minimum }, now) => {
      const needed = Math.ceil(months / 2);
      const floor = BigInt(minimum) * UNITS_PER_DOLLAR * BigInt(months);
      return byMonth(payments, months, now, (w) => (paidMonths(w) < needed ? 'MISSED_MONTHS' : w.totals.reduce((a, b) => a + b, 0n) >= floor ? null : 'BELOW_AMOUNT'), {
        statement: `Received verified salary averaging at least ${money(minimum)} a month over ${months} months.`,
        basis: `The average covers all ${months} months, and salary arrived in at least ${needed} of them.`,
      });
    },
  },
  {
    type: 'SALARY_RECENT',
    title: 'Recently paid',
    description: `You received a salary in the last ${RECENT_DAYS} days.`,
    months: [],
    needsMinimum: false,
    detailed: false,
    evaluate: (payments, _request, now) => {
      const start = new Date(now.getTime() - RECENT_DAYS * DAY);
      const inside = payments.filter((p) => p.settledAt >= start && p.settledAt <= now);
      if (inside.length === 0) return { ok: false, reason: 'NO_VERIFIED_SALARY' };
      return {
        ok: true,
        statement: `Received a verified salary payment in the last ${RECENT_DAYS} days.`,
        basis: 'At least one salary payment arrived in the period.',
        period: { from: iso(start), to: iso(now), text: `${dayName(start)} to ${dayName(now)}` },
        payoutIds: inside.map((p) => p.payoutId),
      };
    },
  },
  {
    type: 'INCOME_STATEMENT',
    title: 'Full income statement',
    description: 'Your employer, exact pay and the date of every salary payment.',
    months: [3, 6, 12],
    needsMinimum: false,
    detailed: true,
    evaluate: (all, { months, employers }, now) => {
      const payments = employers ? all.filter((p) => employers.has(p.businessId)) : all;
      if (payments.length === 0) return { ok: false, reason: 'NO_VERIFIED_SALARY' };
      const current = monthIndex(now);
      const w = monthWindow(payments, payments.some((p) => monthIndex(p.settledAt) === current) ? current : current - 1, months);
      if (w.payments.length === 0) return { ok: false, reason: 'NO_VERIFIED_SALARY' };
      if (w.payments.length > MOST_PAYMENTS) return { ok: false, reason: 'TOO_MANY_PAYMENTS' };
      const partial = monthWindow(all, w.end, months).payments.length > w.payments.length;
      const detail = incomeDetail(w, partial);
      return {
        ok: true,
        statement: `Received ${grouped(detail.total)} USDC in verified salary ${partial ? 'from selected employers ' : ''}over ${months} months.`,
        basis: `Every verified salary payment ${partial ? 'from the selected employers ' : ''}that arrived in the period is listed.`,
        period: monthPeriod(w, now),
        payoutIds: w.payments.map((p) => p.payoutId),
        detail,
      };
    },
  },
];

const BY_TYPE = new Map(DEFINITIONS.map((d) => [d.type, d]));

export const claimDefinitions = (): readonly ClaimDefinition[] => DEFINITIONS;

export function claimProblem(request: ClaimRequest): string | null {
  const def = BY_TYPE.get(request.claim);
  if (!def) return 'claim';
  if (def.months.length ? request.months === null || !def.months.includes(request.months) : request.months !== null) return 'months';
  const minimum = request.minimum;
  if (def.needsMinimum ? minimum === null || !Number.isInteger(minimum) || minimum < 1 || minimum > MAX_MINIMUM : minimum !== null) return 'minimum';
  const { employers } = request;
  if (employers && (!def.detailed || employers.length < 1 || employers.length > MOST_EMPLOYERS || employers.some((id) => !/^[\w-]{1,80}$/.test(id)))) return 'employers';
  return null;
}

export function evaluateClaim(request: ClaimRequest, payments: QualifyingPayment[], now: Date): ClaimOutcome {
  if (claimProblem(request)) throw new Error('invalid claim request');
  return BY_TYPE.get(request.claim)!.evaluate(payments, { months: request.months ?? 0, minimum: request.minimum ?? 0, employers: request.employers ? new Set(request.employers) : null }, now);
}
