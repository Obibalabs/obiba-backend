'use client';

import { useState } from 'react';
import { Dialog, useToast } from '@/components/overlay';
import { Button, Field, Panel, Status, TextArea, Time } from '@/components/ui';
import { api, ApiError, useResource } from '@/lib/api';
import type { SecurityActionRow } from '@/lib/types';

const KIND: Record<SecurityActionRow['kind'], string> = { FREEZE_ACCOUNT: 'Freeze on chain', STOP_CHANGES: 'Stop pending changes', FREEZE_BUSINESS: 'Freeze business' };
const STATE = { REQUESTED: ['caution', 'Waiting for the guardian'], SIGNED: ['caution', 'Being sent'], DONE: ['positive', 'On chain'], FAILED: ['critical', 'Not applied'] } as const;
const WHY: Record<string, string> = {
  change_waiting: 'Nothing was waiting to be stopped.',
  guardian_on_chain: 'This account no longer uses the Obiba guardian.',
  chain_readable: 'The account could not be read on chain.',
  within_hourly_cap: 'Too many security actions in the last hour.',
  guardian_unavailable: 'The guardian did not answer.',
};

export function actionProblem(note: string | null): string {
  return (note && WHY[note]) ?? 'The guardian or the contract refused it.';
}

export function SecurityActionList({ rows, showTarget = false }: { rows: SecurityActionRow[]; showTarget?: boolean }) {
  return (
    <ul className="divide-y divide-hairline">
      {rows.map((r) => (
        <li key={r.id} className="py-3 text-sm">
          <div className="flex items-baseline justify-between gap-4">
            <span className="font-medium text-ink-2">{KIND[r.kind]}</span>
            <Status tone={STATE[r.state][0]}>{STATE[r.state][1]}</Status>
          </div>
          {showTarget && <div className="truncate font-mono text-[12px] text-ink-3">{r.target}</div>}
          <div className="text-xs text-muted">
            {r.reason} · {r.requestedBy} · <Time iso={r.at} relative />
          </div>
          {r.state === 'FAILED' && <div className="text-xs text-critical">{actionProblem(r.note)}</div>}
          {r.state === 'DONE' && r.until && <div className="text-xs text-muted">Ends <Time iso={r.until} /></div>}
        </li>
      ))}
    </ul>
  );
}

export function SecurityActions({ accountId }: { accountId: string }) {
  const res = useResource<SecurityActionRow[]>(`/v1/accounts/${encodeURIComponent(accountId)}/security`);
  if (!res.data?.length) return null;
  return (
    <Panel>
      <div className="pt-5 text-md font-semibold text-ink">Security actions</div>
      <SecurityActionList rows={res.data} />
    </Panel>
  );
}

export function SecurityActionDialog({ open, onClose, path, title, target, effects, onDone }: { open: boolean; onClose: () => void; path: string; title: string; target: string; effects: string[]; onDone: () => void }) {
  const toast = useToast();
  const [note, setNote] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noteErr = note.trim().length < 3 ? 'A reason is required.' : /[^\x20-\x7e]/.test(note) ? 'Use plain characters only.' : null;
  const submit = async () => {
    setTouched(true);
    if (noteErr) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ state: string; note: string | null }>(path, { method: 'POST', body: { note: note.trim() } });
      if (r.state !== 'SIGNED') {
        setError(actionProblem(r.note));
        return;
      }
      toast({ tone: 'positive', title: `${title}: sent`, body: 'The guardian signed it. It reaches the chain in a few seconds.' });
      setNote('');
      setTouched(false);
      onClose();
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The request failed.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      tone="critical"
      title={title}
      description={target}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger-solid" busy={busy} onClick={submit}>{title}</Button>
        </>
      }
    >
      <div className="mb-4 text-base text-ink-2">
        <div className="mb-1 font-medium text-ink-2">Effect</div>
        <ul className="list-disc space-y-1 pl-4">
          {effects.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      </div>
      <Field label="Reason" required htmlFor="security-note" error={touched ? noteErr : null} description="Recorded in the audit trail.">
        <TextArea id="security-note" data-autofocus value={note} onChange={(e) => setNote(e.target.value)} invalid={touched && !!noteErr} maxLength={300} />
      </Field>
      {error && <p className="mt-3 text-sm text-critical" role="alert">{error}</p>}
    </Dialog>
  );
}

