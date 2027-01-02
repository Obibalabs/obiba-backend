'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { FlowChart } from '@/components/chart';
import { useSession } from '@/components/shell';
import { Amount, cx, Freshness, LoadError, PageHeader, Select, Skeleton, Status, Time } from '@/components/ui';
import { qs, useResource } from '@/lib/api';
import { formatCount } from '@/lib/format';
import { HEALTH, PHASE, TX_TYPE_LABEL } from '@/lib/labels';
import { age } from '@/lib/time';
import type { Incident, Overview, Page, ReviewItem, Signal, TxRow } from '@/lib/types';

const WINDOWS = [
  { value: '24h', label: 'Last 24 hours' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
];

interface Restore {
  id: string;
  status: string;
  displayName: string;
  createdAt: string;
  dueAt: string;
  late: boolean;
}

interface Task {
  key: string;
  who: string;
  what: string;
  since: string | null;
  href: string;
  verb: string;
  mine: boolean;
  late?: boolean;
}

const first = (name: string) => name.trim().split(/\s+/)[0] || name;

function restoreTask(r: Restore, desk: string | null): Task | null {
  const base = { key: `restore:${r.id}`, who: r.displayName, since: r.createdAt, href: `/cases?tab=restores&case=${r.id}`, late: r.late };
  if (r.status === 'OPEN') return { ...base, what: 'Lost their phone', verb: desk === 'support' ? `Call ${first(r.displayName)}` : 'With support', mine: desk === 'support' };
  if (r.status === 'VERIFIED') return { ...base, what: 'Support has called', verb: desk === 'security' ? 'Decide' : 'With security', mine: desk === 'security' };
  if (r.status === 'ESCALATED') return { ...base, what: 'Restore stopped', verb: desk === 'security' ? 'Look into it' : 'With security', mine: desk === 'security' };
  return null;
}

const STOPPED: Record<ReviewItem['type'], [string, string]> = {
  deposit: ['Deposit stopped', 'deposit'],
  withdrawal: ['Withdrawal stopped', 'withdrawal'],
  invoice_payment: ['Invoice payment stopped', 'invoice_deposit'],
  sandbox: ['Local service stopped', 'local'],
  op_unknown: ['Unknown payment outcome', 'transfer'],
  recovery_failed: ['Restore failed', ''],
};

function reviewTask(r: ReviewItem): Task {
  const [who, type] = STOPPED[r.type];
  return {
    key: `${r.type}:${r.id}`,
    who,
    what: r.type === 'op_unknown' ? 'Do not resend' : 'Needs a decision',
    since: r.updatedAt,
    href: type ? `/transactions/${type}/${r.id}` : r.uid ? `/customers/${r.uid}` : '/cases',
    verb: 'Open',
    mine: true,
  };
}

export default function TodayPage() {
  const { can } = useSession();
  const [win, setWin] = useState('24h');
  const res = useResource<Overview>(`/v1/ops/overview${qs({ window: win })}`, { poll: 30_000 });
  const me = useResource<{ desk: string | null }>('/v1/support-cases/desk/me');
  const restores = useResource<Restore[]>('/v1/support-cases?status=open', { poll: 30_000 });
  const review = useResource<ReviewItem[]>('/v1/review-queue', { poll: 30_000 });
  const incidents = useResource<{ rows: Incident[] }>('/v1/ops/incidents?status=open', { poll: 30_000 });
  const recent = useResource<Page<TxRow>>('/v1/ops/transactions?limit=7');
  const o = res.data;
  const desk = me.data?.desk ?? null;
  const failed = restores.error ?? review.error ?? incidents.error ?? res.error;
  const ready = !!restores.data && !!review.data && !!incidents.data && !!o && (!!me.data || !!me.error);

  const tasks: Task[] = [
    ...(incidents.data?.rows ?? []).map((i): Task => ({ key: `incident:${i.id}`, who: i.title, what: i.owner ? i.owner : 'No owner', since: i.createdAt, href: `/cases?tab=incidents&incident=${i.id}`, verb: i.owner ? 'Open' : 'Take it', mine: !i.owner && can('incidents.manage') })),
    ...(o?.attention ?? []).filter((a) => a.key !== 'review' && a.key !== 'unknown').map((a): Task => ({ key: a.key, who: a.title, what: a.detail, since: a.since, href: a.href, verb: 'Open', mine: true, late: a.severity === 'CRITICAL' })),
    ...(restores.data ?? []).flatMap((r) => restoreTask(r, desk) ?? []),
    ...(review.data ?? []).map(reviewTask),
  ];
  const mine = tasks.filter((t) => t.mine);
  const others = tasks.filter((t) => !t.mine);
  const [lead, ...rest] = mine;

  return (
    <>
      <PageHeader title="Overview" actions={<Freshness observedAt={o?.observedAt} refreshing={res.refreshing} onRefresh={() => [res, restores, review, incidents, recent].forEach((r) => r.refresh())} />} />
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-6">
          {failed && !ready ? (
            <LoadError error={failed} onRetry={() => [restores, review, incidents, res].forEach((r) => r.refresh())} />
          ) : !ready ? (
            <Skeleton className="h-44 w-full rounded-lg" />
          ) : lead ? (
            <section className="statement flex min-h-44 flex-col justify-between p-6 sm:p-7">
              <div className="flex items-baseline justify-between gap-4 text-white/80">
                <span>{lead.what}</span>
                {lead.since && <span className={cx('tnum', lead.late && 'font-semibold text-white')}>{lead.late ? 'Late, ' : ''}{age(lead.since)}</span>}
              </div>
              <div className="mt-8 flex flex-wrap items-end justify-between gap-4">
                <h2 className="text-2xl font-semibold tracking-[-0.025em]">{lead.who}</h2>
                <Link href={lead.href} className="inline-flex h-11 items-center rounded-md bg-white px-6 font-semibold text-brand-ink hover:bg-brand-soft">{lead.verb}</Link>
              </div>
            </section>
          ) : (
            <section className="sheet py-6">
              <h2 className="text-lg font-semibold">Nothing for you right now</h2>
            </section>
          )}
          {rest.length > 0 && <TaskList title="Next" tasks={rest} />}
          <Money o={o} win={win} setWin={setWin} />
          <section className="sheet pt-5 pb-2">
            <div className="flex items-baseline justify-between gap-4">
              <h2 className="text-md font-semibold">Latest payments</h2>
              <Link href="/transactions" className="text-sm font-medium text-brand-ink hover:underline">View all</Link>
            </div>
            {recent.error && !recent.data ? (
              <LoadError error={recent.error} onRetry={recent.refresh} className="my-4" />
            ) : !recent.data ? (
              <Skeleton className="my-4 h-24 w-full" />
            ) : recent.data.rows.length === 0 ? (
              <p className="py-4 text-muted">None yet</p>
            ) : (
              <ul className="mt-1">
                {recent.data.rows.map((t) => (
                  <li key={`${t.type}:${t.id}`} className="border-b border-hairline last:border-b-0">
                    <Link href={`/transactions/${t.type}/${encodeURIComponent(t.id)}`} className="group flex items-center justify-between gap-4 py-3">
                      <span className="min-w-0">
                        <span className="block truncate font-medium group-hover:underline">{t.customer ?? 'No customer'}</span>
                        <span className="block text-sm text-muted">{TX_TYPE_LABEL[t.type]}, <Time iso={t.createdAt} relative /></span>
                      </span>
                      <span className="text-right">
                        <Amount value={t.amount} currency={t.currency} maxFraction={2} size="base" className="block font-medium" />
                        <Status tone={PHASE[t.phase].tone} strong={false}>{PHASE[t.phase].label}</Status>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
        <aside className="min-w-0 space-y-6">
          {others.length > 0 && <TaskList title="With others" tasks={others} />}
          <Systems signals={o?.signals ?? null} />
        </aside>
      </div>
    </>
  );
}

function TaskList({ title, tasks }: { title: string; tasks: Task[] }) {
  return (
    <section className="sheet pt-5 pb-2">
      <h2 className="text-md font-semibold">{title}</h2>
      <ul className="mt-1">
        {tasks.map((t) => (
          <li key={t.key} className="border-b border-hairline last:border-b-0">
            <Link href={t.href} className="group flex items-center justify-between gap-4 py-3">
              <span className="min-w-0">
                <span className="block font-medium group-hover:underline">{t.who}</span>
                <span className="block text-sm text-muted">{t.mine ? t.what : t.verb}</span>
              </span>
              <span className="text-right text-sm">
                {t.mine && <span className="block font-medium text-brand-ink">{t.verb}</span>}
                {t.since && <span className={cx('tnum', t.late ? 'text-critical' : 'text-muted')}>{age(t.since)}</span>}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Figure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="text-sm text-muted">{label}</div>
      <div className="mt-0.5">{children}</div>
    </div>
  );
}

function Money({ o, win, setWin }: { o: Overview | null; win: string; setWin: (w: string) => void }) {
  const usdc = o?.performance.volume.find((v) => v.currency === 'USDC');
  const moved = !!usdc && (usdc.inflow !== '0' || usdc.outflow !== '0');
  const c = o?.performance.counts;
  const counts: [string, number, string][] = c ? [['Failed', c.failed, 'failed'], ['In progress', c.pending, 'pending'], ['Stopped', c.review, 'review'], ['Unknown', c.unknown, 'unknown']] : [];
  const shown = counts.filter(([, n]) => n > 0);
  return (
    <section className="sheet pt-4 pb-5">
      <div className="flex items-center justify-between gap-4">
        <h2 className="text-md font-semibold">Customer money</h2>
        <Select label="Period" value={win} onChange={setWin} options={WINDOWS} />
      </div>
      {!o ? (
        <Skeleton className="mt-4 h-16 w-full" />
      ) : (
        <>
          <div className="mt-3 flex flex-wrap gap-x-12 gap-y-4">
            <Figure label="In"><Amount value={usdc?.inflow ?? '0'} currency="USDC" maxFraction={2} size="xl" /></Figure>
            <Figure label="Out"><Amount value={usdc?.outflow ?? '0'} currency="USDC" maxFraction={2} size="xl" /></Figure>
            {shown.map(([label, n, phase]) => (
              <Figure key={phase} label={label}>
                <Link href={`/transactions?phase=${phase}&range=${win}`} className={cx('tnum text-xl font-semibold hover:underline', phase === 'pending' ? 'text-ink' : 'text-critical')}>{formatCount(n)}</Link>
              </Figure>
            ))}
          </div>
          {moved && <div className="mt-5"><FlowChart series={o.performance.series} bucket={o.bucket} currency="USDC" decimals={6} /></div>}
        </>
      )}
    </section>
  );
}

function Systems({ signals }: { signals: Signal[] | null }) {
  const rows = [...(signals ?? [])].sort((a, b) => HEALTH[a.state].rank - HEALTH[b.state].rank);
  return (
    <section id="health" className="sheet pt-5 pb-2">
      <h2 className="text-md font-semibold">Systems</h2>
      {!signals && <Skeleton className="my-4 h-40 w-full" />}
      <ul className="mt-1">
        {rows.map((s) => (
          <li key={s.key} className="border-b border-hairline last:border-b-0">
            <Link href={s.href ?? '/settings'} title={s.summary} className="group flex items-baseline justify-between gap-3 py-2.5">
              <span className="group-hover:underline">{s.label}</span>
              <Status tone={HEALTH[s.state].tone} strong={HEALTH[s.state].rank < 3}>{HEALTH[s.state].label}</Status>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
