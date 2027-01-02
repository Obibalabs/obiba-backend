'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Amount, Banner, Button, cx, ExternalLink, Freshness, Health, LoadError, NotConfigured, PageHeader, Panel, Section, Skeleton, Status, Time } from '@/components/ui';
import { useSession } from '@/components/shell';
import { useResource } from '@/lib/api';
import { formatUnits } from '@/lib/format';
import { explorerAccount, RECON } from '@/lib/labels';
import { ago } from '@/lib/time';
import { SecurityActionDialog } from '@/features/security-actions';
import type { SecurityView, TreasuryView } from '@/lib/types';

function Line({ label, hint, value, strong, muted }: { label: string; hint?: string; value: React.ReactNode; strong?: boolean; muted?: boolean }) {
  return (
    <div className="grid grid-cols-[1fr_auto] items-baseline gap-6 border-b border-hairline py-2.5 last:border-b-0">
      <div>
        <div className={cx('text-sm', strong ? 'font-semibold text-ink' : muted ? 'text-muted' : 'text-ink-2')}>{label}</div>
        {hint && <div className="text-xs text-muted">{hint}</div>}
      </div>
      <div className={cx('text-right', strong && 'font-semibold')}>{value}</div>
    </div>
  );
}

function Businesses() {
  const { can } = useSession();
  const res = useResource<SecurityView>('/v1/ops/security');
  const [target, setTarget] = useState<{ id: string; name: string } | null>(null);
  const rows = res.data?.businesses ?? [];
  if (!rows.length) return null;
  return (
    <Section title="Business Treasuries">
      <Panel className="divide-y divide-hairline">
        {rows.map((b) => (
          <div key={b.id} className="flex items-center justify-between gap-4 py-3">
            <span className="text-sm font-medium text-ink">{b.name}</span>
            {can('accounts.restrict') && <Button variant="danger" onClick={() => setTarget(b)}>Freeze</Button>}
          </div>
        ))}
      </Panel>
      {target && (
        <SecurityActionDialog
          open
          onClose={() => setTarget(null)}
          path={`/v1/businesses/${encodeURIComponent(target.id)}/freeze`}
          title="Freeze business"
          target={target.name}
          effects={['No payroll can be approved or started for up to 3 days.', 'It can be done once a week for each business.', 'The money stays in the business Treasury.']}
          onDone={res.refresh}
        />
      )}
    </Section>
  );
}

export default function TreasuryPage() {
  const res = useResource<TreasuryView>('/v1/ops/treasury');
  const { session } = useSession();
  const t = res.data;
  return (
    <>
      <PageHeader title="Treasury" actions={<Freshness observedAt={t?.observedAt} refreshing={res.refreshing} onRefresh={res.refresh} />} />
      {res.error && !t && <LoadError error={res.error} onRetry={res.refresh} />}
      {!t ? (
        <Skeleton className="h-96 w-full" />
      ) : (
        <>
          {t.assets.map((a) => {
            const reserved = a.reserved.amount;
            const inTransit = a.inTransit.reduce((s, x) => s + BigInt(x.amount), 0n).toString();
            const obiba = (BigInt(a.obibaControlled.treasury) + BigInt(a.obibaControlled.clearing)).toString();
            return (
              <Section key={a.currency} title={`${a.currency} on ${a.network}`} description={a.verifiedAt ? <>Last checked {ago(a.verifiedAt)}</> : undefined}>
                {a.verification !== 'VERIFIED' && (
                  <Banner tone={a.verification === 'MISMATCHED' ? 'critical' : 'caution'} className="mb-4">
                    {a.verification === 'MISMATCHED' ? 'Ledger and chain disagree. Approvals are blocked.' : 'Balances not checked recently. Approvals are blocked.'}{' '}
                    <Link href="/ledger?tab=reconciliation" className="font-medium underline">Check</Link>
                  </Banner>
                )}
                <div className="grid gap-6 lg:grid-cols-2">
                  <Panel>
                    <h3 className="pt-5 pb-1 text-md font-semibold">Obiba money</h3>
                    <Line label="Treasury" value={<Amount value={a.obibaControlled.treasury} currency={a.currency} />} />
                    <Line label="Payment clearing" value={<Amount value={a.obibaControlled.clearing} currency={a.currency} />} />
                    <Line label="Total" value={<Amount value={obiba} currency={a.currency} size="base" />} strong />
                  </Panel>
                  <Panel>
                    <h3 className="pt-5 pb-1 text-md font-semibold">Customer money</h3>
                    <Line label="In accounts" hint={`${a.customerControlled.accounts} accounts`} value={<Amount value={a.customerControlled.posted} currency={a.currency} />} />
                    <Line label="Reserved" hint={`${a.reserved.n} active holds`} value={<Amount value={reserved} currency={a.currency} />} />
                    <Line label="In transit" hint={a.inTransit.map((x) => `${x.count} ${x.kind}${x.count === 1 ? '' : 's'}`).join(' · ')} value={<Amount value={inTransit} currency={a.currency} />} />
                    <Line label="Available" value={<Amount value={(BigInt(a.customerControlled.posted) - BigInt(reserved)).toString()} currency={a.currency} size="base" />} strong />
                  </Panel>
                </div>
              </Section>
            );
          })}

          <Section title="Operating accounts">
            {!t.operatingAccountsConfigured ? (
              <NotConfigured title="Gas and treasury accounts" />
            ) : (
              <Panel className="overflow-x-auto">
                <table className="w-full min-w-[720px] text-left">
                  <thead>
                    <tr className="border-b border-line text-sm text-muted">
                      <th className="h-9 font-medium">Account</th>
                      <th className="h-9 px-4 text-right font-medium">Balance</th>
                      <th className="h-9 px-4 text-right font-medium">Threshold</th>
                      <th className="h-9 px-4 font-medium">State</th>
                      <th className="h-9 text-right font-medium">Observed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {t.operatingAccounts.map((o) => (
                      <tr key={o.account} className="border-b border-hairline last:border-b-0">
                        <td className="py-3">
                          <div className="text-sm font-medium text-ink">{o.label}</div>
                          <ExternalLink href={explorerAccount(session.network, o.account)} className="font-mono text-[12px]">{o.account}</ExternalLink>
                        </td>
                        <td className="tnum px-4 py-3 text-right text-sm">{o.amount === null ? <span className="text-subtle">Not observed</span> : `${formatUnits(o.amount, 24, { maxFraction: 4 })} NEAR`}</td>
                        <td className="tnum px-4 py-3 text-right text-sm text-ink-3">{formatUnits(o.threshold, 24, { maxFraction: 2 })} NEAR</td>
                        <td className="px-4 py-3">
                          <Health state={o.state} />
                          {o.state === 'CRITICAL' && <div className="text-xs text-muted">Below funding threshold</div>}
                        </td>
                        <td className="py-3 text-right text-sm text-muted">{o.observedAt ? <Time iso={o.observedAt} relative /> : 'Never'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Panel>
            )}
          </Section>

          <Businesses />
        </>
      )}
    </>
  );
}
