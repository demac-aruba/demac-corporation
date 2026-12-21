'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { money } from '@/components/commercial/accounting-model';
import { loadAccountingReport } from '@/components/commercial/load-accounting-report';
import { arubaDateKey, arubaTimeKey } from '@/lib/aruba-date';
import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import type { UserRole } from '@/lib/domain';
import { listFirestoreCollection, queryFirestoreCollectionDateRange } from '@/lib/firebase/firestore-rest';
import { projectLiveSchedulingAppointments, type LiveVan } from '@/lib/live-scheduling';
import { isAuthenticatedRouteAllowed } from '@/lib/role-routing';
import { catalogItemType, listCanonicalCatalog } from '@/lib/service-catalog';
import styles from './live-overview.module.css';

type Snapshot = { at: string; metrics: [string, string | number][]; note?: string };
type Source = 'schedule' | 'accounting' | 'catalog';

async function readSnapshot(source: Source, from: string, day: string, uid: string, current: () => boolean): Promise<Snapshot | null> {
  if (source === 'accounting') {
    const report = await loadAccountingReport(from, day, uid, current);
    if (!report) return null;
    const { summary: s } = report;
    return {
      at: arubaTimeKey(new Date(report.asOf)),
      metrics: [
        ['Net sales', money(s.netSales)], ['Net payments', money(s.netCash)],
        ['Documented COGS', money(s.costs)], ['Recorded expenses', money(s.totals.expense)],
        ['Gross profit', s.gross === null ? 'Pending' : money(s.gross)],
        ['Operating income', s.operating === null ? 'Pending' : money(s.operating)],
      ],
      note: s.pending.size ? 'Some stock movements need review. Open the accounting report to check the affected lines.'
        : report.rows.length === 0 ? 'No ERP transactions recorded for this period.' : undefined,
    };
  }
  if (source === 'catalog') {
    const items = (await listCanonicalCatalog()).filter(item => item.active !== false);
    return { at: arubaTimeKey(), metrics: [
      ['Active products', items.filter(item => catalogItemType(item) === 'Producto').length],
      ['Active services', items.filter(item => catalogItemType(item) === 'Servicio').length],
    ] };
  }
  const [orders, vans] = await Promise.all([
    queryFirestoreCollectionDateRange<Parameters<typeof projectLiveSchedulingAppointments>[0][number]>({
      collectionId: 'workOrders', fieldPath: 'date', startInclusive: day, endInclusive: day, limit: 1001,
    }),
    listFirestoreCollection<LiveVan>('vans', 250),
  ]);
  if (orders.length >= 1001) throw Error('Incomplete schedule');
  const appointments = projectLiveSchedulingAppointments(orders, [], [], vans);
  const confirmed = appointments.filter(item => item.status === 'confirmed');
  const assigned = new Set(confirmed.flatMap(item => item.assignments.map(job => job.vanId)));
  return { at: arubaTimeKey(), metrics: [
    ['Confirmed appointments', confirmed.length],
    ['Temporary holds', appointments.filter(item => item.status === 'temporary_hold').length],
    ['Cancelled', appointments.filter(item => item.status === 'cancelled').length],
    ['Vans with confirmed work', assigned.size],
  ] };
}

type PanelProps = {
  title: string; href: string; link: string; source: Source; from: string; day: string; uid: string; manual?: boolean;
};

function Panel({ title, href, link, source, from, day, uid, manual }: PanelProps) {
  const [enabled, enable] = useState(!manual);
  const [data, setData] = useState<Snapshot | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    readSnapshot(source, from, day, uid, () => active)
      .then(result => { if (active) setData(result); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [enabled, source, from, day, uid]);

  return <section className={styles.panel} aria-label={title}>
    <div className={styles.heading}>
      <div><h2>{title}</h2><p>{from === day ? day : from + ' – ' + day}{data && ' · Updated ' + data.at + ' Aruba'}</p></div>
      <Link className="btn" prefetch={false} href={href}>{link}</Link>
    </div>
    {!enabled ? <button type="button" className="btn" onClick={() => enable(true)}>Load financial summary</button>
      : failed ? <p role="alert">Could not load complete data. Refresh or open {link}.</p>
      : !data ? <p role="status">Reading ERP records…</p>
      : <>
        <dl className={styles.metrics}>{data.metrics.map(([label, value]) =>
          <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        {data.note && <p role="status">{data.note}</p>}
      </>}
  </section>;
}

const links = [
  ['/invoices', 'Invoices'], ['/estimates', 'Estimates'], ['/scheduling', 'Scheduling & Dispatch'],
  ['/crm', 'CRM'], ['/catalog', 'Services & Products'], ['/inventory', 'Inventory'],
  ['/expenses/cash-distribution', 'Cash Allocation'], ['/expenses/stock-replenishment', 'Stock Replenishment'],
];

function Overview({ role, uid, monthly, canViewSchedule }: { role: UserRole; uid: string; monthly: boolean; canViewSchedule: boolean }) {
  const [refresh, update] = useState(0);
  const [day, setDay] = useState(() => arubaDateKey());
  useEffect(() => {
    const tick = () => setDay(arubaDateKey());
    const interval = window.setInterval(tick, 60000);
    window.addEventListener('focus', tick);
    return () => { window.clearInterval(interval); window.removeEventListener('focus', tick); };
  }, []);
  const allowed = (path: string) => (path !== '/scheduling' || canViewSchedule) && isAuthenticatedRouteAllowed(path, role);
  const schedule = allowed('/scheduling');
  const finance = allowed('/expenses/accountant-report');
  const common = { day, uid, from: day };
  return <>
    <section className="page-head">
      <div><div className="eyebrow">DEMAC · Aruba</div><h1>{monthly ? 'KPIs' : 'Command Center'}</h1></div>
      <button className="btn primary" type="button" onClick={() => { setDay(arubaDateKey()); update(n => n + 1); }}>Refresh live data</button>
    </section>
    <div className={styles.links}>{links.filter(([path]) => allowed(path) &&
      (commercialWorkspaceEnabled || !['/invoices', '/estimates'].includes(path))).map(([path, label]) =>
      <Link className="btn" key={path} href={path} prefetch={false}>{label}</Link>)}</div>
    <div className={styles.stack} key={day + ':' + refresh}>
      {schedule && <Panel {...common} source="schedule" title="Today's schedule" href="/scheduling" link="Open schedule" />}
      {finance && <Panel {...common} source="accounting" title={monthly ? 'Month to date' : 'Today’s financial summary'}
        href="/expenses/accountant-report" link="Accounting Report" from={monthly ? day.slice(0, 8) + '01' : day}
        manual={role === 'auditor' && !monthly} />}
      {(monthly || (!schedule && !finance)) && allowed('/catalog') &&
        <Panel {...common} source="catalog" title="Catalog" href="/catalog" link="Open catalog" />}
    </div>
  </>;
}

export function LiveOverview({ monthly = false }: { monthly?: boolean }) {
  const { principal, status, mode } = useAuth();
  if (mode !== 'firebase' || status !== 'ready' || !principal.active) return null;
  return <Overview key={principal.userId + ':' + principal.role} role={principal.role} uid={principal.userId} monthly={monthly} canViewSchedule={principal.capabilities.has('scheduling.view')} />;
}
