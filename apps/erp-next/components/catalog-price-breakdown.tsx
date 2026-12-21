'use client';

import { useEffect, useState } from 'react';
import { commercialRequest } from '@/lib/commercial-workspace';
import { catalogBreakdown, type SavedCatalogPolicy } from '@/lib/catalog-breakdown';
import type { CatalogItem } from '@/lib/service-catalog';
import { money } from './commercial/accounting-model';
import s from './catalog-price-breakdown.module.css';

const percent = (bps: number) => (bps / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%';
type Breakdown = ReturnType<typeof catalogBreakdown>;
type Status = 'loading' | 'missing' | 'error' | Breakdown;

export function CatalogPriceBreakdown({ item, uid }: { item: CatalogItem; uid: string }) {
  const [state, setState] = useState<Status>('loading');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setState('loading');
    commercialRequest<{ policy: SavedCatalogPolicy | null }>('get_allocation_policy', { catalogItemId: item.id }, undefined, uid)
      .then(({ policy }) => {
        if (active) setState(policy === null ? 'missing' : catalogBreakdown(item, policy));
      })
      .catch(() => { if (active) setState('error'); });
    return () => { active = false; };
  }, [item, uid, attempt]);

  return <section className={s.card} aria-label="Price breakdown" aria-live="polite">
    <header><h3>Price breakdown</h3>
      {typeof state === 'object' && state.amounts && <span>Per unit · Before discounts</span>}
    </header>
    {state === 'loading' && <p role="status">Loading allocation…</p>}
    {state === 'missing' && <p>No allocation rule saved for this item.</p>}
    {state === 'error' && <p role="alert">Could not verify the saved allocation.{' '}
      <button type="button" onClick={() => retry(previous => previous + 1)}>Retry</button></p>}
    {typeof state === 'object' && <Distribution {...state} />}
  </section>;
}

function Distribution({ rows, amounts, targetBps, mode }: Breakdown) {
  const shortfall = amounts && amounts.available < 0;
  return <>
    {amounts && amounts.price > 0 && !shortfall && <div className={s.bar} aria-hidden="true">
      {rows.map(row => !!row.cents && <span key={row.id} data-fund={row.id} style={{ flex: row.cents }} />)}
    </div>}
    <dl className={s.rows}>
      {rows.map(row => <div key={row.id} data-fund={row.id}>
        <dt><i aria-hidden="true" />{row.label}</dt>
        <dd>{row.bps === null ? '—' : percent(row.bps)}</dd>
        <dd>{row.cents === null ? '—' : money(row.cents)}</dd>
      </div>)}
    </dl>
    {!amounts && <p>{mode === 'tiered_btu' ? 'Amounts depend on the selected BTU rate.' :
      'Amounts depend on the final selling price.'}</p>}
    {shortfall && <p className={s.warning}>The price does not cover costs and reserves.</p>}
    {targetBps !== null && <p>Operations target {percent(targetBps)}
      {amounts?.difference != null && (amounts.difference === 0 ? ' · On target' :
        <span className={amounts.difference < 0 ? s.warning : undefined}>
          {' · ' + money(Math.abs(amounts.difference)) + (amounts.difference < 0 ? ' below target' : ' above target')}
        </span>)}</p>}
  </>;
}
