'use client';

import { useState, type FormEvent } from 'react';
import { adjustmentLabel, availableCredit, methodLabel, money, parseAfl, saleQuantity,
  type CommercialDocument, type StockLine } from './documents-types';
import type { SubmitCommand } from './documents-editor';
import { printCommercialDocument } from './documents-print';
import styles from './documents.module.css';

type Props = {
  document: CommercialDocument;
  stock: StockLine[];
  editable: boolean;
  locked: boolean;
  onSubmit: SubmitCommand;
};

export function InvoiceAdjustments({ document: doc, stock, editable, locked, onSubmit }: Props) {
  const [mode, setMode] = useState<'credit' | 'refund' | ''>(''),
    [error, setError] = useState(''),
    [reference, setReference] = useState(''),
    [reason, setReason] = useState(''),
    [method, setMethod] = useState('transfer'),
    [refund, setRefund] = useState(''),
    [executed, setExecuted] = useState(false),
    [returns, setReturns] = useState<Record<string, string>>({}),
    [values, setValues] = useState<Record<string, string>>({});
  const credit = mode === 'credit';
  const due = doc.refundDueCents ?? 0;
  const options = doc.lines.map(line => ({
    line, max: availableCredit(doc, line),
    reserved: stock.some(s => s.lineId === line.id && s.status === 'reserved'),
    delivered: stock.some(s => s.lineId === line.id && s.status === 'delivered'),
    returnMovementId: returns[line.id]?.trim(),
    cents: parseAfl(values[line.id] || '0'),
  })).filter(option => option.max > 0);
  const lines = options.flatMap(({ line, cents, returnMovementId }) => cents ? [{
    lineId: line.id, amountCents: cents, ...(returnMovementId ? { returnMovementId } : {}),
  }] : []);
  const amount = credit ? lines.reduce((n, line) => n + line.amountCents, 0) : parseAfl(refund);
  const valid = amount && amount > 0 && (credit
    ? options.every(({ cents, max, reserved, delivered, returnMovementId }) =>
      cents != null && cents <= max && !(cents && reserved) && (!returnMovementId || (delivered && cents)))
    : amount <= due);
  const signedBalance = (doc.balanceCents ?? 0) - due + (credit ? -1 : 1) * (amount ?? 0);
  const ready = valid && reason.trim() && reference.trim() && (credit || executed);
  function start(next: typeof mode) {
    setError('');
    setMethod('transfer');
    setRefund('');
    setReason('');
    setReference('');
    setExecuted(false);
    setValues({});
    setReturns({});
    setMode(next);
  }
  async function confirm(event: FormEvent) {
    event.preventDefault();
    if (!editable || locked || !mode || !ready) return;
    setError('');
    try {
      await onSubmit(credit ? 'issue_credit_note' : 'record_invoice_refund', {
        invoiceId: doc.id, expectedVersion: doc.version, amountCents: amount,
        reason: reason.trim(), reference: reference.trim(),
        ...(credit ? { lines } : { method, executed }),
      });
      start('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not confirm the adjustment.');
    }
  }
  if (!editable && !doc.adjustments?.length) return null;
  return (
    <div className={styles.entry}>
      <h3>Credit Notes and Refunds</h3>
      {doc.adjustments?.map(event => (
        <div key={event.id} className={styles.entry} style={{ overflowWrap: 'anywhere' }}>
          <div className={styles.actions}>
            <strong>{adjustmentLabel(event)} · {event.number} · {money(event.amountCents)}</strong>
            <button type="button" className={styles.link} disabled={locked}
              onClick={() => void printCommercialDocument(doc.id, event.id).catch(e =>
                setError(e instanceof Error ? e.message : 'Could not print the document.'))}>
              Print Receipt
            </button>
          </div>
          <p>{event.date} · {event.createdBy} · {event.method && methodLabel[event.method] + ' · '}{event.reference}</p>
          <p>{event.reason}</p>
          {event.lines?.map(item => (
            <small key={item.lineId}>
              {doc.lines.find(line => line.id === item.lineId)?.label} · {money(item.amountCents)}
              {item.returnMovementId && item.returnedQuantity && <> · Return {item.returnMovementId} · {saleQuantity({
                quantity: item.returnedQuantity,
                inventoryUnit: doc.lines.find(line => line.id === item.lineId)?.inventoryUnit,
              })}</>}
            </small>
          ))}
        </div>
      ))}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {editable && !mode && (
        <div className={styles.actions}>
          {options.length > 0 && (
            <button className="btn" disabled={locked} type="button" onClick={() => start('credit')}>
              New Credit Note
            </button>
          )}
          {due > 0 && (
            <button className="btn" disabled={locked} type="button" onClick={() => start('refund')}>
              Record Refund
            </button>
          )}
        </div>
      )}
      {editable && mode && (
        <form onSubmit={confirm}>
          <fieldset className={styles.fields} disabled={locked}>
            {credit ? (
              <>
                <p>A credit note reduces the sale amount and preserves the original invoice. Record any physical return in Inventory and record the refund separately.</p>
                <button className="btn" type="button" disabled={options.some(item => item.reserved)}
                  onClick={() => setValues(Object.fromEntries(options.map(({ line, max }) => [line.id, (max / 100).toFixed(2)])))}>
                  Credit the full remaining amount
                </button>
                <div className={styles.grid}>
                  {options.map(({ line, max, reserved, delivered }) => (
                    <div key={line.id} className={styles.fields}>
                      <label>
                        {line.label} · {saleQuantity(line)}
                        <small>{reserved ? 'Resolve the stock reservation before issuing credit.' : 'Up to ' + money(max)}</small>
                        <input type="number" inputMode="decimal" min="0" max={max / 100} step=".01"
                          aria-label={'Credit ' + line.label + ' in Afl'} placeholder="0.00"
                          value={values[line.id] ?? ''} disabled={reserved}
                          onChange={e => setValues({ ...values, [line.id]: e.target.value })} />
                      </label>
                      {delivered && (
                        <label>
                          Inventory return ID (optional)
                          <input maxLength={180} value={returns[line.id] ?? ''} placeholder="IM-…"
                            onChange={e => setReturns({ ...returns, [line.id]: e.target.value })} />
                          <small>Use the return movement ID from Inventory. Leave blank for a price adjustment.</small>
                        </label>
                      )}
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <>
                <p>Record only refunds already paid to the customer. The ERP does not transfer money.</p>
                <div className={styles.grid}>
                  <label>
                    Refund in Afl
                    <input type="number" inputMode="decimal" min=".01" step=".01" max={due / 100} required
                      value={refund} onChange={e => setRefund(e.target.value)} />
                  </label>
                  <label>
                    Refund method
                    <select value={method} onChange={e => setMethod(e.target.value)}>
                      {Object.entries(methodLabel).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                    </select>
                  </label>
                </div>
              </>
            )}
            <div className={styles.grid}>
              <label>
                Receipt reference
                <input required maxLength={180} value={reference} onChange={e => setReference(e.target.value)} />
              </label>
              <label>
                Reason for adjustment
                <input required maxLength={500} value={reason} onChange={e => setReason(e.target.value)} />
              </label>
            </div>
            {!!valid && amount != null && (
              <div className={styles.notice} aria-live="polite">
                <strong>{credit ? 'Credit ' : 'Refund '}{money(amount)}</strong>
                {' · '}{signedBalance < 0 ? 'Refund due ' : 'Outstanding balance '}{money(Math.abs(signedBalance))}
              </div>
            )}
            {!credit && (
              <label style={{ display: 'flex', alignItems: 'center', gap: '.6rem' }}>
                <input style={{ width: '1.15rem', minHeight: '1.15rem' }} type="checkbox" required
                  checked={executed} onChange={e => setExecuted(e.target.checked)} />
                I confirm that the customer has received the refund.
              </label>
            )}
            <div className={styles.actions}>
              <button type="submit" className="btn primary" disabled={!ready}>
                {credit ? 'Issue Credit Note' : 'Confirm Refund'}
              </button>
              <button type="button" className="btn" onClick={() => start('')}>Cancel</button>
            </div>
          </fieldset>
        </form>
      )}
    </div>
  );
}
