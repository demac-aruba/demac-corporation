'use client';

import { useState, type FormEvent } from 'react';
import { commercialRequest } from '@/lib/commercial-workspace';
import { getInventorySnapshot, type InventoryLocation, type InventoryRoll } from '@/lib/inventory-authority';
import { rollLabel, stockByRoll } from '@/lib/inventory-rolls';
import {
  arubaDate,
  availableCredit,
  discountTotal,
  documentLabel,
  methodLabel,
  money,
  parseAfl,
  saleQuantity,
  saleRate,
  statusLabel,
  type CommercialDocument,
  type SaleLine,
  type SourceReceipt,
  type StockLine,
} from './documents-types';
import { InvoiceAdjustments } from './documents-adjustments';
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
type Access = { canSell: boolean; canManageStock: boolean; canClassify: boolean; canDiscount: boolean };
export type DocumentAccess = Access;
type Shared = { locked: boolean; onSubmit: SubmitCommand };
type StockSource = InventoryLocation & ReturnType<typeof stockByRoll>;

// A reservation must fit on a single roll. Combining remnants here would make
// the technician's reported cut impossible to trace back to the correct roll.
function canCut(roll: InventoryRoll, quantity: number) {
  return !roll.reservationId && !roll.reservedQuantity && roll.remaining >= quantity;
}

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
  const [locations, setLocations] = useState<StockSource[]>([]),
    [rollChoice, setRollChoice] = useState(''),
    [loading, setLoading] = useState(false),
    [error, setError] = useState('');
  const [note, setNote] = useState('');
  const status = stock?.status;
  const credited = line.totalCents > 0 && availableCredit(document, line) === 0;
  const units = line.inventoryUnit ? saleQuantity(line) : line.quantity + ' uds.';
  const source = locations.find((option) => option.id === location);
  const roll = source?.rolls.find((candidate) => rollChoice === 'roll/' + candidate.id);
  const loose = source && (!source.rolls.length || rollChoice === 'loose');
  const fits = source && (loose ? source.looseAvailable >= line.quantity : roll && canCut(roll, line.quantity));
  async function start(action: string) {
    setError('');
    setLocation('');
    setLocations([]);
    setRollChoice('');
    setNote('');
    setOperation(action);
    if (action === 'reserve') {
      setLoading(true);
      try {
        const snapshot = await getInventorySnapshot();
        const item = snapshot.items.find(
          (v) => v.id === line.catalogItemId && v.itemKind === 'product' && v.active,
        );
        if (item) {
          const options = snapshot.locations
            .filter((l) => l.active && !l.readOnly && item.balances[l.id])
            .map((l) => ({ ...l, ...stockByRoll(item, l.id) }));
          const eligible = options.filter(
            (o) => o.available >= line.quantity &&
              (o.looseAvailable >= line.quantity || o.rolls.some((r) => canCut(r, line.quantity))),
          );
          if (!eligible.length && options.some((o) => o.rolls.length && o.available >= line.quantity))
            setError('Ningún rollo libre cubre esta cantidad por sí solo. Revisa las reservas y los cortes por línea.');
          setLocations(eligible);
        }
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
      if (operation === 'reserve' && !fits) throw Error('Elige una ubicación y un origen con cantidad suficiente.');
      await onSubmit('update_invoice_stock', {
        invoiceId: document.id,
        lineId: line.id,
        operation,
        expectedStockVersion: stock?.version || 0,
        ...(operation === 'reserve'
          ? { locationId: location, ...(roll ? { rollId: roll.id } : {}) }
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
        {line.label} · {units}
      </strong>
      <span>
        {status === 'reserved'
          ? 'Reservado'
          : status === 'delivered'
            ? 'Entregado'
            : status === 'released'
              ? 'Reserva liberada'
              : credited ? 'Línea acreditada por completo' : 'Por reservar'}
        {stock?.locationId && ' · ' + stock.locationId}
        {stock?.rollId && ' · Rollo ' + stock.rollId}
        {stock?.recipient && ' · ' + stock.recipient}
      </span>
      {status === 'delivered' && stock?.movementId && (
        <small style={{ overflowWrap: 'anywhere' }}>ID de entrega para Inventario · {stock.movementId}</small>
      )}
      {status === 'delivered' && stock?.rollId && stock.rollRemaining != null && (
        <span>
          Saldo del rollo después de esta entrega · {saleQuantity({ quantity: stock.rollRemaining, inventoryUnit: 'm' })}
        </span>
      )}
      {editable && !credited && status !== 'delivered' && (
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
              <>
                <label>
                  Ubicación con {units} disponibles
                  <select
                    aria-label={`Ubicación con ${units} disponibles`}
                    required
                    value={location}
                    onChange={(e) => {
                      setLocation(e.target.value);
                      setRollChoice('');
                    }}
                  >
                    <option value="">
                      {loading
                        ? 'Consultando inventario…'
                        : locations.length
                          ? 'Seleccionar ubicación'
                          : 'Sin ubicación disponible'}
                    </option>
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>{l.name}</option>
                    ))}
                  </select>
                </label>
                {source && source.rolls.length > 0 && (
                  <label>
                    Rollo utilizado
                    <select
                      aria-label="Rollo utilizado"
                      value={rollChoice}
                      required
                      onChange={(e) => setRollChoice(e.target.value)}
                    >
                      <option value="">Seleccionar origen de los metros</option>
                      {source.rolls.map((r) => (
                        <option key={r.id} value={'roll/' + r.id} disabled={!canCut(r, line.quantity)}>
                          {rollLabel(r)}
                          {r.reservationId || r.reservedQuantity
                            ? ' · Reservado'
                            : r.remaining < line.quantity ? ' · Insuficiente' : ''}
                        </option>
                      ))}
                      {source.looseAvailable >= line.quantity && (
                        <option value="loose">
                          Metros sueltos · {saleQuantity({ quantity: source.looseAvailable, inventoryUnit: 'm' })}
                        </option>
                      )}
                    </select>
                  </label>
                )}
                {roll && fits && (
                  <p className={styles.notice} role="status">
                    Al entregar {units} quedarán {saleQuantity({
                      quantity: (Math.round(roll.remaining * 1000) - Math.round(line.quantity * 1000)) / 1000,
                      inventoryUnit: 'm',
                    })} en el rollo de {roll.capacity} m.
                  </p>
                )}
              </>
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
              <button type="submit" className="btn primary" disabled={operation === 'reserve' && !fits}>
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
  const estimate = doc.type === 'estimate';
  const discountCents = discountTotal(doc.lines);
  const amountCents = parseAfl(amount);
  const canCollect =
    access.canSell &&
    !doc.sourceAppointmentId &&
    !result.paymentWarning &&
    (estimate ? doc.status === 'approved' : doc.status === 'issued') &&
    summary && summary.balanceCents > 0;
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
      if (mode === 'payment') {
        if (!canCollect || !summary || !amountCents || amountCents > summary.balanceCents)
          throw Error('Ingresa un importe positivo que no supere el saldo, con hasta dos decimales.');
        await onSubmit(estimate ? 'record_estimate_payment' : 'record_invoice_payment', {
          ...(estimate ? { estimateId: doc.id } : { invoiceId: doc.id }),
          expectedVersion: doc.version,
          amount: (amountCents / 100).toFixed(2),
          method,
          reference,
          receivedDate: paidDate,
        });
      }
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
    setAmount('');
    setMethod('cash');
    setPaidDate(arubaDate());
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
              {discountCents > 0 && <th>Descuento</th>}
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
                <td>{saleQuantity(l)}</td>
                <td>{saleRate(l)}</td>
                {discountCents > 0 && <td>{l.discountCents ? money(l.discountCents) : '—'}</td>}
                <td>{money(l.totalCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className={styles.summary}>
        {discountCents > 0 && (
          <span>Subtotal {money(doc.totalCents + discountCents)} · Descuentos −{money(discountCents)}</span>
        )}
        <strong>Total {money(doc.totalCents)}</strong>
        {!!doc.creditedCents && (
          <>
            <span>Notas de crédito −{money(doc.creditedCents)}</span>
            <strong>Venta neta {money(doc.totalCents - doc.creditedCents)}</strong>
          </>
        )}
        {summary && (
          <>
            <span>{estimate ? 'Anticipos' : 'Recibido'} {money(summary.receivedCents)}</span>
            {!!doc.refundedCents && <span>Reembolsado {money(doc.refundedCents)}</span>}
            {!!doc.refundDueCents && <strong>Por devolver {money(doc.refundDueCents)}</strong>}
            {estimate && doc.status === 'converted' ? (
              <p>Consulta el saldo actual en la factura vinculada.</p>
            ) : (
              <strong>
                {summary.balanceCents < 0 ? 'Crédito' : 'Saldo'} {money(Math.abs(summary.balanceCents))}
              </strong>
            )}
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
          <>
            <button
              type="button"
              className="btn"
              disabled={locked || (discountCents > 0 && !access.canDiscount)}
              onClick={edit}
            >
              Editar cotización
            </button>
            {discountCents > 0 && !access.canDiscount && (
              <small>Solo Finanzas o Dirección pueden editar una cotización con descuento.</small>
            )}
          </>
        )}
        {access.canSell && doc.type === 'estimate' && doc.status === 'issued' && (
          <button type="button" disabled={locked} className="btn primary" onClick={() => open('approve')}>
            Registrar aprobación
          </button>
        )}
        {access.canSell && doc.type === 'estimate' && doc.status === 'approved' && (
          <button
            type="button"
            className="btn primary"
            disabled={locked || !summary || !!result.paymentWarning}
            onClick={() => open('convert')}
          >
            Convertir en factura
          </button>
        )}
        {canCollect && (
          <button
            type="button"
            className={estimate ? 'btn' : 'btn primary'}
            disabled={locked}
            onClick={() => open('payment')}
          >
            {estimate ? 'Registrar anticipo' : 'Registrar pago'}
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
            {mode === 'convert' && summary && summary.receivedCents > 0 && (
              <p className={styles.notice}>
                Se aplicarán {money(summary.receivedCents)} en anticipos sin registrar un nuevo cobro.
                {' '}Saldo de la factura {money(summary.balanceCents)}.
              </p>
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
            {mode === 'payment' && estimate && (
              <p className={styles.notice}>
                El anticipo entra en Cash en la fecha de cobro. Queda pendiente de distribución hasta emitir la factura.
              </p>
            )}
            {mode === 'payment' && (
              <div className={styles.grid}>
                <label>
                  Importe en Afl
                  <input
                    type="number"
                    inputMode="decimal"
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
                    maxLength={180}
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                  />
                </label>
              </div>
            )}
            {mode === 'payment' && summary && amountCents !== null && amountCents > 0 && (
              <p aria-live="polite">
                {amountCents > summary.balanceCents
                  ? 'El importe supera el saldo pendiente.'
                  : 'Saldo después del cobro ' + money(summary.balanceCents - amountCents)}
              </p>
            )}
            <div className={styles.actions}>
              <button className="btn primary" type="submit">
                {mode === 'convert'
                  ? 'Emitir factura'
                  : mode === 'payment'
                    ? (estimate ? 'Confirmar anticipo' : 'Confirmar pago')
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
          <h3>{estimate ? 'Anticipos registrados' : 'Pagos registrados'}</h3>
          {receipts.map((r) => (
            <p key={r.id}>
              {r.status === 'voided' && 'ANULADO · '}
              {r.number && r.number + ' · '}
              {!estimate && r.estimateId && 'Anticipo · '}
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
      {!estimate && !doc.sourceAppointmentId && (
        <InvoiceAdjustments
          document={doc}
          stock={result.stock}
          editable={access.canClassify && !mode && !!summary && !result.paymentWarning}
          locked={locked}
          onSubmit={onSubmit}
        />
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
