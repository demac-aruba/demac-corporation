'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  ChartNoAxesCombined, CheckCircle2, ChevronLeft, ChevronRight, CircleSlash, CircleX, Clock3,
  ExternalLink, LockKeyhole, RefreshCw, ShieldCheck, TrendingUp, ChevronsUp, UsersRound,
} from 'lucide-react';
import { commercialRequest } from '@/lib/commercial-workspace';
import { loadFirebaseWebSession } from '@/lib/firebase/session';
import { answers, objections } from './guided-items';
import { readHistory, type History, type HistoryPage } from './addon-history-reader';
import { filterEntries, previousPeriod, summarize, validRange, type Filters, type Offer, type Stats } from './addon-performance-model';
import s from './addon-performance.module.css';

const offers = { coating: 'Anti-corrosive coating', upgrade: 'Heavy Duty upgrade' };
const offerKeys = Object.keys(offers) as Offer[];
const reasons = Object.keys(objections) as (keyof typeof objections)[];
const all: Filters = { operator: '', from: '', to: '', offer: '' };
const pageSize = 20;
const number = (n: number) => n.toLocaleString('en-US');
const percentage = (rate: number | null) => rate === null ? '—' : rate.toFixed(1) + '%';
const snapshotTime = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Aruba',
});

function Totals({ totals }: { totals: Stats }) {
  const metrics = [
    { label: 'Conversion', value: percentage(totals.conversion), icon: TrendingUp, tone: 'blue' },
    { label: 'Accepted', value: number(totals.accepted), icon: CheckCircle2, tone: 'green' },
    { label: 'Declined', value: number(totals.declined), icon: CircleX, tone: 'red' },
    { label: 'Pending', value: number(totals.pending), icon: Clock3, tone: 'amber' },
    { label: 'N/A', value: number(totals.notApplicable), icon: CircleSlash, tone: 'gray' },
  ];
  return <dl className={s.totals} aria-label="Performance totals">
    {metrics.map(({ label, value, icon: Icon, tone }) =>
      <div key={label} data-tone={tone}><dt><Icon size={18} aria-hidden />{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

function Comparison({ range, previous, current }: { range: Filters; previous: Stats; current: Stats }) {
  const delta = previous.conversion !== null && current.conversion !== null
    ? Number((current.conversion - previous.conversion).toFixed(1)) : null;
  return <p className={s.comparison}>
    Previous period · {range.from} – {range.to} · {number(previous.decided)} decisions · {percentage(previous.conversion)} conversion
    {delta !== null && <strong data-tone={delta > 0 ? 'green' : delta < 0 ? 'red' : 'gray'}>
      {delta > 0 ? '+' : ''}{delta} percentage points
    </strong>}
  </p>;
}

function Breakdown({ rows, label }: { rows: [string, Stats][]; label: string }) {
  return <div className={s.scroll} tabIndex={0} role="region" aria-label={label + ' statistics'}>
    <table>
      <thead><tr>{[label, 'Decisions', 'Accepted', 'Declined', 'Pending', 'N/A', 'Conversion'].map(h =>
        <th key={h} scope="col">{h}</th>)}</tr></thead>
      <tbody>{rows.map(([name, stat]) =>
        <tr key={name}>
          <th scope="row">{name}</th><td>{number(stat.decided)}</td>
          <td data-tone="green">{number(stat.accepted)}</td><td data-tone="red">{number(stat.declined)}</td>
          <td>{number(stat.pending)}</td><td>{number(stat.notApplicable)}</td>
          <td><strong>{percentage(stat.conversion)}</strong></td>
        </tr>)}</tbody>
    </table>
  </div>;
}

function Results({ history, filters }: { history: History; filters: Filters }) {
  const [page, setPage] = useState(0);
  const { entries, operators } = history;
  const { total, byOffer, byOperator } = useMemo(() => summarize(entries, filters), [entries, filters]);
  const prior = useMemo(() => {
    const range = previousPeriod(filters);
    return range && { range, totals: summarize(entries, range).total };
  }, [entries, filters]);
  const filtered = useMemo(() => filterEntries(entries, filters), [entries, filters]);
  const ranked = [...byOperator].sort(([a, x], [b, y]) =>
    (y.conversion ?? -1) - (x.conversion ?? -1) || y.decided - x.decided || operators.get(a)!.localeCompare(operators.get(b)!));
  const pages = Math.ceil(filtered.length / pageSize);
  return <>
    <div>
      <Totals totals={total} />
      <p className={s.caption}>Conversion = accepted ÷ (accepted + declined). Each add-on counts once per unit. Pending and N/A are excluded from the rate.</p>
      {prior && <Comparison current={total} range={prior.range} previous={prior.totals} />}
    </div>
    {!filtered.length ? <div role="status" className={s.empty}>
      {entries.length ? 'No decisions match these filters.' : 'No add-on decisions have been recorded yet.'}
    </div> : <>
      <div className={s.grid}>
        <div className={s.card}>
          <h3><ShieldCheck size={19} aria-hidden />By add-on</h3>
          <Breakdown label="Add-on" rows={offerKeys.filter(key => byOffer.has(key)).map(key => [offers[key], byOffer.get(key)!])} />
        </div>
        <div className={s.card}>
          <h3><CircleX size={19} aria-hidden />Reasons for declining</h3>
          <div className={s.reasons}>
            {reasons.map(key => {
              const count = total.reasons[key];
              const share = total.declined ? 100 * count / total.declined : null;
              return <div key={key}>
                <div><span>{objections[key]}</span><strong>{number(count)}</strong><small>{percentage(share)}</small></div>
                <div className={s.track}><div style={{ width: (share ?? 0) + '%' }} /></div>
              </div>;
            })}
          </div>
        </div>
      </div>
      <div className={s.card}>
        <h3><UsersRound size={19} aria-hidden />By operator</h3>
        <Breakdown label="Operator" rows={ranked.map(([id, stats]) => [operators.get(id)!, stats])} />
      </div>
      <div className={s.card}>
        <h3><LockKeyhole size={17} aria-hidden />Decision history <small>Internal only</small></h3>
        <div className={s.scroll} role="region" aria-label="Decision history" tabIndex={0}>
          <table className={s.details}>
            <thead><tr>{['Issue date', 'Document', 'Operator', 'Add-on', 'Decision', 'Reason', 'Qty'].map(h =>
              <th key={h} scope="col">{h}</th>)}</tr></thead>
            <tbody>{filtered.slice(page * pageSize, (page + 1) * pageSize).map((e, i) => {
              const reason = Object.hasOwn(objections, e.answer) ? objections[e.answer as keyof typeof objections] : null;
              return <tr key={i}>
                <td>{e.date}</td>
                <td><a href={'/' + e.type + 's/?id=' + encodeURIComponent(e.id)} target="_blank" rel="noopener noreferrer">
                  {e.number}<ExternalLink size={12} aria-hidden /></a></td>
                <td>{operators.get(e.operator)}</td>
                <td>{e.offer === 'upgrade' ? <ChevronsUp size={15} aria-hidden /> : <ShieldCheck size={15} aria-hidden />}{offers[e.offer]}</td>
                <td><span className={s.badge} data-tone={reason ? 'red' : e.answer === 'accepted' ? 'green' : e.answer === 'pending' ? 'amber' : 'gray'}>
                  {reason ? 'Declined' : answers[e.answer]}
                </span></td>
                <td>{reason || '—'}</td><td>{number(e.quantity)}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
        {pages > 1 && <div className={s.pages}>
          <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}><ChevronLeft size={15} aria-hidden />Previous</button>
          <span>Page {page + 1} of {pages}</span>
          <button type="button" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Next<ChevronRight size={15} aria-hidden /></button>
        </div>}
      </div>
    </>}
  </>;
}

type State = { status: 'loading'; scanned: number } | { status: 'error' } | { status: 'ready'; history: History };

export function AddonPerformance({ uid }: { uid: string }) {
  const [state, setState] = useState<State>({ status: 'loading', scanned: 0 });
  const [filters, change] = useState<Filters>(all);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    const active = () => current && loadFirebaseWebSession()?.uid === uid;
    void readHistory(data => commercialRequest<HistoryPage>('get_addon_history', data, undefined, uid),
      active, scanned => setState({ status: 'loading', scanned }))
      .then(history => {
        if (!current) return;
        if (!history || !active()) { setState({ status: 'error' }); return; }
        setState({ status: 'ready', history });
      })
      .catch(() => { if (current) setState({ status: 'error' }); });
    return () => { current = false; };
  }, [uid, attempt]);
  const history = state.status === 'ready' ? state.history : null;
  const reset = () => change(all);
  const reload = () => { setState({ status: 'loading', scanned: 0 }); setAttempt(n => n + 1); };
  return <section className={s.report} aria-label="Add-on Performance">
    <div className={s.card}>
      <header className={s.head}>
        <span><ChartNoAxesCombined size={23} aria-hidden /></span>
        <div><h2>Add-on Performance</h2>
          {history && <p>{number(history.scanned)} documents checked · {snapshotTime.format(new Date(history.asOf))} Aruba</p>}
        </div>
        <button type="button" onClick={reload} disabled={state.status === 'loading'}><RefreshCw size={15} aria-hidden />
          {state.status === 'error' ? 'Retry' : 'Refresh'}</button>
      </header>
      {history && <>
        <div className={s.filters}>
          <label>Operator<select value={filters.operator} onChange={e => change({ ...filters, operator: e.target.value })}>
            <option value="">All operators</option>
            {filters.operator && !history.operators.has(filters.operator) && <option value={filters.operator}>Unavailable operator</option>}
            {[...history.operators].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select></label>
          <label>From<input type="date" value={filters.from} onChange={e => change({ ...filters, from: e.target.value })} /></label>
          <label>To<input type="date" value={filters.to} onChange={e => change({ ...filters, to: e.target.value })} /></label>
          <label>Add-on type<select value={filters.offer} onChange={e => change({ ...filters, offer: e.target.value as Filters['offer'] })}>
            <option value="">All add-ons</option>
            {offerKeys.map(key => <option key={key} value={key}>{offers[key]}</option>)}
          </select></label>
          <button type="button" onClick={reset}>Reset filters</button>
        </div>
        <p className={s.note}>{!filters.from && !filters.to ? 'All dates' : 'Inclusive issue dates'} · Assigned to the original creator. Converted invoices count only under the estimate. Only recorded decisions are shown.</p>
      </>}
    </div>
    {state.status === 'loading' && <div role="status" className={s.empty}>Reading full history… {number(state.scanned)} documents checked.</div>}
    {state.status === 'error' && <div role="alert" className={s.empty}>Could not verify the complete history. Retry to load the report.</div>}
    {history && (validRange(filters)
      ? <Results history={history} filters={filters} key={JSON.stringify(filters)} />
      : <div role="alert" className={s.empty}>Choose a valid date range. From must be on or before To.</div>)}
  </section>;
}
