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
      setError(e instanceof Error ? e.message : 'No se pudo confirmar el ajuste.');
    }
  }
  if (!editable && !doc.adjustments?.length) return null;
  return (
    <div className={styles.entry}>
      <h3>Notas de crédito y reembolsos</h3>
      {doc.adjustments?.map(event => (
        <div key={event.id} className={styles.entry} style={{ overflowWrap: 'anywhere' }}>
          <div className={styles.actions}>
            <strong>{adjustmentLabel(event)} · {event.number} · {money(event.amountCents)}</strong>
            <button type="button" className={styles.link} disabled={locked}
              onClick={() => void printCommercialDocument(doc.id, event.id).catch(e =>
                setError(e instanceof Error ? e.message : 'No se pudo imprimir.'))}>
              Imprimir comprobante
            </button>
          </div>
          <p>{event.date} · {event.createdBy} · {event.method && methodLabel[event.method] + ' · '}{event.reference}</p>
          <p>{event.reason}</p>
          {event.lines?.map(item => (
            <small key={item.lineId}>
              {doc.lines.find(line => line.id === item.lineId)?.label} · {money(item.amountCents)}
              {item.returnMovementId && item.returnedQuantity && <> · Devolución {item.returnMovementId} · {saleQuantity({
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
              Nueva nota de crédito
            </button>
          )}
          {due > 0 && (
            <button className="btn" disabled={locked} type="button" onClick={() => start('refund')}>
              Registrar reembolso
            </button>
          )}
        </div>
      )}
      {editable && mode && (
        <form onSubmit={confirm}>
          <fieldset className={styles.fields} disabled={locked}>
            {credit ? (
              <>
                <p>La nota reduce la venta y conserva la factura original. Registra cualquier devolución física en Inventario y el reembolso por separado.</p>
                <button className="btn" type="button" disabled={options.some(item => item.reserved)}
                  onClick={() => setValues(Object.fromEntries(options.map(({ line, max }) => [line.id, (max / 100).toFixed(2)])))}>
                  Acreditar todo el importe restante
                </button>
                <div className={styles.grid}>
                  {options.map(({ line, max, reserved, delivered }) => (
                    <div key={line.id} className={styles.fields}>
                      <label>
                        {line.label} · {saleQuantity(line)}
                        <small>{reserved ? 'Resuelve la reserva de stock antes de acreditar.' : 'Hasta ' + money(max)}</small>
                        <input type="number" inputMode="decimal" min="0" max={max / 100} step=".01"
                          aria-label={'Acreditar ' + line.label + ' en Afl'} placeholder="0.00"
                          value={values[line.id] ?? ''} disabled={reserved}
                          onChange={e => setValues({ ...values, [line.id]: e.target.value })} />
                      </label>
                      {delivered && (
                        <label>
                          ID de devolución física (opcional)
                          <input maxLength={180} value={returns[line.id] ?? ''} placeholder="IM-…"
                            onChange={e => setReturns({ ...returns, [line.id]: e.target.value })} />
                          <small>Usa el movimiento de devolución registrado en Inventario. Deja en blanco si solo corriges el precio.</small>
                        </label>
                      )}
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <>
                <p>Este registro documenta un reembolso ya realizado. El ERP no transfiere dinero.</p>
                <div className={styles.grid}>
                  <label>
                    Reembolso en Afl
                    <input type="number" inputMode="decimal" min=".01" step=".01" max={due / 100} required
                      value={refund} onChange={e => setRefund(e.target.value)} />
                  </label>
                  <label>
                    Método de reembolso
                    <select value={method} onChange={e => setMethod(e.target.value)}>
                      {Object.entries(methodLabel).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                    </select>
                  </label>
                </div>
              </>
            )}
            <div className={styles.grid}>
              <label>
                Referencia del comprobante
                <input required maxLength={180} value={reference} onChange={e => setReference(e.target.value)} />
              </label>
              <label>
                Motivo del ajuste
                <input required maxLength={500} value={reason} onChange={e => setReason(e.target.value)} />
              </label>
            </div>
            {!!valid && amount != null && (
              <div className={styles.notice} aria-live="polite">
                <strong>{credit ? 'Crédito ' : 'Reembolso '}{money(amount)}</strong>
                {' · '}{signedBalance < 0 ? 'Por devolver ' : 'Saldo pendiente '}{money(Math.abs(signedBalance))}
              </div>
            )}
            {!credit && (
              <label style={{ display: 'flex', alignItems: 'center', gap: '.6rem' }}>
                <input style={{ width: '1.15rem', minHeight: '1.15rem' }} type="checkbox" required
                  checked={executed} onChange={e => setExecuted(e.target.checked)} />
                Confirmo que ya se devolvió el dinero al cliente.
              </label>
            )}
            <div className={styles.actions}>
              <button type="submit" className="btn primary" disabled={!ready}>
                {credit ? 'Emitir nota de crédito' : 'Confirmar reembolso'}
              </button>
              <button type="button" className="btn" onClick={() => start('')}>Cancelar</button>
            </div>
          </fieldset>
        </form>
      )}
    </div>
  );
}
