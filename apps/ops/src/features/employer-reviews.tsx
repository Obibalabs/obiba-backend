'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Drawer, useToast } from '@/components/overlay';
import { useSession } from '@/components/shell';
import { DataTable, type Column } from '@/components/table';
import { Banner, Button, Copyable, Empty, Field, KeyValues, Status, TextArea, Time } from '@/components/ui';
import { api, ApiError, type useResource } from '@/lib/api';
import type { Employer } from '@/lib/types';

function Decision({ e }: { e: Employer }) {
  if (e.verified) return <Status tone="positive">Confirmed</Status>;
  if (e.decision === 'VERIFIED') return <Status tone="caution">Name changed, confirm again</Status>;
  if (e.decision === 'WITHDRAWN') return <Status tone="neutral">Withdrawn</Status>;
  return <Status tone="caution">Needs review</Status>;
}

export function EmployerReviews({ res }: { res: ReturnType<typeof useResource<Employer[]>> }) {
  const [open, setOpen] = useState<string | null>(null);
  const selected = res.data?.find((e) => e.businessId === open) ?? null;
  const columns: Column<Employer>[] = [
    { key: 'name', header: 'Business', cell: (e) => <div><div className="font-medium text-ink">{e.name}</div><div className="text-[12px] text-muted">{e.legalName}</div></div>, sort: (e) => e.name },
    { key: 'state', header: 'Decision', cell: (e) => <Decision e={e} /> },
    { key: 'people', header: 'People paid', align: 'right', cell: (e) => <span className="tnum">{e.people}</span>, sort: (e) => e.people },
    { key: 'payments', header: 'Payments', align: 'right', cell: (e) => <span className="tnum">{e.payments}</span>, sort: (e) => e.payments },
    { key: 'last', header: 'Last paid', cell: (e) => (e.lastPaidAt ? <Time iso={e.lastPaidAt} short className="text-ink-3" /> : <span className="text-subtle">Never</span>), sort: (e) => e.lastPaidAt ?? '' },
  ];
  return (
    <>
      <DataTable
        caption="Employers"
        columns={columns}
        rows={res.data}
        rowKey={(e) => e.businessId}
        onRowClick={(e) => setOpen(e.businessId)}
        selectedKey={open}
        loading={res.loading}
        error={res.error}
        onRetry={res.refresh}
        empty={<Empty title="No business has run payroll yet">Businesses appear here after their first completed payroll payment.</Empty>}
      />
      <p className="mt-2 text-xs text-muted">Salary from a business counts towards income proofs only while the business is confirmed here.</p>
      {selected && <EmployerDrawer key={selected.businessId} e={selected} onClose={() => setOpen(null)} onChanged={res.refresh} />}
    </>
  );
}

function EmployerDrawer({ e, onClose, onChanged }: { e: Employer; onClose: () => void; onChanged: () => void }) {
  const { can } = useSession();
  const toast = useToast();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decide = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/employers/${e.businessId}`, { method: 'POST', body: { verified: !e.verified, note: text.trim() } });
      toast({ tone: 'positive', title: e.verified ? 'Confirmation withdrawn' : 'Employer confirmed' });
      onChanged();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The request failed.');
    } finally {
      setBusy(false);
    }
  };
  const allowed = can('employers.review');
  return (
    <Drawer
      open
      onClose={onClose}
      title={e.name}
      subtitle={<Decision e={e} />}
      footer={
        allowed ? (
          <Button variant={e.verified ? 'danger-solid' : 'primary'} busy={busy} disabled={text.trim().length < 8} onClick={decide}>
            {e.verified ? 'Withdraw confirmation' : 'Confirm employer'}
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-6">
        <KeyValues
          rows={[
            { label: 'Business', value: <Copyable value={e.businessId} /> },
            { label: 'Legal name', value: e.legalName },
            { label: 'Category', value: e.category },
            { label: 'City', value: e.city },
            { label: 'Support email', value: e.supportEmail },
            { label: 'Owner', value: <Link href={`/customers/${e.ownerUid}`} className="text-brand-ink hover:underline">{e.ownerName}</Link> },
            { label: 'Created', value: <Time iso={e.createdAt} /> },
            { label: 'People paid', value: e.people },
            { label: 'Completed payments', value: e.payments },
            { label: 'Last decision', value: e.decidedAt ? <><Time iso={e.decidedAt} /> by {e.decidedBy}</> : 'None', hint: e.note },
          ]}
        />
        {!allowed ? (
          <Banner tone="neutral" title="This decision needs the admin role">Your role can view employers, but not confirm them.</Banner>
        ) : (
          <Field label={e.verified ? 'Reason for withdrawing' : 'What you checked'} required htmlFor="employer-note" description={e.verified ? 'Every active proof that relies on this business stops working at once.' : 'Check that the business is registered, that it employs people, and that the owner controls it.'}>
            <TextArea id="employer-note" value={text} onChange={(x) => setText(x.target.value)} maxLength={300} />
          </Field>
        )}
        {error && <p className="text-sm text-critical" role="alert">{error}</p>}
      </div>
    </Drawer>
  );
}
