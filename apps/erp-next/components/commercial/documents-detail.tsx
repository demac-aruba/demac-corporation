'use client';

import { useState, type FormEvent } from 'react';
import { commercialRequest } from '@/lib/commercial-workspace';
import { getInventorySnapshot, type InventoryLocation } from '@/lib/inventory-authority';
import {
  arubaDate,
  documentLabel,
  methodLabel,
  money,
  statusLabel,
  type CommercialDocument,
  type SaleLine,
  type SourceReceipt,
  type StockLine,
} from './documents-types';
import { printCommercialDocument } from './documents-print';
import type { SubmitCommand } from './documents-editor';
import styles from './documents.module.css';

export type DocumentRead = {
  document: CommercialDocument;
  stock: StockLine[];
  receipts?: SourceReceipt[];
  nextReceiptCursor?: string | null;
  paymentSummary?: { receivedCents: number; balanceCents: number } | null;
  paymentWarning?: string;
};
type Access = { canSell: boolean; canManageStock: boolean; canClassify: boolean };
export type DocumentAccess = Access;
type Shared = { locked: boolean; onSubmit: SubmitCommand };

function Delivery({
  document,
  line,
  stock,
  editable,
  locked,
  onSubmit,
}: Shared & {
  document: CommercialDocument;
  line: SaleLine;
  stock?: StockLine;
  editable: boolean;
}) {
  const [operation, setOperation] = useState(''),
    [location, setLocation] = useState('');
  const [locations, setLocations] = useState<InventoryLocation[]>([]),
    [loading, setLoading] = useState(false),
    [error, setError] = useState('');
  const [note, setNote] = useState('');
  const status = stock?.status;
  async function start(action: string) {
    setError('');
    setLocation('');
    setNote('');
    setOperation(action);
    if (action === 'reserve') {
      setLoading(true);
      try {
        const snapshot = await getInventorySnapshot();
        const item = snapshot.items.find(
          (v) => v.id === line.catalogItemId && v.itemKind === 'product' && v.active,
        );
        setLocations(
          snapshot.locations.filter((l) => {
            const b = item?.balances?.[l.id];
            return l.active && !l.readOnly && b && Math.round(b.onHand * 1000) - Math.round(b.reserved * 1000) >= Math.round(line.quantity * 1000);
          }),
        );
      } catch (e) {
        setError(e instanceof Error ? e.message : 'No se pudo consultar el stock por ubicación.');
      } finally {
        setLoading(false);
      }
    }
  }
  async function confirm(event: FormEvent) {
    event.preventDefault();
    setError('');
    try {
      await onSubmit('update_invoice_stock', {
        invoiceId: document.id,
        lineId: line.id,
        operation,
        expectedStockVersion: stock?.version || 0,
        ...(operation === 'reserve'
          ? { locationId: location }
          : operation === 'deliver'
            ? { recipient: note }
            : { reason: note }),
      });
      setOperation('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Actualiza la línea de inventario.');
    }
  }
  return (
    <div className={styles.entry}>
      <strong>
        {line.label} · {line.quantity} uds.
      </strong>
      <span>
        {status === 'reserved'
          ? 'Reservado'
          : status === 'delivered'
            ? 'Entregado'
            : status === 'released'
              ? 'Reserva liberada'
              : 'Por reservar'}
        {stock?.locationId && ' · ' + stock.locationId}
        {stock?.recipient && ' · ' + stock.recipient}
      </span>
      {editable && status !== 'delivered' && (
        <div className={styles.actions}>
          {status === 'reserved' ? (
            <>
              <button
                type="button"
                className="btn"
                disabled={locked || loading}
                onClick={() => void start('deliver')}
              >
                Entregar mercancía
              </button>
              <button
                type="button"
                className="btn"
                disabled={locked || loading}
                onClick={() => void start('release')}
              >
                Liberar reserva
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn"
              disabled={locked || loading}
              onClick={() => void start('reserve')}
            >
              Reservar stock
            </button>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {operation && (
        <form onSubmit={confirm}>
          <fieldset disabled={locked || loading} className={styles.fields}>
            {operation === 'reserve' ? (
              <label>
                Ubicación con {line.quantity} uds. disponibles
                <select
                  aria-label={`Ubicación con ${line.quantity} uds. disponibles`}
                  required
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                >
                  <option value="">
                    {loading
                      ? 'Consultando inventario…'
                      : locations.length
                        ? 'Seleccionar ubicación'
                        : 'Sin ubicación disponible'}
                  </option>
                  {locations.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <label>
                {operation === 'deliver' ? 'Recibido por' : 'Motivo de liberación'}
                <input
                  required
                  maxLength={operation === 'deliver' ? 180 : 500}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
            )}
            <div className={styles.actions}>
              <button type="submit" className="btn primary">
                {operation === 'deliver'
                  ? 'Confirmar entrega'
                  : operation === 'reserve'
                    ? 'Confirmar reserva'
                    : 'Confirmar liberación'}
              </button>
              <button type="button" className="btn" onClick={() => setOperation('')}>
                Cancelar
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </div>
  );
}

export function DocumentDetail({
  result,
  access,
  locked,
  onSubmit,
  reload,
  edit,
}: Shared & { result: DocumentRead; access: Access; reload: () => void; edit: () => void }) {
  const doc = result.document;
  const [reference, setReference] = useState(''),
    [invoiceDate, setInvoiceDate] = useState(arubaDate),
    [due, setDue] = useState('');
  const [amount, setAmount] = useState(''),
    [method, setMethod] = useState('cash'),
    [paidDate, setPaidDate] = useState(arubaDate);
  const [mode, setMode] = useState<'payment' | 'convert' | 'approve' | ''>(''),
    [error, setError] = useState('');
  const [extraReceipts, setExtra] = useState<SourceReceipt[]>([]),
    [receiptCursor, setCursor] = useState(result.nextReceiptCursor || ''),
    [loadingReceipts, setLoadingReceipts] = useState(false);
  const summary = result.paymentSummary;
  const receipts = [...(result.receipts || []), ...extraReceipts];
  async function nextReceipts() {
    setLoadingReceipts(true);
    try {
      const page = await commercialRequest<{ receipts: SourceReceipt[]; nextCursor?: string }>(
        'list_invoice_payments',
        { invoiceId: doc.id, cursor: receiptCursor },
      );
      setExtra((old) => [...old, ...page.receipts]);
      setCursor(page.nextCursor || '');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo cargar el historial.');
    } finally {
      setLoadingReceipts(false);
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    try {
      if (mode === 'approve')
        await onSubmit('approve_estimate', {
          estimateId: doc.id,
          expectedVersion: doc.version,
          approvalReference: reference,
        });
      if (mode === 'convert')
        await onSubmit('convert_estimate', {
          estimateId: doc.id,
          expectedVersion: doc.version,
          date: invoiceDate,
          dueDate: due,
        });
      if (mode === 'payment')
        await onSubmit('record_invoice_payment', {
          invoiceId: doc.id,
          expectedVersion: doc.version,
          amount,
          method,
          reference,
          receivedDate: paidDate,
        });
      setMode('');
      setReference('');
      setAmount('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo completar la operación.');
    }
  }
  function open(newMode: typeof mode) {
    setError('');
    setReference('');
    setMode(newMode);
  }
  return (
    <section className={styles.panel}>
      <header className={styles.panelHead}>
        <div>
          <h2>{doc.number}</h2>
          <p>
            {documentLabel[doc.type]} · {statusLabel[doc.status]}
          </p>
        </div>
        <div className={styles.actions}>
          <button className="btn" type="button" disabled={locked} onClick={reload}>
            Actualizar
          </button>
          <button
            className="btn"
            type="button"
            disabled={locked}
            onClick={() =>
              void printCommercialDocument(doc.id).catch((e) =>
                setError(e instanceof Error ? e.message : 'No se pudo imprimir.'),
              )
            }
          >
            Imprimir / guardar PDF
          </button>
        </div>
      </header>
      <div className={styles.meta}>
        <span>
          Cliente<strong>{doc.customerName}</strong>
        </span>
        {doc.propertyName && (
          <span>
            Propiedad<strong>{doc.propertyName}</strong>
          </span>
        )}
        <span>
          Emisión<strong>{doc.date}</strong>
        </span>
        {doc.dueDate && (
          <span>
            {doc.type === 'invoice' ? 'Vencimiento' : 'Válida hasta'}
            <strong>{doc.dueDate}</strong>
          </span>
        )}
      </div>
      <div className={styles.scroll}>
        <table>
          <thead>
            <tr>
              <th>Concepto</th>
              <th>Cuenta de ingresos</th>
              <th>Cant.</th>
              <th>Precio</th>
              <th>Importe</th>
            </tr>
          </thead>
          <tbody>
            {doc.lines.map((l) => (
              <tr key={l.id}>
                <td>
                  {l.label}
                  {l.description && <small>{l.description}</small>}
                </td>
                <td>{l.account ? l.account.code + ' · ' + l.account.name : l.accountId}</td>
                <td>{l.quantity}</td>
                <td>{money(l.unitCents)}</td>
                <td>{money(l.totalCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className={styles.summary}>
        <strong>Total {money(doc.totalCents)}</strong>
        {summary && (
          <>
            <span>Recibido {money(summary.receivedCents)}</span>
            <strong>
              {summary.balanceCents < 0 ? 'Crédito' : 'Saldo'} {money(Math.abs(summary.balanceCents))}
            </strong>
          </>
        )}
        {result.paymentWarning && <p>{result.paymentWarning}</p>}
      </div>
      {doc.terms && <p>{doc.terms}</p>}
      {doc.approvalReference && <p>Aprobación · {doc.approvalReference}</p>}
      {doc.sourceEstimateId && (
        <a href={'/estimates/?id=' + encodeURIComponent(doc.sourceEstimateId)}>Ver cotización de origen</a>
      )}
      {doc.invoiceId && (
        <a href={'/invoices/?id=' + encodeURIComponent(doc.invoiceId)}>Ver factura vinculada</a>
      )}
      {doc.sourceAppointmentId && (
        <p>Cita vinculada · {doc.sourceAppointmentId}. Registra los pagos adicionales desde la cita.</p>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      <div className={styles.actions}>
        {access.canSell && doc.type === 'estimate' && doc.status === 'issued' && (
          <button type="button" className="btn" disabled={locked} onClick={edit}>
            Editar cotización
          </button>
        )}
        {access.canSell && doc.type === 'estimate' && doc.status === 'issued' && (
          <button type="button" disabled={locked} className="btn primary" onClick={() => open('approve')}>
            Registrar aprobación
          </button>
        )}
        {access.canSell && doc.type === 'estimate' && doc.status === 'approved' && (
          <button type="button" className="btn primary" disabled={locked} onClick={() => open('convert')}>
            Convertir en factura
          </button>
        )}
        {access.canSell &&
          doc.type === 'invoice' &&
          !doc.sourceAppointmentId &&
          summary &&
          summary.balanceCents > 0 && (
            <button type="button" className="btn primary" disabled={locked} onClick={() => open('payment')}>
              Registrar pago
            </button>
          )}
      </div>
      {mode && (
        <form onSubmit={submit}>
          <fieldset disabled={locked} className={styles.fields}>
            {mode === 'approve' && (
              <label>
                Referencia de la aprobación del cliente
                <input
                  required
                  maxLength={400}
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                />
              </label>
            )}
            {mode === 'convert' && (
              <div className={styles.grid}>
                <label>
                  Fecha de factura
                  <input
                    type="date"
                    value={invoiceDate}
                    max={arubaDate()}
                    min={doc.date}
                    required
                    onChange={(e) => setInvoiceDate(e.target.value)}
                  />
                </label>
                <label>
                  Vencimiento
                  <input type="date" min={invoiceDate} value={due} onChange={(e) => setDue(e.target.value)} />
                </label>
              </div>
            )}
            {mode === 'payment' && (
              <div className={styles.grid}>
                <label>
                  Importe en Afl
                  <input
                    type="number"
                    required
                    step=".01"
                    min=".01"
                    max={(summary?.balanceCents || 0) / 100}
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                  />
                </label>
                <label>
                  Fecha de cobro
                  <input
                    type="date"
                    max={arubaDate()}
                    required
                    value={paidDate}
                    onChange={(e) => setPaidDate(e.target.value)}
                  />
                </label>
                <label>
                  Método
                  <select aria-label="Método" value={method} onChange={(e) => setMethod(e.target.value)}>
                    {Object.entries(methodLabel).map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Referencia
                  <input
                    required={method !== 'cash'}
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                  />
                </label>
              </div>
            )}
            <div className={styles.actions}>
              <button className="btn primary" type="submit">
                {mode === 'convert'
                  ? 'Emitir factura'
                  : mode === 'payment'
                    ? 'Confirmar pago'
                    : 'Confirmar aprobación'}
              </button>
              <button className="btn" type="button" onClick={() => setMode('')}>
                Cancelar
              </button>
            </div>
          </fieldset>
        </form>
      )}
      {receipts.length > 0 && (
        <div>
          <h3>Pagos registrados</h3>
          {receipts.map((r) => (
            <p key={r.id}>
              {r.status === 'voided' && 'ANULADO · '}
              {r.date} · {methodLabel[r.method] || r.method} · {money(r.amountCents)}
              {r.reference && ' · ' + r.reference}
            </p>
          ))}
          {receiptCursor && (
            <button
              type="button"
              className="btn"
              disabled={loadingReceipts}
              onClick={() => void nextReceipts()}
            >
              Ver más pagos
            </button>
          )}
        </div>
      )}
      {doc.type === 'invoice' && !doc.sourceAppointmentId && doc.lines.some((l) => l.kind === 'product') && (
        <div>
          <h3>Entrega de productos</h3>
          {doc.lines
            .filter((l) => l.kind === 'product')
            .map((l) => (
              <Delivery
                key={l.id}
                document={doc}
                line={l}
                stock={result.stock?.find((s) => s.lineId === l.id)}
                editable={access.canManageStock}
                locked={locked}
                onSubmit={onSubmit}
              />
            ))}
        </div>
      )}
    </section>
  );
}
