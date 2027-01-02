'use client';

import { Freshness, Health, LoadError, PageHeader, Panel, Section, Skeleton, Time } from '@/components/ui';
import { DataTable, type Column } from '@/components/table';
import { useResource } from '@/lib/api';
import { formatCount, shortId } from '@/lib/format';
import type { ProvidersView } from '@/lib/types';

type Asset = ProvidersView['assets'][number];

const assetCols: Column<Asset>[] = [
  { key: 'token', header: 'Token contract', cell: (a) => <span className="font-mono text-[12.5px] text-ink-2" title={a.token}>{shortId(a.token, 18, 8)}</span> },
  { key: 'cur', header: 'Accounting unit', cell: (a) => a.currency },
  { key: 'dec', header: 'Decimals', align: 'right', cell: (a) => <span className="tnum">{a.decimals}</span> },
  { key: 'net', header: 'Network', cell: (a) => a.network },
  { key: 'events', header: 'Transfers observed', align: 'right', cell: (a) => <span className="tnum">{formatCount(a.events)}</span>, sort: (a) => a.events },
  { key: 'last', header: 'Last observed', cell: (a) => <Time iso={a.lastObserved} relative className="text-ink-3" /> },
];

export default function ProvidersPage() {
  const res = useResource<ProvidersView>('/v1/ops/providers');
  const p = res.data;
  return (
    <>
      <PageHeader title="Providers" actions={<Freshness observedAt={p?.observedAt} refreshing={res.refreshing} onRefresh={res.refresh} />} />
      {res.error && !p && <LoadError error={res.error} onRetry={res.refresh} />}
      {!p ? (
        <Skeleton className="h-96 w-full" />
      ) : (
        <>
          <div className="mb-9 grid items-start gap-5 lg:grid-cols-2">
            {p.providers.map((x) => (
              <Panel key={x.key} className="pt-5 pb-3">
                <div className="flex items-baseline justify-between gap-4">
                  <h2 className="text-md font-semibold">{x.name}</h2>
                  <Health state={x.state} />
                </div>
                <dl className="mt-2">
                  {[...x.metrics, { label: 'Owner', value: x.owner }].map((m) => (
                    <div key={m.label} className="flex justify-between gap-4 border-b border-hairline py-2 text-sm last:border-b-0">
                      <dt className="shrink-0 text-muted">{m.label}</dt>
                      <dd className="tnum text-right">{m.value}</dd>
                    </div>
                  ))}
                </dl>
              </Panel>
            ))}
          </div>
          <Section title="Assets">
            <DataTable caption="Assets" columns={assetCols} rows={p.assets} rowKey={(a) => a.token} minWidth={720} />
          </Section>
        </>
      )}
    </>
  );
}
