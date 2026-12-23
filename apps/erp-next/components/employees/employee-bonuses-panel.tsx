'use client';

import { useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { staffDisplayName, type CanonicalStaffProfile } from '@/lib/canonical-operations';
import { arubaDateKey } from '@/lib/aruba-date';
import type { EmployeePayrollSettings, PayrollPeriodBounds } from '@/lib/employee-attendance';
import { BONUS_CATEGORIES, bonusCategoryLabel, canManageBonuses, isActiveBonusEmployee, payrollBonusCsv, payrollBonusReport, saveEmployeeBonus, type BonusCategory, type BonusDraft } from '@/lib/employee-bonuses';
import styles from './employee-bonuses-panel.module.css';
import { PayrollInputActions } from './payroll-input-actions';

const money = (amount: number) => `Afl. ${amount.toLocaleString('en-AW', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function EmployeeBonusesPanel({ employees, settings, period, onSaved, onMovePeriod, onCurrentPeriod }: {
  employees: CanonicalStaffProfile[]; settings: EmployeePayrollSettings[]; period: PayrollPeriodBounds;
  onSaved: (record: EmployeePayrollSettings) => void;
  onMovePeriod: (offset: number) => void; onCurrentPeriod: () => void;
}) {
  const { principal } = useAuth();
  const allowed = canManageBonuses(principal);
  const today = arubaDateKey();
  const blank = (): BonusDraft => ({ id: `payroll-adjustment-${crypto.randomUUID()}`, employeeId: '',
    date: today < period.start ? period.start : today > period.end ? period.end : today, amount: '', category: 'perfect_attendance', concept: '' });
  const [draft, setDraft] = useState<BonusDraft>(blank);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  // Historical bonuses still need the full directory for identity, corrections and exports.
  const report = payrollBonusReport(settings, employees, period);
  const activeEmployees = employees.filter((employee) => isActiveBonusEmployee(employee, today));
  const selected = activeEmployees.find((employee) => employee.id === draft.employeeId);
  const visible = report.bonuses.filter((bonus) => !selected || bonus.canonicalEmployeeId === selected.id);
  const options = activeEmployees.map((employee) => <option key={employee.id} value={employee.id}>{staffDisplayName(employee)}</option>);
  const christmas = draft.category === 'christmas_bonus';
  function selectEmployee(employeeId: string) {
    const previous = draft.employeeId && !selected ? blank() : draft;
    setDraft({ ...previous, employeeId });
  }
  async function save() {
    if (busy) return;
    if (!selected) { setError('Select an active employee.'); return; }
    setBusy(true); setError(''); setMessage('');
    try {
      const record = await saveEmployeeBonus({ employee: selected, employees, settings, period, draft, principal });
      onSaved(record); setDraft(blank()); setMessage('Bonus saved. It is included in the accounting exports for this payroll period.');
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  function exportDetails() {
    const url = URL.createObjectURL(new Blob([payrollBonusCsv(report.bonuses)], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = `DEMAC-bonus-details-${period.id}.csv`;
    document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
  }
  if (!allowed) return <p>Bonuses are restricted to authorized payroll users.</p>;
  return <section className={styles.panel} aria-label="Employee bonuses">
    <header className={styles.header}>
      <div><span className={styles.eyebrow}>Payroll inputs · 27–26</span><h2>Bonuses</h2><p>Record each approved bonus and include it in the report for Accounting.</p></div>
      <div className={styles.period}><button type="button" disabled={busy} aria-label="Previous bonus payroll period" onClick={() => onMovePeriod(-1)}>‹</button><strong>{period.start} → {period.end}</strong><button type="button" disabled={busy} aria-label="Next bonus payroll period" onClick={() => onMovePeriod(1)}>›</button><button type="button" disabled={busy} onClick={onCurrentPeriod}>Current Period</button></div>
    </header>
    {error ? <p className={styles.error} role="alert">{error}</p> : null}
    {message ? <p className={styles.success} role="status">{message}</p> : null}
    {report.issues.length ? <p className={styles.error} role="alert">{report.issues.join(' ')}</p> : null}
    <div className={styles.layout}>
      <div className={styles.ledger}>
        <div className={styles.ledgerHeader}><div><span>Approved bonuses this period</span><strong>{money(selected ? report.byEmployee[selected.id] ?? 0 : report.total)}</strong></div><button type="button" disabled={busy || !!report.issues.length} onClick={exportDetails}>Export Bonus Details</button></div>
        <label className={styles.field}>Filter employee<select aria-label="Filter bonus employee" disabled={busy} value={selected?.id ?? ''} onChange={(event) => selectEmployee(event.target.value)}><option value="">Todos</option>{options}</select></label>
        <div className={styles.tableWrap}><table><thead><tr><th>Employee / Date</th><th>Bonus / Reason</th><th>Amount</th><th>Status</th><th>Recorded by</th><th>Action</th></tr></thead><tbody>{visible.map((bonus) => {
          const employee = employees.find((item) => item.id === bonus.canonicalEmployeeId);
          const label = bonusCategoryLabel(bonus);
          const repeat = bonus.concept.trim().replace(/\s+/g, ' ').toLowerCase() === label.toLowerCase();
          return <tr key={`${bonus.settingsId}-${bonus.id}`}>
            <td><strong>{bonus.employeeName}</strong><small>{bonus.date}</small></td>
            <td><strong>{label}</strong>{!repeat && <span>{bonus.concept}</span>}{bonus.voidReason ? <small>Cancellation: {bonus.voidReason}</small> : null}</td>
            <td className={styles.amount}>{money(bonus.amountAfl)}</td>
            <td><span className={bonus.status === 'active' ? styles.active : styles.voided}>{bonus.status === 'active' ? 'Active' : 'Deleted'}</span></td>
            <td>{bonus.createdByName || '—'}</td>
            <td>{employee ? <PayrollInputActions kind="bonus" record={bonus} employee={employee} onSaved={(record) => { onSaved(record); setMessage('Bonus updated. The change is recorded in History.'); }} /> : null}</td>
          </tr>;
        })}</tbody></table></div>
        {!visible.length ? <p className={styles.empty}>No bonuses recorded for this selection.</p> : null}
      </div>
      <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <span className={styles.eyebrow}>New payroll input</span><h3>Add Bonus</h3><p>Enter the approved amount in Afl. Accounting processes the final payroll.</p>
        <fieldset disabled={busy}><label className={styles.field}>Employee<select aria-label="Bonus employee" value={selected?.id ?? ''} onChange={(event) => selectEmployee(event.target.value)} required><option value="">Todos</option>{options}</select></label>
          {!selected ? <p>Showing all bonuses for this period. Select an active employee to record a new bonus.</p> : null}
          <label className={styles.field}>Bonus Type<select aria-label="Bonus type" value={draft.category} onChange={(event) => setDraft({ ...draft, category: event.target.value as BonusCategory })}>{Object.entries(BONUS_CATEGORIES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <div className={styles.formRow}><label className={styles.field}>Date<input aria-label="Bonus date" type="date" min={period.start} max={period.end} required value={draft.date} onChange={(event) => setDraft({ ...draft, date: event.target.value })} /></label><label className={styles.field}>Amount (Afl.)<input aria-label="Bonus amount" inputMode="decimal" required value={draft.amount} placeholder="0.00" onChange={(event) => setDraft({ ...draft, amount: event.target.value })} /></label></div>
          <label className={styles.field}>Concept / Reason{christmas ? ' (optional)' : ''}<textarea aria-label="Bonus reason" required={!christmas} maxLength={500} rows={3} value={draft.concept} placeholder={christmas ? 'Additional details…' : 'Achievement, approved commission or other bonus details…'} onChange={(event) => setDraft({ ...draft, concept: event.target.value })} /></label>
          <button className={styles.primary} type="submit" disabled={!draft.amount.trim() || (!christmas && !draft.concept.trim()) || !selected}>{busy ? 'Saving…' : 'Save Bonus'}</button>
        </fieldset>
      </form>
    </div>

  </section>;
}
