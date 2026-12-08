'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import {
  activeVanHalfDayOnDate,
  canonicalVanId,
  loadCanonicalOperationsState,
  weekdayLabel,
  type CanonicalOperationsState,
} from '../lib/canonical-operations';
import {
  reopenCanonicalCalendarClosure,
  saveCanonicalBusinessCalendar,
  saveCanonicalCalendarClosure,
} from '../lib/canonical-operations-mutations';

const weekdayOptions = [
  { value: 0, label: 'Sunday' },
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' },
];

function arubaDateKey() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Aruba',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function CanonicalOperatingCalendar() {
  const [state, setState] = useState<CanonicalOperationsState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [closedWeekdaysDraft, setClosedWeekdaysDraft] = useState<number[]>([0]);
  const [closureDate, setClosureDate] = useState(arubaDateKey());
  const [closureReason, setClosureReason] = useState('Company closed');
  const [closureNotes, setClosureNotes] = useState('');
  const [savingCalendar, setSavingCalendar] = useState(false);
  const today = arubaDateKey();

  const refresh = async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await loadCanonicalOperationsState();
      setState(next);
      setClosedWeekdaysDraft(next.businessCalendar.closedWeekdays ?? [0]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void refresh(); }, []);

  const halfDays = useMemo(() => {
    if (!state) return [];
    return [...new Set(state.vans.map((van) => canonicalVanId(van.id, state.vans)))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((vanId) => ({ vanId, schedule: activeVanHalfDayOnDate(state.vanHalfDaySchedules, vanId, state.vans, today) }));
  }, [state, today]);

  const duplicateVans = useMemo(() => {
    if (!state) return [];
    const counts = new Map<string, number>();
    for (const van of state.vans) {
      const id = canonicalVanId(van.id, state.vans);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return [...counts.entries()].filter(([, count]) => count > 1);
  }, [state]);

  const upcomingClosures = (state?.calendarClosures ?? []).filter((closure) => String(closure.date ?? '') >= today).slice(0, 12);

  const toggleClosedWeekday = (weekday: number) => {
    setClosedWeekdaysDraft((current) => current.includes(weekday)
      ? current.filter((day) => day !== weekday)
      : [...current, weekday].sort());
  };

  const saveWeeklyClosedDays = async () => {
    setSavingCalendar(true);
    setMessage('');
    try {
      await saveCanonicalBusinessCalendar({ id: 'business-calendar', closedWeekdays: closedWeekdaysDraft });
      setMessage('Weekly company-closed days saved to canonical Firestore.');
      await refresh();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingCalendar(false);
    }
  };

  const saveSpecialClosure = async () => {
    if (!closureDate || !closureReason.trim()) return;
    setSavingCalendar(true);
    setMessage('');
    try {
      const existing = state?.calendarClosures.find((closure) => closure.date === closureDate);
      await saveCanonicalCalendarClosure({
        id: existing?.id || `closure-${closureDate}`,
        date: closureDate,
        reason: closureReason.trim(),
        notes: closureNotes.trim() || undefined,
        active: true,
      });
      setMessage(`${closureDate} is now blocked for automatic booking.`);
      setClosureNotes('');
      await refresh();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingCalendar(false);
    }
  };

  const reopenClosure = async (id: string) => {
    const closure = state?.calendarClosures.find((item) => item.id === id);
    if (!closure) return;
    setSavingCalendar(true);
    setMessage('');
    try {
      await reopenCanonicalCalendarClosure(closure);
      setMessage(`${closure.date || 'Date'} reopened for automatic booking.`);
      await refresh();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingCalendar(false);
    }
  };

  return (
    <>
      <article className="panel sg-setting-card">
        <header><div><span>Canonical Operations</span><h2>Weekly Van Half-Days</h2></div><b>Live Firestore · Editable</b></header>
        {error ? <div className="sg-runtime-note"><strong>Unable to read canonical calendar</strong><p>{error}</p></div> : null}
        <div className="sg-rule-table">
          {halfDays.map(({ vanId, schedule }) => <div key={vanId}>
            <strong>{vanId}</strong>
            <span>{schedule ? weekdayLabel(schedule.weekday) : 'Not configured'}</span>
            <small>{schedule ? `${schedule.workdayStart || '08:00'}–${schedule.workdayEnd || '13:00'}` : ''}</small>
            <Link className="btn" href={`/vans/?vanId=${encodeURIComponent(vanId)}`}>Edit weekly schedule</Link>
          </div>)}
        </div>
        <div className="sg-runtime-note"><strong>Booking behavior</strong><p>The selected weekday is the team's recurring afternoon off. The canonical Legacy behavior is preserved: 08:00–13:00 with the additional 11:30 morning slot; afternoon booking capacity is closed. Manual office drag remains a separate intentional override path.</p></div>
        <div className="page-actions"><button className="btn" type="button" onClick={() => void refresh()} disabled={loading}>{loading ? 'Refreshing…' : 'Refresh canonical schedule'}</button></div>
      </article>

      <article className="panel sg-setting-card">
        <header><div><span>Canonical Operations</span><h2>Company Closures</h2></div><b>Live Firestore · Editable</b></header>
        {message ? <div className="sg-runtime-note"><strong>Calendar update</strong><p>{message}</p></div> : null}
        <div className="sg-form-grid">
          {weekdayOptions.map((day) => <label key={day.value}><span>{day.label}</span><input type="checkbox" checked={closedWeekdaysDraft.includes(day.value)} onChange={() => toggleClosedWeekday(day.value)} /><small>{closedWeekdaysDraft.includes(day.value) ? 'Closed every week' : 'Normally open'}</small></label>)}
        </div>
        <div className="page-actions"><button className="btn primary" type="button" disabled={savingCalendar} onClick={() => void saveWeeklyClosedDays()}>{savingCalendar ? 'Saving…' : 'Save weekly closed days'}</button></div>

        <div className="sg-runtime-note"><strong>Special closed date</strong><p>Add holidays, internal closures, inventory days or any date on which Maya and Booking Authority must not offer appointments.</p></div>
        <div className="sg-form-grid">
          <label>Date<input type="date" value={closureDate} onChange={(event) => setClosureDate(event.target.value)} /></label>
          <label>Reason<input value={closureReason} onChange={(event) => setClosureReason(event.target.value)} placeholder="Holiday / company closed" /></label>
          <label>Internal notes<input value={closureNotes} onChange={(event) => setClosureNotes(event.target.value)} placeholder="Optional" /></label>
        </div>
        <div className="page-actions"><button className="btn primary" type="button" disabled={savingCalendar || !closureDate || !closureReason.trim()} onClick={() => void saveSpecialClosure()}>{savingCalendar ? 'Saving…' : 'Block special date'}</button></div>

        <div className="sg-rule-table">
          <div><strong>Weekly closed days</strong><span>{(state?.businessCalendar.closedWeekdays ?? [0]).map(weekdayLabel).join(', ') || 'None configured'}</span><small>businessSettings / business-calendar</small></div>
          {upcomingClosures.length ? upcomingClosures.map((closure) => <div key={closure.id}><strong>{closure.date || 'Date missing'}</strong><span>{closure.reason || 'Special closure'}</span><small>{closure.notes || 'calendarClosures'}</small><button className="btn" type="button" disabled={savingCalendar} onClick={() => void reopenClosure(closure.id)}>Reopen date</button></div>) : <div><strong>Special closures</strong><span>None upcoming</span><small>No active calendarClosures records from {today} forward.</small></div>}
        </div>
        {duplicateVans.length ? <div className="sg-runtime-note"><strong>Legacy fleet cleanup needed</strong><p>{duplicateVans.map(([vanId, count]) => `${vanId}: ${count} active records`).join(' · ')}. The UI collapses them to the physical van, but these duplicate documents should be reviewed before deletion.</p></div> : <div className="sg-runtime-note"><strong>Fleet identity check</strong><p>No duplicate active physical van IDs were detected in the current Firestore read.</p></div>}
      </article>
    </>
  );
}
