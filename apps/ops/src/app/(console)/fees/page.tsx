'use client';

import { useState } from 'react';
import { Dialog, useToast } from '@/components/overlay';
import { useSession } from '@/components/shell';
import { Button, Field, Freshness, LoadError, PageHeader, Panel, Section, Skeleton, Status, TextArea, TextInput, Time } from '@/components/ui';
import { api, ApiError, useResource } from '@/lib/api';
import { formatUnits } from '@/lib/format';
import type { FeesView } from '@/lib/types';

const KIND: Record<string, { title: string; body: string }> = {
  WITHDRAWAL: { title: 'Withdrawals', body: 'Money leaving Obiba to an outside address.' },
  BUSINESS_COLLECTION: { title: 'Business payments', body: 'Money a business collects through Obiba.' },
};
const STATE: Record<string, { label: string; tone: 'positive' | 'info' | 'muted' }> = {
  EARNED: { label: 'Earned', tone: 'positive' },
  PENDING: { label: 'On the way', tone: 'info' },
  VOID: { label: 'Not charged', tone: 'muted' },
};
const percent = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')}%`;
const isUsdc = (asset: string) => asset === 'USDC' || asset.endsWith('17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1');
const money = (units: string, asset: string) => (isUsdc(asset) ? `${formatUnits(units, 6, { maxFraction: 6 })} USDC` : `${units} units`);
const assetName = (asset: string) => (isUsdc(asset) ? 'USDC' : 'Earn shares');

export default function FeesPage() {
  const { can, session } = useSession();
  const toast = useToast();
  const res = useResource<FeesView>('/v1/ops/fees');
  const [editing, setEditing] = useState<FeesView['policies'][number] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const v = res.data;
  const waiting = v?.changes.filter((c) => c.state === 'PROPOSED') ?? [];

  async function decide(id: string, action: 'approve' | 'reject') {
    setBusy(id);
    try {
      await api(`/v1/ops/fees/changes/${id}/${action}`, { method: 'POST', body: {} });
      toast({ tone: 'positive', title: action === 'approve' ? 'Fee changed' : 'Change rejected' });
      res.refresh();
    } catch (e) {
      toast({ tone: 'critical', title: e instanceof ApiError ? e.message : 'The request failed.' });
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageHeader title="Fees" actions={<Freshness observedAt={v?.observedAt} refreshing={res.refreshing} onRefresh={res.refresh} />} />
      {res.error && !v && <LoadError error={res.error} onRetry={res.refresh} />}
      {!v ? (
        <Skeleton className="h-80 w-full" />
      ) : (
        <>
          <Section title="What Obiba charges">
            <Panel className="divide-y divide-hairline">
              {v.policies.map((p) => (
                <div key={p.kind} className="grid items-center gap-4 py-4 sm:grid-cols-[1fr_120px_auto]">
                  <div>
                    <div className="text-sm font-semibold text-ink">{KIND[p.kind]?.title ?? p.kind}</div>
                    <div className="text-sm text-muted">{KIND[p.kind]?.body}</div>
                  </div>
                  <div className="tnum text-xl font-semibold text-ink">{percent(p.bps)}</div>
                  {can('fees.manage') && <Button disabled={waiting.some((c) => c.kind === p.kind)} onClick={() => setEditing(p)}>Change</Button>}
                </div>
              ))}
              <div className="py-4 text-sm text-muted">Deposits, transfers between customers, payroll, Treasury funding and Earn are always free.</div>
            </Panel>
          </Section>

          {waiting.length > 0 && (
            <Section title="Waiting for approval">
              <Panel className="divide-y divide-hairline">
                {waiting.map((c) => {
                  const mine = c.proposedBy === session?.email?.toLowerCase();
                  return (
                    <div key={c.id} className="grid items-center gap-4 py-4 sm:grid-cols-[1fr_auto]">
                      <div>
                        <div className="text-sm font-semibold text-ink">{KIND[c.kind]?.title}: {percent(c.fromBps)} to {percent(c.toBps)}</div>
                        <div className="text-sm text-muted">{c.reason}</div>
                        <div className="text-xs text-muted">{c.proposedBy}, <Time iso={c.createdAt} /></div>
                      </div>
                      {can('fees.manage') && (
                        <div className="flex gap-2">
                          <Button busy={busy === c.id} onClick={() => void decide(c.id, 'reject')}>Reject</Button>
                          {mine ? <span className="self-center text-xs text-muted">Another admin must approve</span> : <Button variant="primary" busy={busy === c.id} onClick={() => void decide(c.id, 'approve')}>Approve</Button>}
                        </div>
                      )}
                    </div>
                  );
                })}
              </Panel>
            </Section>
          )}

          <Section title="Revenue">
            <Panel className="divide-y divide-hairline">
              {v.revenue.length === 0 && <div className="py-4 text-sm text-muted">No fees yet.</div>}
              {v.revenue.map((r) => (
                <div key={`${r.kind}${r.rail}${r.asset}${r.state}`} className="grid grid-cols-[1fr_auto_auto] items-baseline gap-6 py-3 text-sm">
                  <span className="text-ink-2">{KIND[r.kind]?.title} <span className="text-muted">{assetName(r.asset)}, {r.count}</span></span>
                  <Status tone={STATE[r.state]!.tone}>{STATE[r.state]!.label}</Status>
                  <span className="tnum font-semibold text-ink">{money(r.units, r.asset)}</span>
                </div>
              ))}
            </Panel>
          </Section>

          <Section title="Received against recorded">
            <Panel className="divide-y divide-hairline">
              {v.checks.length === 0 && <div className="py-4 text-sm text-muted">Nothing to compare yet.</div>}
              {v.checks.map((c) => (
                <div key={`${c.rail}${c.asset}${c.holder}`} className="grid grid-cols-[1fr_auto] items-baseline gap-6 py-3 text-sm">
                  <div>
                    <div className="text-ink-2">{c.holder}, {assetName(c.asset)}</div>
                    <div className="tnum text-xs text-muted">Received {money(c.collectedUnits, c.asset)}, recorded {money(c.recordedUnits, c.asset)}</div>
                  </div>
                  <Status tone={c.state === 'SHORT' ? 'critical' : c.state === 'OVER' ? 'caution' : 'positive'}>{c.state === 'SHORT' ? 'Fees missing' : c.state === 'OVER' ? 'More than recorded' : 'Matches'}</Status>
                </div>
              ))}
            </Panel>
          </Section>
        </>
      )}
      {editing && <ChangeFee policy={editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); res.refresh(); }} />}
    </>
  );
}

function ChangeFee({ policy, onClose, onDone }: { policy: FeesView['policies'][number]; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [value, setValue] = useState(String(policy.bps / 100));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bps = /^\d{1,2}(\.\d{1,2})?$/.test(value.trim()) ? Math.round(Number(value) * 100) : null;
  const problem = bps === null || bps > policy.maxBps ? `Enter a fee from 0% to ${percent(policy.maxBps)}.` : null;

  async function submit() {
    if (problem || reason.trim().length < 3) return setError(problem ?? 'A reason is required.');
    setBusy(true);
    setError(null);
    try {
      await api('/v1/ops/fees/changes', { method: 'POST', body: { kind: policy.kind, bps, reason: reason.trim() } });
      toast({ tone: 'positive', title: 'Sent for approval' });
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The request failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={onClose} title={`Change the fee on ${KIND[policy.kind]?.title.toLowerCase()}`} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} onClick={() => void submit()}>Send for approval</Button></>}>
      <div className="space-y-4">
        <Field label="Fee (%)" required htmlFor="fee-value" description="Another admin approves it before it applies. Payments already priced keep their fee.">
          <TextInput id="fee-value" inputMode="decimal" data-autofocus value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
        <Field label="Reason" required htmlFor="fee-reason">
          <TextArea id="fee-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
        </Field>
        {error && <p className="text-sm text-critical" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}
