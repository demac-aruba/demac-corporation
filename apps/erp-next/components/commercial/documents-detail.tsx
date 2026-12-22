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
  invoiceDueDate,
  paymentStatus,
  type CommercialDocument,
  type SaleLine,
  type SourceReceipt,
  type StockLine,
} from './documents-types';
import { PaymentReview } from './payment-review';
import { VoidCustomerPayment } from './customer-payment';
import { InvoiceAdjustments } from './documents-adjustments';
import { DocumentActions, type NextAction } from './document-actions';
import type { SubmitCommand } from './documents-editor';
import styles from './documents.module.css';

export type DocumentRead = {
  document: CommercialDocument;
  canEditInvoice?: boolean;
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
  const units = saleQuantity({ quantity: line.quantity, inventoryUnit: line.inventoryUnit || 'unit' });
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
            setError('No available roll can cover this quantity. Review reservations and cuts for each line.');
          setLocations(eligible);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not check stock by location.');
      } finally {
        setLoading(false);
      }
    }
  }
  async function confirm(event: FormEvent) {
    event.preventDefault();
    setError('');
    try {
      if (operation === 'reserve' && !fits) throw Error('Select a location and a source with enough stock.');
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
      setError(e instanceof Error ? e.message : 'Refresh the inventory line.');
    }
  }
  return (
    <div className={styles.entry}>
      <strong>
        {line.label} · {units}
      </strong>
      <span>
        {status === 'reserved'
          ? 'Reserved'
          : status === 'delivered'
            ? 'Delivered'
            : status === 'released'
              ? 'Reservation released'
              : credited ? 'Line fully credited' : 'Awaiting reservation'}
        {stock?.locationId && ' · ' + stock.locationId}
        {stock?.rollId && ' · Roll ' + stock.rollId}
        {stock?.recipient && ' · ' + stock.recipient}
      </span>
      {status === 'delivered' && stock?.movementId && (
        <small style={{ overflowWrap: 'anywhere' }}>Inventory delivery ID · {stock.movementId}</small>
      )}
      {status === 'delivered' && stock?.rollId && stock.rollRemaining != null && (
        <span>
          Remaining on roll after delivery · {saleQuantity({ quantity: stock.rollRemaining, inventoryUnit: 'm' })}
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
                Deliver Items
              </button>
              <button
                type="button"
                className="btn"
                disabled={locked || loading}
                onClick={() => void start('release')}
              >
                Release Reservation
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn"
              disabled={locked || loading}
              onClick={() => void start('reserve')}
            >
              Reserve Stock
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
                  Location with {units} available
                  <select
                    aria-label={`Location with ${units} available`}
                    required
                    value={location}
                    onChange={(e) => {
                      setLocation(e.target.value);
                      setRollChoice('');
                    }}
                  >
                    <option value="">
                      {loading
                        ? 'Checking inventory…'
                        : locations.length
                          ? 'Select a location'
                          : 'No location available'}
                    </option>
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>{l.name}</option>
                    ))}
                  </select>
                </label>
                {source && source.rolls.length > 0 && (
                  <label>
                    Roll used
                    <select
                      aria-label="Roll used"
                      value={rollChoice}
                      required
                      onChange={(e) => setRollChoice(e.target.value)}
                    >
                      <option value="">Select a source for this length</option>
                      {source.rolls.map((r) => (
                        <option key={r.id} value={'roll/' + r.id} disabled={!canCut(r, line.quantity)}>
                          {rollLabel(r)}
                          {r.reservationId || r.reservedQuantity
                            ? ' · Reserved'
                            : r.remaining < line.quantity ? ' · Insufficient stock' : ''}
                        </option>
                      ))}
                      {source.looseAvailable >= line.quantity && (
                        <option value="loose">
                          Loose stock · {saleQuantity({ quantity: source.looseAvailable, inventoryUnit: 'm' })}
                        </option>
                      )}
                    </select>
                  </label>
                )}
                {roll && fits && (
                  <p className={styles.notice} role="status">
                    Delivering {units} will leave {saleQuantity({
                      quantity: (Math.round(roll.remaining * 1000) - Math.round(line.quantity * 1000)) / 1000,
                      inventoryUnit: 'm',
                    })} on the {roll.capacity} m roll.
                  </p>
                )}
              </>
            ) : (
              <label>
                {operation === 'deliver' ? 'Received by' : 'Reason for release'}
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
                  ? 'Confirm Delivery'
                  : operation === 'reserve'
                    ? 'Confirm Reservation'
                    : 'Confirm Release'}
              </button>
              <button type="button" className="btn" onClick={() => setOperation('')}>
                Cancel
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
  schedule,
  nextAction,
}: Shared & { result: DocumentRead; access: Access; reload: () => void; edit: () => void; schedule?: () => void; nextAction?: NextAction }) {
  const doc = result.document;
  const canConvert = access.canSell && doc.type === 'estimate' && !doc.invoiceId && !result.paymentWarning &&
    (doc.status === 'issued' || (doc.status === 'approved' && !!result.paymentSummary));
  const startConversion = canConvert && nextAction === 'convert';
  const [continueConversion, setContinueConversion] = useState(startConversion);
  const [reference, setReference] = useState(''),
    [invoiceDate, setInvoiceDate] = useState(arubaDate),
    [due, setDue] = useState('');
  const [amount, setAmount] = useState(''),
    [method, setMethod] = useState('cash'),
    [paidDate, setPaidDate] = useState(arubaDate);
  const [mode, setMode] = useState<'payment' | 'convert' | 'approve' | ''>(
    startConversion ? doc.status === 'approved' ? 'convert' : 'approve' : ''),
    [error, setError] = useState('');
  const [extraReceipts, setExtra] = useState<SourceReceipt[]>([]),
    [receiptCursor, setCursor] = useState(result.nextReceiptCursor || ''),
    [loadingReceipts, setLoadingReceipts] = useState(false);
  const summary = result.paymentSummary;
  const estimate = doc.type === 'estimate';
  const invoiceDue = due || invoiceDueDate(invoiceDate, doc.terms);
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
      setError(e instanceof Error ? e.message : 'Could not load the history.');
    } finally {
      setLoadingReceipts(false);
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (locked || !access.canSell || (mode === 'convert' && (!canConvert || doc.status !== 'approved'))) return;
    setError('');
    try {
      if (mode === 'approve')
        await onSubmit('approve_estimate', {
          estimateId: doc.id,
          expectedVersion: doc.version,
          approvalReference: reference,
        }, continueConversion ? 'convert' : undefined);
      if (mode === 'convert')
        await onSubmit('convert_estimate', {
          estimateId: doc.id,
          expectedVersion: doc.version,
          date: invoiceDate,
          dueDate: invoiceDue,
        });
      if (mode === 'payment') {
        if (!canCollect || !summary || !amountCents || amountCents > summary.balanceCents)
          throw Error('Enter a positive amount up to the outstanding balance, with no more than two decimal places.');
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
      setError(e instanceof Error ? e.message : 'Could not complete the operation.');
    }
  }
  function open(newMode: typeof mode, converting = false) {
    setContinueConversion(converting);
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
            {documentLabel[doc.type]} · {paymentStatus({ ...doc, ...summary, paymentWarning: result.paymentWarning })}
          </p>
        </div>
        <div className={styles.actions}>
          <button className="btn" type="button" disabled={locked} onClick={reload}>
            Refresh
          </button>
          <DocumentActions issued={doc} disabled={locked} canSell={access.canSell} startSharing={nextAction === 'share'}
            startOutput={nextAction === 'output'} />
        </div>
      </header>
      <div className={styles.meta}>
        <span>
          Customer<strong>{doc.customerName}</strong>
        </span>
        {doc.propertyName && (
          <span>
            Property<strong>{doc.propertyName}</strong>
          </span>
        )}
        <span>
          Issue date<strong>{doc.date}</strong>
        </span>
        {doc.dueDate && (
          <span>
            {doc.type === 'invoice' ? 'Due date' : 'Valid until'}
            <strong>{doc.dueDate}</strong>
          </span>
        )}
      </div>
      <div className={styles.scroll}>
        <table>
          <thead>
            <tr>
              <th>Item</th>
              {access.canClassify && <th>Income account</th>}
              <th>Qty.</th>
              <th>Price</th>
              {discountCents > 0 && <th>Discount</th>}
              <th>Amount</th>
            </tr>
          </thead>
          <tbody>
            {doc.lines.map((l) => (
              <tr key={l.id}>
                <td>
                  {l.label}
                  {l.description && <small>{l.description}</small>}
                </td>
                {access.canClassify && <td>{l.account ? l.account.code + ' · ' + l.account.name : l.accountId}</td>}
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
          <span>Subtotal {money(doc.totalCents + discountCents)} · Discounts −{money(discountCents)}</span>
        )}
        <strong>Total {money(doc.totalCents)}</strong>
        {!!doc.creditedCents && (
          <>
            <span>Credit notes −{money(doc.creditedCents)}</span>
            <strong>Net sales {money(doc.totalCents - doc.creditedCents)}</strong>
          </>
        )}
        {summary && (
          <>
            <span>{estimate ? 'Deposits' : 'Received'} {money(summary.receivedCents)}</span>
            {!!doc.refundedCents && <span>Refunded {money(doc.refundedCents)}</span>}
            {!!doc.refundDueCents && <strong>Refund due {money(doc.refundDueCents)}</strong>}
            {estimate && doc.status === 'converted' ? (
              <p>See the linked invoice for the current balance.</p>
            ) : (
              <strong>
                {summary.balanceCents < 0 ? 'Credit' : 'Balance'} {money(Math.abs(summary.balanceCents))}
              </strong>
            )}
          </>
        )}
        {result.paymentWarning && <p>{result.paymentWarning}</p>}
      </div>
      {doc.terms && <p>{doc.terms}</p>}
      {doc.approvalReference && <p>Approval · {doc.approvalReference}</p>}
      {doc.sourceEstimateId && (
        <a href={'/estimates/?id=' + encodeURIComponent(doc.sourceEstimateId)}>View Original Estimate</a>
      )}
      {doc.invoiceId && (
        <a href={'/invoices/?id=' + encodeURIComponent(doc.invoiceId)}>View Linked Invoice</a>
      )}
      {doc.sourceAppointmentId && (
        <p>Linked appointment · {doc.sourceAppointmentId}. Record additional payments from the appointment.</p>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      <div className={styles.actions}>
        {schedule && (
          <button type="button" className="btn" disabled={locked || !!mode} onClick={schedule}>
            Schedule Appointment
          </button>
        )}
        {access.canSell && doc.status === 'issued' && (estimate || result.canEditInvoice) && (
          <>
            <button
              type="button"
              className="btn"
              disabled={locked || !!mode || (discountCents > 0 && !access.canDiscount)}
              onClick={edit}
            >
              Edit {documentLabel[doc.type]}
            </button>
            {discountCents > 0 && !access.canDiscount && (
              <small>Only Finance or Management can edit a discounted {doc.type}.</small>
            )}
          </>
        )}
        {access.canSell && doc.type === 'estimate' && doc.status === 'issued' && (
          <button type="button" disabled={locked} className="btn primary" onClick={() => open('approve')}>
            Record Approval
          </button>
        )}
        {access.canSell && estimate && !doc.invoiceId && doc.status !== 'converted' && (
          <button
            type="button"
            className="btn primary"
            disabled={locked || !canConvert}
            onClick={() => open(doc.status === 'approved' ? 'convert' : 'approve', true)}
          >
            Convert to Invoice
          </button>
        )}
        {canCollect && (
          <button
            type="button"
            className={estimate ? 'btn' : 'btn primary'}
            disabled={locked}
            onClick={() => open('payment')}
          >
            {estimate ? 'Record Deposit' : 'Record Payment'}
          </button>
        )}
      </div>
      {mode && (
        <form onSubmit={submit}>
          <fieldset disabled={locked} className={styles.fields}>
            {mode === 'approve' && continueConversion && <p className={styles.notice}>
              Record the customer’s approval to continue. You will confirm the invoice date and total next.
            </p>}
            {mode === 'approve' && (
              <label>
                Customer approval reference
                <input
                  required
                  pattern=".*\S.*"
                  maxLength={400}
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                />
              </label>
            )}
            {mode === 'convert' && <strong>Invoice total {money(doc.totalCents)} · {doc.customerName}</strong>}
            {mode === 'convert' && summary && summary.receivedCents > 0 && (
              <p className={styles.notice}>
                The invoice will apply {money(summary.receivedCents)} in deposits without recording a new payment.
                {' '}Invoice balance {money(summary.balanceCents)}.
              </p>
            )}
            {mode === 'convert' && (
              <div className={styles.grid}>
                <label>
                  Invoice date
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
                  Due date
                  <input type="date" min={invoiceDate} value={invoiceDue} onChange={(e) => setDue(e.target.value)} />
                </label>
              </div>
            )}
            {mode === 'payment' && estimate && (
              <p className={styles.notice}>
                The deposit enters Cash on the payment date. It remains unallocated until you issue the invoice.
              </p>
            )}
            {mode === 'payment' && (
              <div className={styles.grid}>
                <label>
                  Amount in Afl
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
                  Payment date
                  <input
                    type="date"
                    max={arubaDate()}
                    required
                    value={paidDate}
                    onChange={(e) => setPaidDate(e.target.value)}
                  />
                </label>
                <label>
                  Payment method
                  <select aria-label="Payment method" value={method} onChange={(e) => setMethod(e.target.value)}>
                    {Object.entries(methodLabel).map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Reference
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
                  ? 'The amount exceeds the outstanding balance.'
                  : 'Balance after payment ' + money(summary.balanceCents - amountCents)}
              </p>
            )}
            <div className={styles.actions}>
              <button className="btn primary" type="submit">
                {mode === 'convert'
                  ? 'Issue Invoice'
                  : mode === 'payment'
                    ? (estimate ? 'Confirm Deposit' : 'Confirm Payment')
                    : 'Confirm Approval'}
              </button>
              <button className="btn" type="button" onClick={() => setMode('')}>
                Cancel
              </button>
            </div>
          </fieldset>
        </form>
      )}
      {receipts.length > 0 && (
        <div>
          <h3>{estimate ? 'Recorded Deposits' : 'Recorded Payments'}</h3>
          {receipts.map((r) => (
            <div className={styles.entry} key={[doc.id,doc.version,r.id].join('/')}>
              <p>
                {r.status === 'voided' && 'VOID · '}
                {r.number && r.number + ' · '}
                {r.kind === 'deposit_refund' ? 'Deposit refund · ' : !estimate && r.estimateId && 'Deposit · '}
                {r.date} · {methodLabel[r.method] || r.method} · {money(r.amountCents)}
                {r.reference && ' · ' + r.reference}
                {r.paymentGroupId && ' · Part of a customer payment for ' + money(r.groupTotalCents || 0)}
                {r.reviewCount && r.status !== 'voided' ? ' · Corrected' : ''}
              </p>
              {access.canClassify && !doc.sourceAppointmentId && !result.paymentWarning && r.kind !== 'deposit_refund' && <>
                <PaymentReview doc={doc} receipt={r} locked={locked || !!mode} onSubmit={onSubmit} />
                {r.paymentGroupId && r.status === 'recorded' && <VoidCustomerPayment receipt={r} locked={locked || !!mode} onSubmit={onSubmit} />}
              </>}
            </div>
          ))}
          {receiptCursor && (
            <button
              type="button"
              className="btn"
              disabled={loadingReceipts}
              onClick={() => void nextReceipts()}
            >
              Load More Payments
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
          <h3>Product Delivery</h3>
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
