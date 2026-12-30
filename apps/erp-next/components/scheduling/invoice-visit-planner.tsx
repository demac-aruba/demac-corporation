'use client';

import { useEffect, useState } from 'react';
import { CalendarCheck, Clock3, Truck, X } from 'lucide-react';
import type { BookingDocument, InvoicePlan } from '../../lib/document-booking';
import { invoiceSplitSizes, startKey, type InvoiceDay, type InvoiceStart } from '../../lib/invoice-availability';
import { invoiceSplitPreview } from '../../lib/invoice-visit-allocation';
import s from './invoice-visit-planner.module.css';

type Mode = 'solo' | 'split';
type Step = 'review' | 'search' | 'results' | 'empty' | 'board';
const dayLabel = (day: string) => new Intl.DateTimeFormat('en-US', {
  weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
}).format(new Date(day + 'T12:00Z'));
const hour = (clock: string) => {
  const [h,m] = clock.split(':');
  return (Number(h) % 12 || 12) + ':' + m + (Number(h) < 12 ? ' AM' : ' PM');
};
const spots = (n: number) => n + (n === 1 ? ' spot' : ' spots');

export type BoardSplitRequest = Pick<InvoiceStart, 'dateKey' | 'vanId' | 'start'>;

export function InvoiceBoardSupport({ number, plan, request, day, busy, onChoose, onBack }: {
  number: string; plan: InvoicePlan; request: BoardSplitRequest; day?: InvoiceDay;
  busy: boolean; onChoose: (option: InvoiceStart) => void; onBack: () => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const key = startKey(request.vanId, request.start);
  // Remember only the operator's starting point. Refreshes can remove a
  // helper or change its available hours while this dialog is open.
  const options = day?.dateKey === request.dateKey ? day.supportByStart.get(key) : undefined;
  const first = options?.[0];
  const available = day?.open.get(key) ?? 0;
  const fixedSplit = first && options?.every(option => option.spots === first.spots);
  const time = hour(request.start);
  return <dialog ref={node => { if (node && !node.open) node.showModal(); }}
    className={s.dialog} aria-labelledby="support-title" onCancel={e => { e.preventDefault(); onBack(); }}>
    <header>
      <span><CalendarCheck size={17}/> {number} · {dayLabel(request.dateKey)} · {time}</span>
      <button type="button" aria-label="Close support options" onClick={onBack}><X size={18}/></button>
    </header>
    <main>
      <h2 id="support-title" aria-live="polite"><Truck size={22}/>
        {choosing ? 'Choose a support van' : 'Send a support van?'}
      </h2>
      {!first ? <p role="status">This split is no longer available. Check the schedule again.</p> : <>
        <p><strong>{first.vanName}</strong> has {spots(available)} open. This invoice needs {spots(plan.requiredSpots)}.</p>
        {fixedSplit && <ul className={s.assignment}>
          {invoiceSplitPreview(plan, first.invoiceSupport).map((detail, i) =>
            <li key={detail}><span>{detail}</span><b>{spots(i ? first.invoiceSupport.starts.length : first.spots)}</b></li>)}
        </ul>}
        <p>Both vans start at {time}. You’ll review the appointment before confirming.</p>
        {choosing && <div className={s.options}>
          {options.map(option => {
            const helper = option.invoiceSupport;
            return <button type="button" key={helper.vanId + '/' + option.spots}
              onClick={() => onChoose(option)} disabled={busy}>
              <Truck size={18}/><span>
                <strong>{helper.vanName} · {spots(helper.starts.length)}</strong>
                {!fixedSplit && <small className={s.primaryShare}>{option.vanName} · {spots(option.spots)}</small>}
              </span><b>{time}</b>
            </button>;
          })}
        </div>}
      </>}
    </main>
    <footer>
      <button type="button" onClick={onBack}>Back to schedule</button>
      {!choosing && first && <button type="button" className={s.primary}
        disabled={busy} onClick={() => setChoosing(true)}>Choose support van</button>}
    </footer>
  </dialog>;
}

export function InvoiceVisitPlanner({ source, plan, activeDate, days, nextWeek, today, error, onDate, onChoose, onCancel, onRetry, busy }: {
  source: BookingDocument; plan: InvoicePlan; activeDate: string; days: InvoiceDay[] | null;
  nextWeek: string; today: string; error: boolean; onDate: (date: string) => void;
  onChoose: (option: InvoiceStart) => void; onCancel: () => void; onRetry: () => void; busy: boolean;
}) {
  const [step, setStep] = useState<Step>('review');
  const [mode, setMode] = useState<Mode>('solo');
  const [from, setFrom] = useState(activeDate);
  const [through, setThrough] = useState('');
  const canSplit = invoiceSplitSizes(plan).length > 0;
  const day = days?.find(d => d.dateKey === activeDate);
  const options = day?.[mode] ?? [];
  function search(kind: Mode, start: string) {
    const first = start < today ? today : start;
    setMode(kind);
    setFrom(first);
    const last = new Date(first + 'T12:00Z');
    last.setUTCDate(last.getUTCDate() + 27);
    setThrough(last.toISOString().slice(0, 10));
    onDate(first);
    setStep('search');
  }
  // Reuse the board's verified weekly snapshot and its normal refresh.
  // Never advance past a load failure or guess that a blank week is free.
  useEffect(() => {
    if (step !== 'search' || !days || busy || error) return;
    const first = days.find(d => d.dateKey >= activeDate && d.dateKey <= through && d[mode].length);
    if (first) {
      onDate(first.dateKey);
      setStep('results');
    } else if (nextWeek <= through) onDate(nextWeek);
    else setStep('empty');
  }, [activeDate, days, nextWeek, step, mode, onDate, busy, error, through]);

  const nextDay = new Date(activeDate + 'T12:00Z');
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const title = spots(plan.requiredSpots) + ' required';
  if (step === 'board') return <div className={s.banner} role="status">
    <strong>{source.number} · {title}</strong>
    <span>{!days ? 'Checking capacity…' : day?.split.length
      ? day.solo.length ? 'Book one van or select Split to choose a support van.' : 'Select Split to choose a support van.'
      : day?.solo.length ? 'Select a full block below.' : 'No single van fits on this date.'}</span>
    <button type="button" disabled={busy} onClick={() => search('solo', activeDate)}>Find a van</button>
    {canSplit && <button type="button" disabled={busy} onClick={() => search('split', activeDate)}>Find two vans</button>}
    <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
  </div>;

  return <dialog ref={node => { if (node && !node.open) node.showModal(); }}
    className={s.dialog} aria-labelledby="invoice-workload" onCancel={e => { e.preventDefault(); setStep('board'); }}>
    <header>
      <span><CalendarCheck size={17}/> {source.number} · Schedule appointment</span>
      <button type="button" aria-label="View schedule" onClick={() => setStep('board')}><X size={18}/></button>
    </header>
    <main>
      <h2 id="invoice-workload"><Clock3 size={22}/> {title}</h2>
      <p>{source.customerName} · {source.propertyName || 'Choose the service property before confirming'}</p>
      <ul>{plan.lines.map(line => <li key={line.id}>
        <span>{line.quantity} × {line.label}</span><b>{line.quantity * line.durationMinutesPerUnit} min</b>
      </li>)}</ul>
      {step === 'review' && <p>Find an available block starting {dayLabel(activeDate)}. Review the visit before confirming.</p>}
      {error ? <p role="alert">Capacity could not be verified. <button type="button" onClick={onRetry}>Retry</button></p>
        : step === 'search' ? <p role="status">Checking availability from {dayLabel(activeDate)}…</p>
        : step === 'empty' ? <p role="status">No {mode === 'solo' ? 'single van' : 'two-van split'} fits from {dayLabel(from)} through {dayLabel(through)}. No spots reserved.</p>
        : step === 'results' && <>
          <h3>{dayLabel(activeDate)} · {mode === 'solo' ? 'One van' : 'Split between two vans'}</h3>
          <p>{!days ? 'Checking capacity…' : options.length ? 'Select a start time to verify the visit.' : 'Availability changed. Search again.'}</p>
          <div className={s.options}>
            {options.map(opt => <button type="button" key={[opt.start,opt.vanId,opt.spots,opt.invoiceSupport?.vanId].join('/')}
              onClick={() => onChoose(opt)} disabled={busy}>
              <Truck size={18}/><span><strong>{opt.vanName} · {spots(opt.spots)}</strong>
                {opt.invoiceSupport && <strong> + {opt.invoiceSupport.vanName} · {spots(opt.invoiceSupport.starts.length)}</strong>}
              </span><b>{hour(opt.start)}</b>
            </button>)}
          </div>
        </>}
    </main>
    <footer>
      <button type="button" onClick={onCancel}>Cancel</button>
      <button type="button" onClick={() => setStep('board')}>Choose date</button>
      {step !== 'search' && !error && <>
        {step === 'review' ? <>
          {canSplit && <button type="button" onClick={() => search('split', activeDate)}>Find two vans</button>}
          <button type="button" className={s.primary} onClick={() => search('solo', activeDate)}>Find a van</button>
        </> : <>
          {canSplit && <button type="button" onClick={() => search(mode === 'solo' ? 'split' : 'solo', from)}>
            {mode === 'solo' ? 'Find two vans' : 'Find a van'}</button>}
          <button type="button" className={s.primary} onClick={() => search(mode,
            step === 'empty' ? new Date(Date.parse(through + 'T12:00Z') + 86400000).toISOString().slice(0,10)
              : options.length ? nextDay.toISOString().slice(0,10) : activeDate)}>
            {step === 'empty' ? 'Search next 28 days' : options.length ? 'Next date' : 'Search again'}</button>
        </>}
      </>}
    </footer>
  </dialog>;
}
