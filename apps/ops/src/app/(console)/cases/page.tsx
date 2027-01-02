'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { IconPlus } from '@/components/icons';
import { Dialog, Drawer, useToast } from '@/components/overlay';
import { useSession } from '@/components/shell';
import { DataTable, type Column } from '@/components/table';
import { Amount, Banner, Button, Copyable, cx, Empty, Field, Freshness, KeyValues, LoadError, PageHeader, Select, Skeleton, Status, TextArea, TextInput, Time, useTab } from '@/components/ui';
import { api, ApiError, useResource } from '@/lib/api';
import { EmployerReviews } from '@/features/employer-reviews';
import { CallSheet, Progress, SecondLook } from '@/features/restore-call';
import { shortId } from '@/lib/format';
import { HEALTH, SEVERITY, statusLabel } from '@/lib/labels';
import { age, dateOnly } from '@/lib/time';
import type { Employer, Incident, IncidentDetail, Overview, ReviewItem } from '@/lib/types';

const REVIEW_LABEL: Record<ReviewItem['type'], string> = {
  deposit: 'Deposit review',
  withdrawal: 'Withdrawal review',
  invoice_payment: 'Invoice payment review',
  sandbox: 'Local service review',
  op_unknown: 'Unknown outcome',
  recovery_failed: 'Failed recovery',
};

function reviewHref(r: ReviewItem): string {
  if (r.type === 'deposit') return `/transactions/deposit/${r.id}`;
  if (r.type === 'withdrawal') return `/transactions/withdrawal/${r.id}`;
  if (r.type === 'invoice_payment') return `/transactions/invoice_deposit/${r.id}`;
  if (r.type === 'sandbox') return `/transactions/local/${r.id}`;
  if (r.type === 'op_unknown') return `/transactions/transfer/${r.id}`;
  return r.uid ? `/customers/${r.uid}` : '/cases';
}

function reviewSeverity(r: ReviewItem): keyof typeof SEVERITY {
  if (r.type === 'op_unknown') return 'HIGH';
  return Date.now() - Date.parse(r.updatedAt) > 24 * 3_600_000 ? 'HIGH' : 'MEDIUM';
}

interface SupportCase {
  id: string;
  status: string;
  displayName: string;
  email: string;
  phone: string;
  newPhone: string | null;
  movesAt: string | null;
  accountId: string;
  createdAt: string;
  dueAt: string;
  late: boolean;
  verifiedBy: string | null;
  approvedBy: string | null;
  customerTold: boolean;
  escalatedReason: string | null;
  clearedBy: string | null;
  signed: ('support' | 'security')[];
}

const DESK_WAIT_MS = 10 * 60_000;
const DESK_POLL_MS = 1_500;
const SIGNED_NOTE = 'Checks confirmed and signed with a staff passkey.';
const WAITING = 'approve on your desk page first';
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

type Desk = 'support' | 'security' | null;

const ESCALATED: Record<string, string> = {
  disputed: 'The account holder, or staff, disputed this request.',
  credentials_changed: 'Password changed just before this request',
  earlier_dispute: 'Another restore was disputed this month',
  account_changed: 'The account changed after the request',
};

interface SupportCaseDetail extends SupportCase {
  newPublicKey: string;
  checks: Record<string, boolean>;
  notes: string | null;
  verifiedAt: string | null;
  approvedAt: string | null;
  closedBy: string | null;
  closedReason: string | null;
  requiredChecks: string[];
  needsPasskey: boolean;
  desksOn: boolean;
  yourDesk: Desk;
  user: { uid: string; handle: string | null; status: string; joinedAt: string; phoneVerifiedAt: string | null };
  account: { accountId: string; status: string };
  otherCases: { id: string; status: string; createdAt: string }[];
  recoveries: { id: string; status: string; createdAt: string }[];
  devices: { publicKey: string; status: string; initial: boolean; createdAt: string }[];
  chainActivity: { direction: string; counterparty: string; amount: string; at: string }[];
  localActivity: { kind: string; provider: string; status: string; amount: string; at: string }[];
  trail: { at: string; actor: string; action: string; outcome: string }[];
  guardian: { outcome: string; rules: Record<string, unknown>; at: string }[];
}

const CHECKS: Record<string, [string, string]> = {
  called_registered_phone: ['Called the registered number', 'Or confirmed it is lost and checked another way'],
  id_name_matches: ['Ghana Card name matches the account', 'On video. Keep no number or photo'],
  knows_recent_activity: ['Knows recent account activity', 'Matches the payments shown'],
};

export default function CasesPage() {
  const { can } = useSession();
  const seesEmployers = can('employers.read');
  const tab = useTab(seesEmployers ? ['restores', 'review', 'employers', 'incidents'] : ['restores', 'review', 'incidents']);
  const review = useResource<ReviewItem[]>('/v1/review-queue');
  const restores = useResource<SupportCase[]>('/v1/support-cases?status=open');
  const employers = useResource<Employer[]>(seesEmployers ? '/v1/employers' : null);
  const incidents = useResource<{ observedAt: string; rows: Incident[] }>('/v1/ops/incidents?status=open');
  const sp = useSearchParams();
  const openCase = tab === 'restores' ? sp.get('case') : null;
  if (openCase) return <RestorePage key={openCase} id={openCase} onChanged={restores.refresh} />;
  const current = tab === 'review' ? review : tab === 'restores' ? restores : tab === 'employers' ? employers : incidents;
  const title = { review: 'Stopped payments', restores: 'Account restores', employers: 'Employers', incidents: 'Incidents' }[tab as 'review'];
  return (
    <>
      <PageHeader title={title} actions={<Freshness observedAt={incidents.data?.observedAt} refreshing={current.refreshing} onRefresh={current.refresh} />} />
      {tab === 'review' && <ReviewQueue res={review} />}
      {tab === 'restores' && <Restores res={restores} />}
      {tab === 'employers' && <EmployerReviews res={employers} />}
      {tab === 'incidents' && <Incidents res={incidents} />}
    </>
  );
}

function ReviewQueue({ res }: { res: ReturnType<typeof useResource<ReviewItem[]>> }) {
  const columns: Column<ReviewItem>[] = [
    { key: 'sev', header: 'Severity', width: '100px', cell: (r) => <Status tone={SEVERITY[reviewSeverity(r)]!.tone}>{SEVERITY[reviewSeverity(r)]!.label}</Status>, sort: (r) => SEVERITY[reviewSeverity(r)]!.rank },
    {
      key: 'item',
      header: 'Item',
      cell: (r) => (
        <div>
          <div className="font-medium text-ink">{REVIEW_LABEL[r.type]}</div>
          <div className="font-mono text-[12px] text-muted">{shortId(r.id, 10, 6)}</div>
        </div>
      ),
    },
    { key: 'why', header: 'Why it stopped', cell: (r) => <span className="text-ink-3">{r.type === 'op_unknown' ? 'Submitted, no proven outcome after 10 minutes' : r.type === 'recovery_failed' ? String(r.detail.reason ?? 'Recovery failed') : `Status ${statusLabel(r.status)}`}</span> },
    { key: 'amount', header: 'Amount', align: 'right', cell: (r) => (typeof r.detail.amount === 'string' ? <Amount value={r.detail.amount} currency={r.type === 'sandbox' ? 'DEMO_USDC' : 'USDC'} /> : typeof r.detail.amount_in === 'string' ? <Amount value={r.detail.amount_in} currency="USDC" /> : typeof r.detail.min_amount_out === 'string' ? <Amount value={r.detail.min_amount_out} currency="USDC" /> : <span className="text-subtle">—</span>) },
    { key: 'customer', header: 'Customer', cell: (r) => (r.uid ? <Link href={`/customers/${r.uid}`} className="font-mono text-[12.5px] text-brand-ink hover:underline">{shortId(r.uid, 8, 4)}</Link> : <span className="text-subtle">—</span>) },
    { key: 'waiting', header: 'Waiting', align: 'right', cell: (r) => <span className="tnum text-ink-3">{age(r.updatedAt)}</span>, sort: (r) => r.updatedAt },
  ];
  return (
    <>
      <DataTable
        caption="Review queue"
        columns={columns}
        rows={res.data}
        rowKey={(r) => `${r.type}:${r.id}`}
        rowHref={reviewHref}
        loading={res.loading}
        error={res.error}
        onRetry={res.refresh}
        empty={<Empty title="No stopped payments" />}
      />
    </>
  );
}

const STORY: Record<string, string> = {
  OPEN: 'Support to call',
  VERIFIED: 'Security to decide',
  APPROVED: 'Starting',
  SUBMITTED: 'Moving',
  ESCALATED: 'Stopped',
};

function Restores({ res }: { res: ReturnType<typeof useResource<SupportCase[]>> }) {
  return (
    <>
      {res.error && !res.data ? (
        <LoadError error={res.error} onRetry={res.refresh} />
      ) : !res.data ? (
        <Skeleton className="h-28 w-full" />
      ) : (
        <DataTable
          caption="Account restores"
          columns={[
            { key: 'name', header: 'Customer', cell: (r: SupportCase) => <span className="text-base font-medium text-ink">{r.displayName}</span> },
            { key: 'stage', header: 'Next step', cell: (r: SupportCase) => <span className={cx('text-base', r.status === 'ESCALATED' ? 'font-medium text-critical' : 'text-ink')}>{STORY[r.status] ?? statusLabel(r.status)}</span> },
            { key: 'asked', header: 'Asked', cell: (r: SupportCase) => <Time iso={r.createdAt} short className="text-base text-muted" /> },
            { key: 'due', header: 'Due', align: 'right', cell: (r: SupportCase) => <Time iso={r.movesAt ?? r.dueAt} short className={cx('text-base', r.late ? 'font-medium text-critical' : 'text-muted')} /> },
          ]}
          rows={res.data}
          rowKey={(r) => r.id}
          rowHref={(r) => `/cases?tab=restores&case=${r.id}`}
          minWidth={560}
          empty={<Empty title="No restores waiting" />}
        />
      )}
      <RecoveryTools />
    </>
  );
}

function RecoveryTools() {
  const me = useResource<{ on: boolean; desk: Desk; url: string | null }>('/v1/support-cases/desk/me');
  const log = useResource<{ ok: boolean; console: string | null; support: string | null; security: string | null }>(me.data?.on ? '/v1/support-cases/log/check' : null);
  if (!me.data?.on) return null;
  const { desk, url } = me.data;
  const changed = log.data && !log.data.ok ? (['console', 'support', 'security'] as const).filter((k) => log.data![k]).join(', ') : null;
  return (
    <div className="mt-5 flex flex-wrap justify-between gap-x-10 gap-y-2 text-sm text-muted">
      <p>
        {desk ? `${desk === 'support' ? 'Support' : 'Security'} team` : 'Not on a recovery team'}{url && <span className="mx-3 text-faint">|</span>}
        {url && <a href={url} target="_blank" rel="noreferrer" className="text-brand-ink hover:underline">Set up this computer</a>}
      </p>
      <p className={cx(changed && 'font-semibold text-critical')}>{changed ? `Log changed: ${changed}` : log.data ? 'Log complete' : log.error ? 'Log not checked' : ''}</p>
    </div>
  );
}

function RestorePage({ id, onChanged }: { id: string; onChanged: () => void }) {
  const res = useResource<SupportCaseDetail>(`/v1/support-cases/${id}`);
  const { session, can } = useSession();
  const toast = useToast();
  const [checks, setChecks] = useState<Record<string, boolean>>({});
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const c = res.data;
  const me = session.email.toLowerCase();
  const isMe = (who: string | null) => who?.toLowerCase() === me;
  const canVerify = !!c && can('cases.verify') && (!c.desksOn || c.yourDesk === 'support');
  const onSecurity = !!c && (c.desksOn ? c.yourDesk === 'security' : can('cases.approve'));
  const blocked = !c ? null : isMe(c.verifiedBy) ? 'You made the call.' : isMe(c.clearedBy) ? 'You cleared the review.' : null;
  const canReject = !!c && (c.status === 'ESCALATED' ? onSecurity : !c.desksOn || c.yourDesk !== null);
  const act = async (kind: 'verify' | 'approve' | 'clear' | 'escalate' | 'reject') => {
    setBusy(kind);
    setError(null);
    try {
      const onPage = c?.needsPasskey === true;
      const noted = onPage && text.trim().length < 3 ? SIGNED_NOTE : text;
      const body = kind === 'verify' ? { checks: onPage ? Object.fromEntries(c.requiredChecks.map((k) => [k, true])) : checks, notes: noted } : kind === 'approve' || kind === 'clear' ? { note: kind === 'approve' ? noted : text } : { reason: kind === 'escalate' && onPage && text.trim().length < 3 ? 'Stopped by staff during the check.' : text };
      const send = () => api(`/v1/support-cases/${id}/${kind}`, { method: 'POST', body });
      if (onPage && (kind === 'verify' || kind === 'approve' || kind === 'clear')) {
        const page = window.open('', '_blank', 'popup,width=560,height=820');
        if (!page) throw new ApiError(0, 'Allow pop-ups for this site, then try again.');
        page.opener = null;
        try {
          page.location.href = (await api<{ url: string }>(`/v1/support-cases/${id}/page`)).url;
        } catch (e) {
          page.close();
          throw e;
        }
        let shut = false;
        for (const until = Date.now() + DESK_WAIT_MS; ; await pause(DESK_POLL_MS)) {
          try {
            await send();
            break;
          } catch (e) {
            if (!(e instanceof ApiError) || e.message.toLowerCase() !== WAITING || Date.now() > until) throw e;
            if (shut) throw new ApiError(0, 'The approval window was closed. Try again.');
            shut = page.closed;
          }
        }
      } else await send();
      toast({ tone: 'positive', title: { verify: 'Verification recorded', approve: 'Restore approved', clear: 'Review cleared', escalate: 'Sent to security', reject: 'Request rejected' }[kind] });
      setText('');
      setRejecting(false);
      res.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The request failed.');
      res.refresh();
    } finally {
      setBusy(null);
    }
  };
  const allChecked = c?.requiredChecks.every((k) => checks[k]) ?? false;
  const actions = c && ['OPEN', 'VERIFIED', 'APPROVED', 'ESCALATED'].includes(c.status) && (canReject || canVerify || onSecurity);
  return (
    <>
      <PageHeader crumbs={[{ label: 'Account restores', href: '/cases?tab=restores' }, { label: c?.displayName ?? '' }]} title={c?.displayName ?? 'Account restore'} />
      {!c ? (
        <div>{res.error ? <LoadError error={res.error} onRetry={res.refresh} /> : <Skeleton className="h-64 w-full" />}</div>
      ) : (
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
          <div className="min-w-0 space-y-5">
          {rejecting ? (
            <Field label="Reason shown to the account holder" required htmlFor="reject-reason" description="They are emailed this">
              <TextArea id="reject-reason" data-autofocus value={text} onChange={(e) => setText(e.target.value)} maxLength={500} />
            </Field>
          ) : c.status === 'OPEN' && c.needsPasskey ? (
            canVerify ? <CallSheet c={c} /> : <Notice title="Support calls first">You decide after.</Notice>
          ) : c.status === 'OPEN' ? (
            <section>
              <h3 className="text-sm font-semibold text-ink">Verify the person</h3>
              <p className="mt-0.5 text-sm text-muted">Security approves after you.</p>
              <div className="mt-3 divide-y divide-hairline rounded-md border border-line">
                {c.requiredChecks.map((k) => (
                  <label key={k} className="flex cursor-pointer gap-3 px-3 py-2.5 hover:bg-hover">
                    <input type="checkbox" className="mt-1 accent-[var(--color-action)]" checked={!!checks[k]} onChange={(e) => setChecks((s) => ({ ...s, [k]: e.target.checked }))} />
                    <span>
                      <span className="block text-sm font-medium text-ink">{CHECKS[k]?.[0] ?? k}</span>
                      <span className="block text-sm text-muted">{CHECKS[k]?.[1]}</span>
                    </span>
                  </label>
                ))}
              </div>
              <div className="mt-3">
                <Field label="Investigation notes" required htmlFor="verify-notes" description="No ID numbers, codes or passwords">
                  <TextArea id="verify-notes" value={text} onChange={(e) => setText(e.target.value)} maxLength={2000} />
                </Field>
              </div>
            </section>
          ) : c.status === 'VERIFIED' ? (
            <section>
              {blocked ? (
                <Notice title="Someone else must approve">{blocked}</Notice>
              ) : !onSecurity ? (
                <Notice title="Security decides next">Your part is done.</Notice>
              ) : c.needsPasskey ? (
                <SecondLook c={c} />
              ) : (
                <>
                  <h3 className="text-sm font-semibold text-ink">Approve the restore</h3>
                  <p className="mt-0.5 text-sm text-muted">
                    Verified by {c.verifiedBy}. The account moves 12 hours later, 48 on older accounts.
                  </p>
                  <div className="mt-3">
                    <Field label="Approval note" required htmlFor="approve-note">
                      <TextArea id="approve-note" value={text} onChange={(e) => setText(e.target.value)} maxLength={300} />
                    </Field>
                  </div>
                </>
              )}
            </section>
          ) : c.status === 'ESCALATED' ? (
            <section>
              <Notice title="Stopped">{ESCALATED[c.escalatedReason ?? ''] ?? 'This request needs a closer look.'}</Notice>
              {onSecurity ? (
                <div className="mt-3">
                  <Field label="Review note" required htmlFor="clear-note" description="Someone else must approve after you">
                    <TextArea id="clear-note" value={text} onChange={(e) => setText(e.target.value)} maxLength={300} />
                  </Field>
                </div>
              ) : null}
            </section>
          ) : c.status === 'APPROVED' ? (
            <Notice title="Approved">The move is starting.</Notice>
          ) : c.status === 'SUBMITTED' ? (
            <Notice title="Moving to the new phone">{c.movesAt && <Time iso={c.movesAt} short />}</Notice>
          ) : (
            <Notice title={c.status === 'REJECTED' ? 'Rejected' : 'Cancelled'}>{c.closedReason}</Notice>
          )}
          {error && <p className="text-md font-medium text-critical" role="alert">{error}</p>}
          {actions && (
            <div className="bottom-0 flex flex-wrap items-center gap-3 bg-surface py-4 empty:hidden sm:sticky">
              {rejecting ? (
                <>
                  <Button size="lg" variant="danger-solid" busy={busy === 'reject'} disabled={text.trim().length < 3} onClick={() => act('reject')}>Reject request</Button>
                  <Button size="lg" onClick={() => setRejecting(false)}>Back</Button>
                </>
              ) : (
                <>
                  {c.status === 'OPEN' && canVerify && (
                    <Button size="lg" variant="primary" busy={busy === 'verify'} disabled={!c.needsPasskey && (!allChecked || text.trim().length < 3)} onClick={() => act('verify')}>{c.needsPasskey ? 'It is them, continue' : 'Mark verified'}</Button>
                  )}
                  {c.status === 'VERIFIED' && onSecurity && (
                    <Button size="lg" variant="primary" busy={busy === 'approve'} disabled={!!blocked || (!c.needsPasskey && text.trim().length < 3)} onClick={() => act('approve')}>{c.needsPasskey ? 'Yes, approve' : 'Approve restore'}</Button>
                  )}
                  {c.status === 'ESCALATED' && onSecurity && (
                    <Button size="lg" variant="primary" busy={busy === 'clear'} disabled={text.trim().length < 3} onClick={() => act('clear')}>Clear and restart</Button>
                  )}
                  {c.status !== 'ESCALATED' && !(c.needsPasskey && c.status === 'APPROVED') && (
                    <Button size="lg" busy={busy === 'escalate'} disabled={!c.needsPasskey && text.trim().length < 3} onClick={() => act('escalate')}>{c.needsPasskey ? 'Something is wrong' : 'Send to security'}</Button>
                  )}
                  {canReject && (
                    <button type="button" className="ml-auto px-2 py-3 text-critical hover:underline" onClick={() => { setRejecting(true); setText(''); }}>Reject</button>
                  )}
                </>
              )}
            </div>
          )}
          </div>
          <aside className="min-w-0 space-y-5">
            <div className="sheet pt-5 pb-2"><h2 className="text-md font-semibold">Progress</h2><Progress c={c} /></div>
            <dl className="sheet space-y-3 py-5">
              <Fact label="Customer"><Link href={`/customers/${c.user.uid}`} className="text-brand-ink hover:underline">{c.user.handle ? `@${c.user.handle}` : c.displayName}</Link></Fact>
              <Fact label="Email">{c.email}</Fact>
              <Fact label="Joined">{dateOnly(c.user.joinedAt)}</Fact>
            </dl>
          </aside>
          <details className="lg:col-span-2" open={!c.needsPasskey}>
            <summary className="cursor-pointer text-base text-brand-ink">Full record</summary>
            <div className="mt-8 grid gap-x-16 gap-y-10 lg:grid-cols-2">
          <DrawerSection title="Request">
            <KeyValues
              rows={[
                { label: 'Case', value: <Copyable value={c.id} /> },
                { label: 'New device key', value: <Copyable value={c.newPublicKey} display={shortId(c.newPublicKey, 16, 6)} /> },
                { label: 'Verified by', value: c.verifiedBy ? <>{c.verifiedBy}, <Time iso={c.verifiedAt} short /></> : null },
                { label: 'Approved by', value: c.approvedBy ? <>{c.approvedBy}, <Time iso={c.approvedAt} short /></> : null },
                ...(c.clearedBy ? [{ label: 'Review cleared by', value: c.clearedBy }] : []),
                ...(c.needsPasskey ? [{ label: 'Customer told', value: c.customerTold ? 'Yes, with a link to stop it' : 'Not yet' }, { label: 'Desk signatures', value: c.signed.length ? c.signed.join(' and ') : 'None yet' }] : []),
                { label: 'Notes', value: c.notes },
              ]}
            />
          </DrawerSection>
          <DrawerSection title="Person">
            <KeyValues
              rows={[
                { label: 'Email', value: c.email },
                { label: 'Registered phone', value: c.phone, hint: c.user.phoneVerifiedAt ? 'SMS verified' : 'Not verified by SMS' },
                { label: 'Customer', value: <Link href={`/customers/${c.user.uid}`} className="text-brand-ink hover:underline">{c.user.handle ? `@${c.user.handle}` : shortId(c.user.uid)}</Link> },
                { label: 'Joined', value: <Time iso={c.user.joinedAt} /> },
              ]}
            />
          </DrawerSection>
          <DrawerSection title="Recent payments on NEAR">
            {c.chainActivity.length === 0 ? (
              <p className="text-sm text-muted">None recorded.</p>
            ) : (
              <ul className="divide-y divide-hairline text-sm">
                {c.chainActivity.map((a, i) => (
                  <li key={i} className="flex items-center justify-between gap-3 py-2">
                    <span className="min-w-0 truncate text-ink-3">
                      {a.direction === 'in' ? 'Received from' : 'Sent to'} <span className="font-mono text-[12px]">{shortId(a.counterparty, 14, 6)}</span>
                    </span>
                    <span className="flex items-center gap-3">
                      <Amount value={a.amount} currency="USDC" />
                      <Time iso={a.at} short className="text-xs text-muted" />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </DrawerSection>
          <DrawerSection title="Audit trail">
            {c.trail.length === 0 ? (
              <p className="text-sm text-muted">No entries.</p>
            ) : (
              <ul className="divide-y divide-hairline text-sm">
                {c.trail.map((t, i) => (
                  <li key={i} className="flex justify-between gap-3 py-2">
                    <span>
                      <span className="font-mono text-[12.5px] text-ink-2">{t.action}</span> <span className="text-muted">· {t.actor.replace(/^staff:/, '')}</span>
                    </span>
                    <Time iso={t.at} short className="text-xs text-muted" />
                  </li>
                ))}
              </ul>
            )}
          </DrawerSection>
            </div>
          </details>
        </div>
      )}
    </>
  );
}

function Notice({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <section className="statement p-6 sm:p-7">
      <h2 className="text-xl font-semibold tracking-[-0.02em]">{title}</h2>
      {children && <p className="mt-1 text-white/85">{children}</p>}
    </section>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="break-words">{children}</dd>
    </div>
  );
}

function DrawerSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1 text-md font-semibold text-ink">{title}</h3>
      {children}
    </section>
  );
}

const INCIDENT_STAGE: Record<Incident['status'], [string, 'critical' | 'caution' | 'info' | 'positive']> = {
  OPEN: ['Unacknowledged', 'critical'],
  ACKNOWLEDGED: ['Acknowledged', 'caution'],
  INVESTIGATING: ['Investigating', 'info'],
  RESOLVED: ['Resolved', 'positive'],
};

function Incidents({ res }: { res: ReturnType<typeof useResource<{ observedAt: string; rows: Incident[] }>> }) {
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { can } = useSession();
  const [declaringState, setDeclaring] = useState(false);
  const [showResolved, setShowResolved] = useState(false);
  const resolved = useResource<{ observedAt: string; rows: Incident[] }>(showResolved ? '/v1/ops/incidents?status=RESOLVED' : null);
  const open = sp.get('incident');
  const declaring = declaringState || (sp.get('declare') === '1' && can('incidents.manage'));
  const setOpen = (id: string | null) => {
    const n = new URLSearchParams(sp.toString());
    if (id) n.set('incident', id);
    else n.delete('incident');
    n.delete('declare');
    n.delete('resource');
    router.replace(`${pathname}?${n.toString()}`, { scroll: false });
  };
  const columns: Column<Incident>[] = [
    { key: 'sev', header: 'Severity', width: '100px', cell: (r) => <Status tone={SEVERITY[r.severity]!.tone}>{SEVERITY[r.severity]!.label}</Status>, sort: (r) => SEVERITY[r.severity]!.rank },
    { key: 'title', header: 'Incident', cell: (r) => <div className="min-w-0"><div className="font-medium text-ink">{r.title}</div><div className="max-w-[420px] truncate text-xs text-muted">{r.summary}</div></div> },
    { key: 'stage', header: 'Stage', cell: (r) => <Status tone={INCIDENT_STAGE[r.status][1]}>{INCIDENT_STAGE[r.status][0]}</Status> },
    { key: 'owner', header: 'Owner', cell: (r) => r.owner ?? <span className="font-medium text-critical">Unowned</span> },
    { key: 'age', header: 'Open for', align: 'right', cell: (r) => <span className="tnum text-ink-3">{r.resolvedAt ? `Closed after ${age(r.createdAt, Date.parse(r.resolvedAt))}` : age(r.createdAt)}</span>, sort: (r) => r.createdAt },
  ];
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <span />
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" onClick={() => setShowResolved((s) => !s)}>
            {showResolved ? 'Hide resolved' : 'Show resolved'}
          </Button>
          {can('incidents.manage') && (
            <Button size="sm" variant="primary" icon={<IconPlus size={14} />} onClick={() => setDeclaring(true)}>
              Declare incident
            </Button>
          )}
        </div>
      </div>
      <DataTable caption="Incidents" columns={columns} rows={res.data ? [...res.data.rows, ...(showResolved ? (resolved.data?.rows ?? []) : [])] : null} rowKey={(r) => r.id} onRowClick={(r) => setOpen(r.id)} selectedKey={open} loading={res.loading} error={res.error} onRetry={res.refresh} empty={<Empty title="No open incidents" />} />
      {declaring && <DeclareDialog onClose={() => { setDeclaring(false); setOpen(null); }} onDone={(id) => { setDeclaring(false); res.refresh(); setOpen(id); }} resource={sp.get('resource')} />}
      {open && <IncidentDrawer id={open} onClose={() => setOpen(null)} onChanged={() => { res.refresh(); resolved.refresh(); }} />}
    </>
  );
}

function DeclareDialog({ onClose, onDone, resource }: { onClose: () => void; onDone: (id: string) => void; resource: string | null }) {
  const { overview } = useSession();
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState(resource ? `Affected record ${resource}. ` : '');
  const [severity, setSeverity] = useState('HIGH');
  const [signal, setSignal] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleErr = title.trim().length < 4 ? 'Give the incident a short title.' : null;
  const summaryErr = summary.trim().length < 8 ? 'Describe the impact in at least 8 characters.' : null;
  const submit = async () => {
    setTouched(true);
    if (titleErr || summaryErr) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<Incident>('/v1/ops/incidents', { method: 'POST', body: { title: title.trim(), summary: summary.trim(), severity, signalKey: signal || null, resources: resource ? [resource] : [] } });
      toast({ tone: 'positive', title: 'Incident declared', body: 'It is unowned until someone acknowledges it.' });
      onDone(r.id);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The request failed.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} title="Declare incident" description="Nobody is alerted automatically" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} onClick={submit}>Declare incident</Button></>}>
      <div className="space-y-4">
        <Field label="Title" required htmlFor="inc-title" error={touched ? titleErr : null}>
          <TextInput id="inc-title" data-autofocus value={title} onChange={(e) => setTitle(e.target.value)} maxLength={140} invalid={touched && !!titleErr} placeholder="e.g. Withdrawals to Base not completing" />
        </Field>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Severity" required htmlFor="inc-sev">
            <Select id="inc-sev" label="Severity" value={severity} onChange={setSeverity} className="w-full" options={['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].map((s) => ({ value: s, label: SEVERITY[s]!.label }))} />
          </Field>
          <Field label="Linked signal" htmlFor="inc-signal" description="Must recover before you close this">
            <Select id="inc-signal" label="Linked signal" value={signal} onChange={setSignal} className="w-full" options={[{ value: '', label: 'None' }, ...((overview as Overview | null)?.signals ?? []).map((s) => ({ value: s.key, label: `${s.label} · ${HEALTH[s.state].label}` }))]} />
          </Field>
        </div>
        <Field label="Impact and what is known" required htmlFor="inc-summary" error={touched ? summaryErr : null}>
          <TextArea id="inc-summary" value={summary} onChange={(e) => setSummary(e.target.value)} maxLength={2000} invalid={touched && !!summaryErr} />
        </Field>
        {error && <p className="text-sm text-critical" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}

function IncidentDrawer({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const res = useResource<IncidentDetail>(`/v1/ops/incidents/${id}`);
  const { can } = useSession();
  const toast = useToast();
  const [mode, setMode] = useState<'note' | 'resolve' | 'investigate' | null>(null);
  const [body, setBody] = useState('');
  const [evidence, setEvidence] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const i = res.data;
  const act = async (action: 'acknowledge' | 'investigate' | 'note' | 'resolve') => {
    if (!i) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/ops/incidents/${id}/${action}`, { method: 'POST', body: { version: i.updatedAt, body: action === 'acknowledge' ? 'Acknowledged and taking ownership' : body.trim(), evidence: evidence.trim() || undefined } });
      toast({ tone: 'positive', title: action === 'acknowledge' ? 'You own this incident' : action === 'resolve' ? 'Incident resolved' : action === 'investigate' ? 'Investigation started' : 'Note added' });
      setMode(null);
      setBody('');
      setEvidence('');
      res.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The request failed.');
    } finally {
      setBusy(false);
    }
  };
  const manage = can('incidents.manage') && i && i.status !== 'RESOLVED';
  const valid = body.trim().length >= 3 && (mode !== 'resolve' || evidence.trim().length >= 3);
  return (
    <Drawer
      open
      onClose={onClose}
      width={600}
      title={i?.title ?? 'Incident'}
      subtitle={i ? <span className="flex flex-wrap items-center gap-2"><Status tone={SEVERITY[i.severity]!.tone}>{SEVERITY[i.severity]!.label}</Status> · <Status tone={INCIDENT_STAGE[i.status][1]}>{INCIDENT_STAGE[i.status][0]}</Status> · open {age(i.createdAt, i.resolvedAt ? Date.parse(i.resolvedAt) : undefined)}</span> : undefined}
      footer={
        manage ? (
          mode ? (
            <>
              <Button onClick={() => setMode(null)}>Cancel</Button>
              <Button variant="primary" busy={busy} disabled={!valid} onClick={() => act(mode)}>
                {mode === 'resolve' ? 'Resolve incident' : mode === 'investigate' ? 'Start investigation' : 'Add note'}
              </Button>
            </>
          ) : (
            <>
              <Button onClick={() => setMode('note')}>Add note</Button>
              {i.status === 'OPEN' && (
                <Button variant="primary" busy={busy} onClick={() => act('acknowledge')}>
                  Acknowledge and own
                </Button>
              )}
              {i.status === 'ACKNOWLEDGED' && <Button variant="primary" onClick={() => setMode('investigate')}>Start investigation</Button>}
              {(i.status === 'ACKNOWLEDGED' || i.status === 'INVESTIGATING') && <Button variant={i.status === 'INVESTIGATING' ? 'primary' : 'secondary'} onClick={() => setMode('resolve')}>Resolve</Button>}
            </>
          )
        ) : undefined
      }
    >
      {!i ? (
        res.error ? <LoadError error={res.error} onRetry={res.refresh} /> : <Skeleton className="h-64 w-full" />
      ) : (
        <div className="space-y-6">
          {mode && (
            <section className="space-y-3 border-b border-line pb-6">
              <Field label={mode === 'resolve' ? 'Decision' : mode === 'investigate' ? 'Investigation plan' : 'Note'} required htmlFor="inc-body" description={mode === 'resolve' ? 'Why it is over' : undefined}>
                <TextArea id="inc-body" data-autofocus value={body} onChange={(e) => setBody(e.target.value)} maxLength={2000} />
              </Field>
              {(mode === 'resolve' || mode === 'note') && (
                <Field label="Evidence" required={mode === 'resolve'} htmlFor="inc-evidence" description="A reference others can check: transaction hash, reconciliation run time, provider ticket.">
                  <TextInput id="inc-evidence" value={evidence} onChange={(e) => setEvidence(e.target.value)} maxLength={500} />
                </Field>
              )}
            </section>
          )}
          {error && <p className="text-sm text-critical" role="alert">{error}</p>}
          {i.status === 'OPEN' && <Banner tone="critical" title="Nobody owns this incident">Acknowledge it to take it.</Banner>}
          <DrawerSection title="Summary">
            <p className="text-sm text-ink-2">{i.summary}</p>
          </DrawerSection>
          <DrawerSection title="Details">
            <KeyValues
              rows={[
                { label: 'Owner', value: i.owner ?? <span className="font-medium text-critical">Unowned</span> },
                { label: 'Declared by', value: <>{i.declaredBy}, <Time iso={i.createdAt} short /></> },
                { label: 'Linked signal', value: i.signalKey },
                { label: 'Affected records', value: i.resources.length ? i.resources.map((r) => r.startsWith('customer:') ? <Link key={r} href={`/customers/${encodeURIComponent(r.slice(9))}`} className="block font-medium text-brand-ink hover:underline">Open customer</Link> : <div key={r} className="font-mono text-[12.5px]">{r}</div>) : null },
                ...(i.resolvedAt ? [{ label: 'Resolved', value: <>{i.resolvedBy}, <Time iso={i.resolvedAt} short /></>, hint: i.resolution ?? undefined }] : []),
              ]}
            />
          </DrawerSection>
          <DrawerSection title="Timeline">
            <ol className="divide-y divide-hairline">
              {i.events.map((e) => (
                <li key={e.id} className="py-2.5">
                  <div className="flex items-baseline justify-between gap-3 text-sm">
                    <span className={cx('font-medium', e.kind === 'RESOLVED' ? 'text-positive' : 'text-ink')}>{statusLabel(e.kind)}</span>
                    <Time iso={e.at} short className="text-xs text-muted" />
                  </div>
                  <div className="text-xs text-muted">{e.actor}</div>
                  <p className="mt-1 text-sm whitespace-pre-wrap text-ink-3">{e.body}</p>
                  {e.evidence && <div className="mt-1 font-mono text-[12px] break-all text-ink-3">Evidence: {e.evidence}</div>}
                </li>
              ))}
            </ol>
          </DrawerSection>
        </div>
      )}
    </Drawer>
  );
}
