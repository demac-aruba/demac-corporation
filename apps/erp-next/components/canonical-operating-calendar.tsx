'use client';

import { useEffect, useMemo, useState } from 'react';
import { arubaDateKey } from '../lib/aruba-date';
import { scheduleForDate, scheduleLane, upcomingSchedules, validWeeklyWindow } from '../lib/van-schedule-history';
import {
  canonicalVanId,
  loadCanonicalOperationsState,
  weekdayLabel,
  type CanonicalOperationsState,
  type CanonicalVanHalfDaySchedule,
} from '../lib/canonical-operations';
import {
  reopenCanonicalCalendarClosure,
  saveCanonicalBusinessCalendar,
  saveCanonicalCalendarClosure,
  saveCanonicalVanHalfDaySchedule,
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

function HalfDayEditor({ vanId, schedule, onSaved }: {
  vanId: string;
  schedule?: CanonicalVanHalfDaySchedule;
  onSaved: () => Promise<void>;
}) {
  const today = arubaDateKey();
  const [effectiveFrom, setEffectiveFrom] = useState(today);
  const [draftWeekday, setDraftWeekday] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const current = scheduleForDate(schedule, today);
  const target = scheduleForDate(schedule, effectiveFrom);
  const weekday = draftWeekday ?? Number(target?.weekday ?? 1);
  const upcoming = upcomingSchedules(schedule, today);
  const workdayStart = target?.workdayStart || '08:00';
  const workdayEnd = target?.workdayEnd || '13:00';
  const validWindow = validWeeklyWindow(workdayStart, workdayEnd);

  const save = async () => {
    setSaving(true);
    setMessage('');
    try {
      await saveCanonicalVanHalfDaySchedule({
        ...schedule,
        id: schedule?.id || `half-day-${vanId}`,
        vanId,
        weekday,
        active: true,
        workdayStart,
        workdayEnd,
      }, effectiveFrom);
      setMessage(`${weekdayLabel(weekday)} saved from ${effectiveFrom}.`);
      setDraftWeekday(null);
      await onSaved();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return <div>
    <strong>{vanId}</strong>
    <span>Today · {weekdayLabel(current?.weekday)}</span>
    <label>Effective from
      <input type="date" aria-label={`${vanId} effective from`} min={today} required disabled={saving}
        value={effectiveFrom} onChange={(event) => { setEffectiveFrom(event.target.value); setMessage(''); }} />
    </label>
    <label>Partial day
      <select aria-label={`${vanId} partial day`} disabled={saving} value={weekday}
        onChange={(event) => { setDraftWeekday(Number(event.target.value)); setMessage(''); }}>
        {weekdayOptions.filter((day) => day.value !== 0).map((day) => <option key={day.value} value={day.value}>{day.label}</option>)}
      </select>
    </label>
    <button className="btn" type="button" disabled={saving || !validWindow || effectiveFrom < today || weekday === target?.weekday} onClick={() => void save()}>{saving ? 'Saving…' : 'Save half-day'}</button>
    <span>Work hours · {workdayStart}–{workdayEnd}</span>
    {!validWindow ? <small role="alert">Review work hours in Vans → Crew &amp; Schedule before changing the day.</small> : null}
    {upcoming.map(({ effectiveFrom: date, value }) =>
      <small key={date}>From {date} · {weekdayLabel(value.weekday)} · {value.workdayStart}–{value.workdayEnd}</small>)}
    {message ? <small role="status">{message}</small> : null}
  </div>;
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
    const byVan = new Map<string, CanonicalVanHalfDaySchedule>();
    for (const schedule of state.vanHalfDaySchedules) {
      const id = scheduleLane(scheduleForDate(schedule, today), canonicalVanId(schedule.vanId, state.vans));
      if (!byVan.has(id)) byVan.set(id, schedule);
    }
    return [...new Set(state.vans.map((van) => canonicalVanId(van.id, state.vans)))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((vanId) => ({ vanId, schedule: byVan.get(vanId) }));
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
          {halfDays.map(({ vanId, schedule }) => <HalfDayEditor key={vanId} vanId={vanId} schedule={schedule} onSaved={refresh} />)}
        </div>
        <div className="sg-runtime-note"><strong>Booking behavior</strong><p>Choose the date the new weekly rule starts. Earlier dates keep their schedule, and any later changes stay in effect from their own start date. Edit work hours in Vans → Crew &amp; Schedule.</p></div>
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
