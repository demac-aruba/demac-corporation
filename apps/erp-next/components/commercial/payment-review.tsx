'use client';

import { useState, type FormEvent } from 'react';
import { commercialRequest } from '@/lib/commercial-workspace';
import { arubaDate, methodLabel, money, parseAfl, type SourceReceipt, type CommercialDocument } from './documents-types';
import type { SubmitCommand } from './documents-editor';
import styles from './documents.module.css';

type Snapshot = { date: string; method: string; amountCents: number; status: string; reference: string };
type History = {
  createdBy: string; createdByName?: string | null; createdAt: string;
  changes: { version:number; actorId:string; actorName:string | null; at:string; reason:string; before:Snapshot; after:Snapshot }[];
  refundNames?: Record<string,string | null>;
};
// Older responses only included an ID, or used it as the correction label.
const operator = (uid: string, name?: string | null) =>
  typeof name === 'string' && name.trim() && name.trim() !== uid && !name.includes('@') ? name.trim() : 'Name unavailable';
const describe = (s: Snapshot) => [s.status === 'voided' ? 'VOID' : '', s.date, methodLabel[s.method], money(s.amountCents), s.reference].filter(Boolean).join(' · ');
const when = (date: string) => new Date(date).toLocaleString('en-US', { timeZone: 'America/Aruba' });

export function PaymentReview({ doc, receipt, locked, onSubmit }: {
  doc: CommercialDocument; receipt: SourceReceipt; locked: boolean; onSubmit: SubmitCommand;
}) {
  const [operation, setOperation] = useState<'edit' | 'void' | 'refund' | ''>('');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [date, setDate] = useState('');
  const [method, setMethod] = useState('');
  const [reference, setReference] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [history, setHistory] = useState<History | null>(null);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const refunds = (doc.depositRefunds || []).filter(e => e.originalReceiptId === receipt.id);
  const available = receipt.amountCents - refunds.reduce((sum,e) => sum + e.amountCents,0);
  const deposit = doc.type === 'estimate';
  const current = receipt.status === 'recorded' && !receipt.paymentGroupId &&
    (deposit ? doc.status === 'approved' : !receipt.estimateId && !doc.adjustments?.length);
  const limit = operation === 'refund' ? available : receipt.amountCents + (doc.balanceCents || 0);
  const cents = operation === 'void' ? 0 : parseAfl(amount);
  const valid = operation === 'void' || (cents != null && cents > 0 && cents <= limit);
  const enabled = valid && !locked && (operation === 'edit' || confirmed) && reason.trim().length >= 4;
  function open(next: typeof operation) {
    setOperation(next);
    setError('');
    setReason('');
    setAmount(((next === 'refund' ? available : receipt.amountCents) / 100).toFixed(2));
    setDate(receipt.date || '');
    setReference(next === 'refund' ? '' : receipt.reference || '');
    setMethod(receipt.method);
    setConfirmed(false);
  }
  async function audit() {
    if (history) { setHistory(null); return; }
    setReading(true);
    setError('');
    try {
      setHistory(await commercialRequest<History>('get_payment_history', {
        documentId:receipt.estimateId || doc.id, receiptId:receipt.id,
      }));
    } catch { setError('Could not verify this payment history. Refresh before continuing.'); }
    finally { setReading(false); }
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!enabled || !operation) return;
    setError('');
    try {
      await onSubmit('review_payment', {
        operation, documentId:doc.id, receiptId:receipt.id, reason:reason.trim(), expectedVersion:doc.version,
        ...(operation === 'void' ? {confirmed} : {amount, method, reference:reference.trim(),
          ...(operation === 'edit' ? {receivedDate:date} : {executed:confirmed})}),
      });
      open('');
    } catch (err) { setError(err instanceof Error ? err.message : 'Check the result before trying again.'); }
  }
  return <div className={styles.fields}>
    <div className={styles.actions}>
      {current && !refunds.length && <>
        <button type="button" disabled={locked} className="btn" onClick={() => open('edit')}>Edit Payment</button>
        <button type="button" disabled={locked} className="btn" onClick={() => open('void')}>Void Payment</button>
      </>}
      {current && deposit && available > 0 && <button type="button" disabled={locked} className="btn" onClick={() => open('refund')}>Record Deposit Refund</button>}
      <button type="button" className="btn" disabled={reading || locked} onClick={() => void audit()}>
        {history ? 'Hide History' : 'Payment History'}
      </button>
    </div>
    {history && <div className={styles.entry}>
      <p>Recorded by <strong>{operator(history.createdBy, history.createdByName)}</strong> · {when(history.createdAt)} Aruba</p>
      {history.changes.map(change => <div key={change.version}>
        <p>{change.after.status === 'voided' ? 'Voided' : 'Corrected'} by <strong>{operator(change.actorId, change.actorName)}</strong> · {when(change.at)} Aruba</p>
        <p>{describe(change.before)} → {describe(change.after)}</p>
        <p>Reason · {change.reason}</p>
      </div>)}
      {refunds.map(event => <p key={event.id}>{event.number} · {operator(event.createdBy, history.refundNames?.[event.id])} · {event.reason}</p>)}
    </div>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {operation && <form onSubmit={save} aria-label="Review payment">
      <fieldset disabled={locked} className={styles.fields}>
        <strong>{receipt.number || receipt.date} · {money(receipt.amountCents)}</strong>
        <p>{operation === 'refund' ? 'Record money already returned to the customer. This does not send funds. Available ' + money(available) :
          operation === 'void' ? 'Use only for an incorrect entry. Voiding restores the unpaid amount and does not return money.' :
          'This correction updates the balance and the reports for the affected dates. The original entry stays in Payment History.'}</p>
        {operation !== 'void' && <div className={styles.grid}>
          <label>Amount (Afl)<input type="number" required min="0.01" max={limit / 100} step="0.01" value={amount} onChange={e => setAmount(e.target.value)} /></label>
          {operation === 'edit' ? <label>Received on<input type="date" required max={arubaDate()} value={date} onChange={e => setDate(e.target.value)} /></label>
            : <p>Refund date · {arubaDate()} (Aruba)</p>}
          <label>Method<select value={method} onChange={e => setMethod(e.target.value)}>{Object.entries(methodLabel).map(([id,label]) => <option key={id} value={id}>{label}</option>)}</select></label>
          <label>Reference<input required={operation === 'refund' || method !== 'cash'} maxLength={180} value={reference} onChange={e => setReference(e.target.value)} /></label>
        </div>}
        <label>Reason for change<input required minLength={4} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
        {valid && cents !== null && <p aria-live="polite">New outstanding balance · {money((doc.balanceCents || 0) +
          (operation === 'refund' ? cents : receipt.amountCents - cents))}</p>}
        {operation !== 'edit' && <label style={{display:'flex',alignItems:'center'}}>
          <input type="checkbox" style={{width:'auto'}} required checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
          {operation === 'refund' ? 'I confirm that the customer received the refund.' : 'I confirm this entry was recorded in error.'}
        </label>}
        <div className={styles.actions}>
          <button type="submit" disabled={!enabled} className="btn primary">{operation === 'void' ? 'Confirm Void' : operation === 'refund' ? 'Confirm Deposit Refund' : 'Save Correction'}</button>
          <button type="button" className="btn" onClick={() => open('')}>Cancel</button>
        </div>
      </fieldset>
    </form>}
  </div>;
}
