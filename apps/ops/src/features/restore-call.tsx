'use client';

import { useState, type ReactNode } from 'react';
import { Amount, Time, cx } from '@/components/ui';
import { dateOnly } from '@/lib/time';

export interface CallCase {
  status: string;
  displayName: string;
  phone: string | null;
  newPhone: string | null;
  createdAt: string;
  verifiedBy: string | null;
  verifiedAt: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  movesAt: string | null;
  customerTold: boolean;
  clearedBy: string | null;
  user: { joinedAt: string };
  otherCases: { status: string; createdAt: string }[];
  recoveries: { status: string; createdAt: string }[];
  chainActivity: { direction: string; counterparty: string; amount: string; at: string }[];
}

const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;
const spoken = (phone: string) => phone.replace(/^(\+233)(\d{2})(\d{3})(\d{4})$/, '$1 $2 $3 $4');
const DAY = 86_400_000;

const Card = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="sheet pt-5 pb-2">
    <h2 className="text-md font-semibold text-ink">{title}</h2>
    {children}
  </section>
);

export function CallCard({ c }: { c: CallCase }) {
  const moved = c.newPhone && c.newPhone !== c.phone;
  const main = c.phone ?? c.newPhone;
  return (
    <section className="statement p-6 sm:p-7">
      <p className="text-white/80">{c.phone ? 'Saved number' : 'New number'}</p>
      {main && <a href={`tel:${main}`} className="tnum mt-1 inline-block text-2xl font-semibold tracking-[-0.02em] hover:underline sm:text-3xl">{spoken(main)}</a>}
      {moved && c.phone && (
        <p className="mt-5 border-t border-white/20 pt-4 text-white/80">
          New number <a href={`tel:${c.newPhone!}`} className="tnum ml-2 font-semibold text-white hover:underline">{spoken(c.newPhone!)}</a>
        </p>
      )}
      <p className="mt-4 font-semibold">Stranger answers? Press Something is wrong.</p>
    </section>
  );
}

function Ask({ say, children }: { say: string; children: ReactNode }) {
  return (
    <li className="grid gap-x-8 gap-y-1 border-b border-hairline py-4 last:border-b-0 sm:grid-cols-2">
      <p className="font-medium text-ink">{say}</p>
      <div className="text-muted">{children}</div>
    </li>
  );
}

function Payments({ c }: { c: CallCase }) {
  if (!c.chainActivity.length) return <p>No payments. Ask when they joined: <span className="font-medium text-ink">{dateOnly(c.user.joinedAt)}</span></p>;
  return (
    <ul>
      {c.chainActivity.slice(0, 3).map((a, i) => (
        <li key={i} className="flex justify-between gap-3">
          <span className="min-w-0 truncate text-ink">{a.direction === 'in' ? 'Got' : 'Sent'} <Amount value={a.amount} currency="USDC" size="base" /></span>
          <Time iso={a.at} short />
        </li>
      ))}
      <li>Do not read these out</li>
    </ul>
  );
}

export function CallSheet({ c }: { c: CallCase }) {
  return (
    <>
      <CallCard c={c} />
      <Card title="Ask on video">
        <ol className="mt-1">
          <Ask say="Show your Ghana Card next to your face"><p>Same face, name <span className="font-medium text-ink">{c.displayName}</span></p><p>Do not save a picture</p></Ask>
          <Ask say="What was your last payment?"><Payments c={c} /></Ask>
          <Ask say="Read me the code on your new phone">You type it next</Ask>
        </ol>
      </Card>
    </>
  );
}

export function SecondLook({ c }: { c: CallCase }) {
  const [opened] = useState(() => Date.now());
  const recent = [...c.otherCases, ...c.recoveries].filter((x) => opened - Date.parse(x.createdAt) < 30 * DAY).length;
  const rows: [string, string, boolean][] = [
    ['Phone number', c.newPhone && c.newPhone !== c.phone ? 'Changed' : 'Same', !!c.newPhone && c.newPhone !== c.phone],
    ['Account age', opened - Date.parse(c.user.joinedAt) < 30 * DAY ? 'Under a month' : `Since ${dateOnly(c.user.joinedAt)}`, opened - Date.parse(c.user.joinedAt) < 30 * DAY],
    ['Other requests this month', recent ? String(recent) : 'None', recent > 0],
    ...(c.clearedBy ? [['Review cleared by', c.clearedBy, true] as [string, string, boolean]] : []),
  ];
  return (
    <div className="space-y-5">
      <section className="statement p-6 sm:p-7">
        <p className="text-white/80">Checked by support</p>
        <p className="mt-1 text-xl font-semibold tracking-[-0.02em]">{c.verifiedBy}</p>
        <p className="mt-5 border-t border-white/20 pt-4 text-white/80">Face, Ghana Card and code matched, <Time iso={c.verifiedAt} short /></p>
      </section>
      <Card title="Before you approve">
        <dl className="mt-1">
          {rows.map(([label, value, odd]) => (
            <div key={label} className="flex justify-between gap-4 border-b border-hairline py-3.5 last:border-b-0">
              <dt className="text-muted">{label}</dt>
              <dd className={cx('text-right font-medium', odd ? 'text-caution' : 'text-ink')}>{value}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </div>
  );
}

export function Progress({ c }: { c: CallCase }) {
  if (['REJECTED', 'CANCELLED'].includes(c.status)) return null;
  const rows: [string, ReactNode, boolean][] = [
    ['Asked for help', <Time key="a" iso={c.createdAt} short />, true],
    [c.verifiedAt ? 'Support called' : 'Support calls', c.verifiedAt ? <>{c.verifiedBy}, <Time iso={c.verifiedAt} short /></> : null, !!c.verifiedAt],
    [c.approvedAt ? 'Security agreed' : 'Security decides', c.approvedAt ? <>{c.approvedBy}, <Time iso={c.approvedAt} short /></> : null, !!c.approvedAt],
    ['Account moves', c.movesAt ? <Time iso={c.movesAt} short /> : '12 hours later', false],
  ];
  const next = c.status === 'ESCALATED' ? -1 : rows.findIndex(([, , past]) => !past);
  return (
    <ol className="mt-1">
      {rows.map(([label, value, past], i) => (
        <li key={label} className="border-b border-hairline py-3 last:border-b-0">
          <div className={cx('text-base', i === next ? 'font-semibold text-ink' : past ? 'text-ink' : 'text-subtle')}>{label}</div>
          {(value || i === next) && <div className="text-sm text-muted">{value ?? 'Next'}</div>}
        </li>
      ))}
    </ol>
  );
}
