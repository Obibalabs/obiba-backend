'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, qs, setDevStaff, useDevStaff, useResource } from '@/lib/api';
import { assetLabel, formatAmount, shortId } from '@/lib/format';
import { PHASE, TX_TYPE_LABEL } from '@/lib/labels';
import type { CustomerRow, Overview, Page, Session, TxRow } from '@/lib/types';
import { IconAudit, IconBell, IconCases, IconCustomers, IconJobs, IconLedger, IconLock, IconMenu, IconOverview, IconPause, IconProviders, IconReports, IconSearch, IconSettings, IconStaff, IconTransactions, IconTreasury } from './icons';
import { ToastProvider } from './overlay';
import { Button, cx, Spinner } from './ui';

interface Ctx {
  session: Session;
  overview: Overview | null;
  overviewAt: number | null;
  refreshOverview: () => void;
  can: (capability: string) => boolean;
}

const SessionCtx = createContext<Ctx | null>(null);

export function useSession(): Ctx {
  const c = useContext(SessionCtx);
  if (!c) throw new Error('session missing');
  return c;
}

interface NavItem { href: string; label: string; icon: (p: { size?: number }) => ReactNode; cap?: string; tab?: string; count?: 'restores' | 'review' | 'incidents' }

const NAV: { label: string | null; items: NavItem[] }[] = [
  { label: null, items: [{ href: '/', label: 'Overview', icon: IconOverview }] },
  {
    label: 'Work',
    items: [
      { href: '/cases?tab=restores', label: 'Account restores', icon: IconLock, tab: 'restores', count: 'restores' },
      { href: '/cases?tab=review', label: 'Stopped payments', icon: IconPause, tab: 'review', count: 'review' },
      { href: '/cases?tab=employers', label: 'Employers', icon: IconCases, tab: 'employers', cap: 'employers.read' },
      { href: '/cases?tab=incidents', label: 'Incidents', icon: IconBell, tab: 'incidents', count: 'incidents' },
    ],
  },
  {
    label: 'Money',
    items: [
      { href: '/customers', label: 'Customers', icon: IconCustomers },
      { href: '/transactions', label: 'Payments', icon: IconTransactions },
      { href: '/treasury', label: 'Treasury', icon: IconTreasury },
      { href: '/ledger', label: 'Ledger', icon: IconLedger },
      { href: '/fees', label: 'Fees', icon: IconLedger },
      { href: '/reports', label: 'Reports', icon: IconReports, cap: 'reports.export' },
    ],
  },
  {
    label: 'System',
    items: [
      { href: '/settings', label: 'Controls', icon: IconSettings },
      { href: '/jobs', label: 'Jobs', icon: IconJobs },
      { href: '/providers', label: 'Providers', icon: IconProviders },
      { href: '/staff', label: 'Staff', icon: IconStaff, cap: 'staff.read' },
      { href: '/audit', label: 'Audit trail', icon: IconAudit, cap: 'audit.read' },
    ],
  },
];

type Counts = Record<'restores' | 'review' | 'incidents', number>;

function Sidebar({ can, counts, onSearch, onNavigate, session, devMode }: { can: (c: string) => boolean; counts: Counts; onSearch: () => void; onNavigate?: () => void; session: Session; devMode: boolean }) {
  const pathname = usePathname();
  const tab = useSearchParams().get('tab') ?? 'restores';
  const active = (i: NavItem) => (i.tab ? pathname === '/cases' && tab === i.tab : i.href === '/' ? pathname === '/' : pathname === i.href || pathname.startsWith(`${i.href}/`));
  return (
    <div className="flex h-full w-[248px] flex-col border-r border-brand-border bg-brand-soft px-3 pt-6 pb-3">
      <div className="flex items-baseline justify-between pr-3 pl-3">
        <Link href="/" onClick={onNavigate} aria-label="Obiba overview">
          <img src="/brand/obiba-logo.png" alt="Obiba" width={1140} height={285} className="h-7 w-auto" />
        </Link>
        {session.network !== 'mainnet' && <span className="text-sm text-caution">Testnet</span>}
      </div>
      <button type="button" onClick={onSearch} className="mt-6 flex h-10 shrink-0 items-center gap-3 rounded-md border border-brand-border bg-white/70 px-3 text-left text-base text-night/70 hover:bg-white">
        <IconSearch size={17} />
        Search
      </button>
      <nav aria-label="Primary" className="-mx-3 mt-3 min-h-0 flex-1 overflow-y-auto px-3 scrollbar-thin">
        {NAV.map((g) => {
          const items = g.items.filter((i) => !i.cap || can(i.cap));
          if (!items.length) return null;
          return (
            <div key={g.label ?? 'main'} className={g.label ? 'mt-4' : ''}>
              {g.label && <p className="mb-1 px-3 text-sm text-brand-ink/80">{g.label}</p>}
              {items.map((i) => {
                const on = active(i);
                const Icon = i.icon;
                const n = i.count ? counts[i.count] : 0;
                return (
                  <Link key={i.href} href={i.href} onClick={onNavigate} aria-current={on ? 'page' : undefined} className={cx('flex h-[34px] items-center gap-3 rounded-sm px-3 text-base', on ? 'bg-white font-semibold text-brand-ink' : 'text-night/85 hover:bg-white/60 hover:text-night')}>
                    <span className={on ? 'text-brand' : ''}><Icon size={17} /></span>
                    <span className="flex-1">{i.label}</span>
                    {n > 0 && <span className="tnum font-semibold text-brand-ink">{n}</span>}
                  </Link>
                );
              })}
            </div>
          );
        })}
      </nav>
      <div className="border-t border-brand-border px-3 pt-3">
        <div className="truncate text-sm font-semibold text-night">{session.email}</div>
        <div className="flex justify-between text-sm text-brand-ink/80">
          <span className="capitalize">{session.role}</span>
          {devMode ? <button type="button" onClick={() => setDevStaff(null)} className="hover:underline">Switch</button> : <a href="/_gcp_iap/clear_login_cookie" className="hover:underline">Sign out</a>}
        </div>
      </div>
    </div>
  );
}

function CommandPalette({ onClose, can }: { onClose: () => void; can: (c: string) => boolean }) {
  const router = useRouter();
  const [q, setQ] = useState('');
  const [found, setResults] = useState<{ tx: TxRow[]; customers: CustomerRow[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [index, setIndex] = useState(0);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    const ac = new AbortController();
    const t = window.setTimeout(() => {
      setBusy(true);
      Promise.all([api<Page<TxRow>>(`/v1/ops/transactions${qs({ q: term, limit: 6 })}`, { signal: ac.signal }), api<Page<CustomerRow>>(`/v1/ops/customers${qs({ q: term, limit: 5 })}`, { signal: ac.signal })])
        .then(([tx, c]) => setResults({ tx: tx.rows, customers: c.rows }))
        .catch(() => setResults({ tx: [], customers: [] }))
        .finally(() => !ac.signal.aborted && setBusy(false));
    }, 220);
    return () => {
      ac.abort();
      window.clearTimeout(t);
    };
  }, [q]);

  const pages = NAV.flatMap((g) => g.items.filter((i) => !i.cap || can(i.cap)));
  const term = q.trim().toLowerCase();
  const results = term.length >= 2 ? found : null;
  const navMatches = term ? pages.filter((p) => p.label.toLowerCase().includes(term)) : pages;
  const entries = [
    ...navMatches.map((p) => ({ key: `nav:${p.href}`, href: p.href, title: p.label, meta: 'Go to page', group: 'Pages' })),
    ...(results?.customers ?? []).map((c) => ({ key: `c:${c.uid}`, href: `/customers/${c.uid}`, title: c.name, meta: `${c.handle ? `@${c.handle} · ` : ''}${c.accountId ?? 'No account'}`, group: 'Customers' })),
    ...(results?.tx ?? []).map((t) => ({ key: `t:${t.type}:${t.id}`, href: `/transactions/${t.type}/${encodeURIComponent(t.id)}`, title: `${TX_TYPE_LABEL[t.type]} · ${formatAmount(t.amount, t.currency)} ${assetLabel(t.currency)}`, meta: `${PHASE[t.phase].label} · ${t.customer ?? 'Unknown customer'} · ${shortId(t.id)}`, group: 'Transactions' })),
  ];

  const go = (href: string) => {
    onClose();
    router.push(href);
  };

  let lastGroup = '';
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-[rgb(11_11_12/0.32)] px-4 pt-[10vh] animate-fade" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Search" className="w-full max-w-[640px] overflow-hidden rounded-lg bg-surface shadow-pop animate-pop">
        <div className="flex items-center gap-3 border-b border-line px-4">
          <IconSearch size={16} className="text-muted" />
          <input
            autoFocus
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setIndex((i) => Math.min(entries.length - 1, i + 1));
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setIndex((i) => Math.max(0, i - 1));
              }
              if (e.key === 'Enter' && entries[index]) go(entries[index].href);
            }}
            placeholder="Name, @tag, account or hash"
            className="h-12 flex-1 bg-transparent text-md text-ink placeholder:text-subtle focus:outline-none"
            aria-label="Search"
            role="combobox"
            aria-expanded="true"
            aria-controls="cmdk-list"
            aria-activedescendant={entries[index] ? `cmdk-${index}` : undefined}
          />
          {busy && <Spinner className="text-subtle" />}
          <kbd className="rounded border border-line px-1.5 text-2xs text-muted">Esc</kbd>
        </div>
        <ul id="cmdk-list" role="listbox" className="max-h-[52vh] overflow-y-auto py-1.5 scrollbar-thin">
          {entries.map((e, i) => {
            const header = e.group !== lastGroup ? e.group : null;
            lastGroup = e.group;
            return (
              <li key={e.key} role="presentation">
                {header && <div className="px-4 pt-2.5 pb-1 text-sm text-muted">{header}</div>}
                <button id={`cmdk-${i}`} role="option" aria-selected={i === index} type="button" onMouseEnter={() => setIndex(i)} onClick={() => go(e.href)} className={cx('flex w-full items-center justify-between gap-4 px-4 py-2 text-left', i === index && 'bg-brand-faint')}>
                  <span className="truncate text-sm font-medium text-ink">{e.title}</span>
                  <span className="truncate text-xs text-muted">{e.meta}</span>
                </button>
              </li>
            );
          })}
          {term.length >= 2 && results && results.tx.length === 0 && results.customers.length === 0 && <li className="px-4 py-6 text-center text-sm text-muted">No customers or transactions match “{q.trim()}”.</li>}
        </ul>
      </div>
    </div>
  );
}

function Doorway({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-brand-soft p-5">
      <div className="w-full max-w-[420px] rounded-lg border border-brand-border bg-surface p-8">
        <img src="/brand/obiba-logo.png" alt="Obiba" width={1140} height={285} className="h-7 w-auto" />
        <h1 className="mt-8 text-xl font-semibold tracking-[-0.02em]">{title}</h1>
        <div className="mt-2 text-ink-3">{children}</div>
      </div>
    </div>
  );
}

function DevSignIn({ staff }: { staff: string[] }) {
  return (
    <Doorway title="Sign in">
      {staff.map((s) => (
        <button key={s} type="button" onClick={() => setDevStaff(s)} className="mt-3 h-12 w-full rounded-md border border-field px-4 text-left font-medium text-ink hover:border-brand hover:text-brand-ink">
          {s}
        </button>
      ))}
    </Doorway>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const staff = useDevStaff();
  const [devList, setDevList] = useState<string[] | null | undefined>(undefined);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    fetch('/console/settings', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : { devStaff: null }))
      .then((s: { devStaff: string[] | null }) => setDevList(s.devStaff && s.devStaff.length ? s.devStaff : null))
      .catch(() => setDevList(null));
  }, []);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.closest('input, textarea, select, [contenteditable]');
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      } else if (!typing && e.key === '/') {
        e.preventDefault();
        setPaletteOpen(true);
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  const ready = devList !== undefined && (devList === null || !!staff);
  const sessionRes = useResource<Session>(ready ? '/v1/ops/session' : null);
  const overviewRes = useResource<Overview>(ready && sessionRes.data ? '/v1/ops/overview?window=24h' : null, { poll: 30_000 });
  const restoresRes = useResource<{ status: string }[]>(ready && sessionRes.data ? '/v1/support-cases?status=open' : null, { poll: 30_000 });
  const reviewRes = useResource<unknown[]>(ready && sessionRes.data ? '/v1/review-queue' : null, { poll: 30_000 });
  const incidentsRes = useResource<{ rows: unknown[] }>(ready && sessionRes.data ? '/v1/ops/incidents?status=open' : null, { poll: 30_000 });
  const session = sessionRes.data;
  const can = useCallback((c: string) => !!session?.capabilities.includes(c), [session]);
  const ctx = useMemo<Ctx | null>(() => (session ? { session, overview: overviewRes.data, overviewAt: overviewRes.loadedAt, refreshOverview: overviewRes.refresh, can } : null), [session, overviewRes.data, overviewRes.loadedAt, overviewRes.refresh, can]);

  if (devList === undefined) return <div className="min-h-dvh bg-canvas" />;
  if (devList && !staff) return <DevSignIn staff={devList} />;
  if (sessionRes.error?.status === 403) return <Doorway title="Access denied">Ask an administrator to add you.</Doorway>;
  if (sessionRes.error) return <Doorway title="Console unavailable">{sessionRes.error.message}</Doorway>;
  if (!ctx || !session) return <div className="min-h-dvh bg-canvas" aria-busy="true" />;


  const counts = { restores: restoresRes.data?.filter((r) => ['OPEN', 'VERIFIED', 'ESCALATED'].includes(r.status)).length ?? 0, review: reviewRes.data?.length ?? 0, incidents: incidentsRes.data?.rows.length ?? 0 };
  const side = { can, counts, session, devMode: !!devList, onSearch: () => { setMenuOpen(false); setPaletteOpen(true); } };

  return (
    <SessionCtx.Provider value={ctx}>
      <ToastProvider>
        <div className="lg:grid lg:grid-cols-[248px_minmax(0,1fr)]">
          <div className="sticky top-0 hidden h-dvh lg:block">
            <Sidebar {...side} />
          </div>
          <div className="flex h-14 items-center justify-between border-b border-brand-border bg-brand-soft px-5 lg:hidden">
            <img src="/brand/obiba-logo.png" alt="Obiba" width={1140} height={285} className="h-6 w-auto" />
            <button type="button" onClick={() => setMenuOpen(true)} aria-label="Open menu" className="-mr-2 flex size-10 items-center justify-center text-night">
              <IconMenu size={20} />
            </button>
          </div>
          {menuOpen && (
            <div className="fixed inset-0 z-40 bg-[rgb(11_11_12/0.4)] animate-fade lg:hidden" onMouseDown={(e) => e.target === e.currentTarget && setMenuOpen(false)}>
              <div className="h-full w-[248px]"><Sidebar {...side} onNavigate={() => setMenuOpen(false)} /></div>
            </div>
          )}
          <main className="mx-auto w-full max-w-[1160px] min-w-0 px-5 pt-8 pb-16 lg:px-10 lg:pt-10">{children}</main>
        </div>
        {paletteOpen && <CommandPalette onClose={() => setPaletteOpen(false)} can={can} />}
      </ToastProvider>
    </SessionCtx.Provider>
  );
}

export function Gated({ capability, children }: { capability: string; children: ReactNode }) {
  const { can } = useSession();
  if (!can(capability)) {
    return (
      <div className="py-10">
        <div className="text-md font-semibold text-ink-2">Access restricted</div>
        <div className="mt-1 max-w-md text-sm text-muted">Ask an administrator for access.</div>
      </div>
    );
  }
  return <>{children}</>;
}

export function RefreshButton({ onClick, busy }: { onClick: () => void; busy?: boolean }) {
  return (
    <Button size="sm" onClick={onClick} busy={busy}>
      Refresh
    </Button>
  );
}
