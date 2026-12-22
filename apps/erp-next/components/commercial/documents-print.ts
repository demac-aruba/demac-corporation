import { commercialRequest } from '@/lib/commercial-workspace';
import type { DocumentRead } from './documents-detail';
import { adjustmentLabel, documentLabel, methodLabel, money, saleQuantity, saleRate, type CommercialDocument, type SourceReceipt } from './documents-types';
import type { CustomerCopy } from './document-pdf';

// Printing, downloading and sharing must reconcile the same fresh payment history.
async function readVerified(id: string, adjustmentId?: string, expected?: CommercialDocument, uid?: string) {
  const fresh = await commercialRequest<DocumentRead>('get_document', { id }, undefined, uid);
  const source = fresh.document;
  if (source.id !== id || (expected && (source.customerId !== expected.customerId ||
      source.type !== expected.type || source.version !== expected.version ||
      source.number !== expected.number || source.totalCents !== expected.totalCents))) {
    throw Error('This document changed. Refresh it before continuing.');
  }
  const receipts = [...(fresh.receipts || [])];
  let cursor = fresh.nextReceiptCursor;
  const cursors = new Set<string>();
  while (cursor) {
    if (cursors.has(cursor)) throw Error('Refresh the payment history before printing.');
    cursors.add(cursor);
    const page = await commercialRequest<{ receipts: SourceReceipt[]; nextCursor: string | null }>(
      'list_invoice_payments',
      { invoiceId: id, cursor, limit: 50 }, undefined, uid,
    );
    receipts.push(...page.receipts);
    cursor = page.nextCursor;
  }
  const estimate = source.type === 'estimate';
  const adjustment = source.adjustments?.find(event => event.id === adjustmentId);
  if (adjustmentId && !adjustment) throw Error('This receipt does not belong to this invoice.');
  const credited = source.creditedCents ?? 0, refunded = source.refundedCents ?? 0;
  const due = source.refundDueCents ?? 0;
  if ((credited || refunded) && !source.adjustments) throw Error('Review the adjustments before printing.');
  if (source.adjustments && (
    source.adjustments.some(event => event.invoiceId !== id || !Number.isSafeInteger(event.amountCents) ||
      event.amountCents <= 0 || (event.type === 'credit_note' &&
        event.lines?.reduce((n, item) => n + item.amountCents, 0) !== event.amountCents)) ||
    source.adjustments.reduce((n, item) => n + (item.type === 'credit_note' ? item.amountCents : 0), 0) !== credited ||
    source.adjustments.reduce((n, item) => n + (item.type === 'refund' ? item.amountCents : 0), 0) !== refunded
  )) throw Error('Review the adjustments before printing.');
  const summaryRequired = !estimate || source.status === 'approved' || source.status === 'converted';
  if (
    fresh.paymentWarning || source.paymentWarning ||
    (summaryRequired || receipts.length > 0 || fresh.paymentSummary) &&
    (!fresh.paymentSummary ||
      new Set(receipts.map((r) => r.id)).size !== receipts.length ||
      receipts.filter((r) => r.status === 'recorded').reduce((sum, r) => sum + r.amountCents, 0) !==
        fresh.paymentSummary.receivedCents ||
      fresh.paymentSummary.balanceCents - due !== source.totalCents - credited - fresh.paymentSummary.receivedCents + refunded)
  ) {
    throw Error('Payments need reconciliation. Refresh the document before printing.');
  }
  if (
    !source.number ||
    !source.lines?.length ||
    source.currency !== 'AWG' ||
    !Number.isSafeInteger(source.totalCents) ||
    source.lines.some(
      (line) => !Number.isSafeInteger(line.totalCents) || !Number.isSafeInteger(line.unitCents) ||
        !Number.isSafeInteger(line.discountCents ?? 0) || (line.discountCents ?? 0) < 0 ||
        (!!line.discountCents && (line.totalCents < 0 ||
          Math.round(line.unitCents * Math.round(line.quantity * 1000) / 1000) !==
            line.totalCents + line.discountCents)),
    ) ||
    source.lines.reduce((sum, line) => sum + line.totalCents, 0) !== source.totalCents
  ) {
    throw Error('Refresh the document before printing.');
  }
  return { fresh, source, adjustment, receipts, estimate, credited, refunded, due };
}

// A customer copy never includes account classifications, stock, allocation fields or internal notes.
export async function readCustomerCopy(expected: CommercialDocument, uid: string): Promise<CustomerCopy> {
  const { fresh, source, receipts, estimate, credited, refunded, due } =
    await readVerified(expected.id, undefined, expected, uid);
  const notes: string[] = [];
  let balanceCents: number | undefined;
  if (fresh.paymentSummary) {
    const summary = fresh.paymentSummary;
    if (credited) notes.push('Credit notes −' + money(credited), 'Net sales ' + money(source.totalCents - credited));
    notes.push((estimate ? 'Deposits ' : 'Received ') + money(summary.receivedCents));
    if (refunded) notes.push('Refunded ' + money(refunded));
    if (due) notes.push('Refund due ' + money(due));
    if (estimate && source.status === 'converted') notes.push('For the current balance, see invoice ' + source.invoiceId + '.');
    else balanceCents = summary.balanceCents;
    if (source.adjustments?.length) {
      notes.push('Adjustments');
      for (const item of source.adjustments)
        notes.push([adjustmentLabel(item), item.number, item.date, money(item.amountCents)].join(' · '));
    }
    if (receipts.length) notes.push(estimate ? 'Recorded Deposits' : 'Payments');
    for (const receipt of receipts) {
      notes.push([
        receipt.number,
        receipt.kind === 'deposit_refund' ? 'Deposit refund' : !estimate && receipt.estimateId ? 'Deposit' : '',
        receipt.date, methodLabel[receipt.method], receipt.reference, money(receipt.amountCents),
        receipt.status === 'voided' ? 'VOID' : '',
      ].filter(Boolean).join(' · '));
    }
  }
  return {
    draft: false, number: source.number, type: source.type, date: source.date, dueDate: source.dueDate, terms: source.terms,
    customerName: source.customerName, propertyName: source.propertyName, totalCents: source.totalCents, balanceCents, notes,
    lines: source.lines.map(line => ({
      name: line.label, description: line.description || '', quantity: saleQuantity(line), rate: saleRate(line),
      unitCents: line.unitCents, totalCents: line.totalCents, discountCents: line.discountCents || 0,
    })),
  };
}

function printWindow() {
  const popup = window.open('', '_blank');
  if (!popup) throw Error('Allow pop-ups for this tab to open the print preview.');
  popup.opener = null;
  return popup;
}

function preparePrint(popup: Window, title: string) {
  const doc = popup.document;
  doc.title = 'DEMAC ' + title;
  doc.documentElement.lang = 'en';
  const style = doc.createElement('style');
  style.textContent =
    '@page{size:letter;margin:16mm}body{font:11pt Arial,sans-serif;color:#102a46;max-width:180mm;margin:auto}h1{margin:18pt 0 6pt}h2{font-size:12pt;margin:18pt 0 5pt}p{white-space:pre-wrap;overflow-wrap:anywhere;margin:5pt 0}table{border-collapse:collapse;width:100%;margin:16pt 0}td,th{padding:6pt 3pt;border-bottom:1px solid #c6d2dd;text-align:right}td:first-child,th:first-child{text-align:left;overflow-wrap:anywhere}thead{display:table-header-group}tr{break-inside:avoid}strong{font-size:13pt}';
  doc.head.append(style);
  function add(tag: string, value: string, target: HTMLElement = doc.body) {
    const el = doc.createElement(tag);
    el.textContent = value;
    target.append(el);
    return el;
  }
  add('strong', 'DEMAC Professional Cooling Solutions V.B.A.');
  return { doc, add };
}

export async function printCommercialDocument(id: string, adjustmentId: string) {
  const popup = printWindow();
  try {
    const { source, adjustment } = await readVerified(id, adjustmentId);
    if (!adjustment) throw Error('This receipt does not belong to this invoice.');
    const { doc, add } = preparePrint(popup, adjustment.number);
    add('h1', adjustmentLabel(adjustment) + ' ' + adjustment.number);
    add('p', 'Original invoice ' + source.number + ' · ' + source.date);
    add('p', 'Adjustment date ' + adjustment.date);
    add('h2', 'Customer');
    add('p', source.customerName);
    if (source.propertyName) add('p', source.propertyName);
    if (adjustment.lines) {
      const rows = doc.createElement('table');
      doc.body.append(rows);
      const head = rows.createTHead().insertRow();
      add('th', 'Item', head);
      add('th', 'Amount credited', head);
      const body = rows.createTBody();
      for (const item of adjustment.lines) {
        const original = source.lines.find(line => line.id === item.lineId);
        if (!original) throw Error('Review the credit note lines.');
        const row = body.insertRow();
        add('td', [original.label, original.description].filter(Boolean).join(' · '), row);
        add('td', money(item.amountCents), row);
      }
    }
    if (adjustment.method) add('p', methodLabel[adjustment.method]);
    add('strong', (adjustment.type === 'credit_note' ? 'Total credited ' : 'Total refunded ') +
      money(adjustment.amountCents));
    popup.focus();
    popup.print();
  } catch (error) {
    popup.close();
    throw error;
  }
}

export function printCustomerCopy(source: CustomerCopy) {
  const popup = printWindow();
  try {
    const { doc, add } = preparePrint(popup, source.number || 'DRAFT');
    const discountCents = source.lines.reduce((total, line) => total + line.discountCents, 0);
    if (source.draft) {
      const watermark = add('div', 'DRAFT');
      watermark.style.cssText = 'position:fixed;top:45%;left:24%;transform:rotate(-28deg);font:bold 86pt Arial;color:rgba(15,55,90,.09);pointer-events:none';
    }
    add('h1', (source.draft ? 'DRAFT · ' : '') + documentLabel[source.type] + ' ' + (source.number || ''));
    add('p', 'Issue date · ' + source.date);
    if (source.dueDate)
      add('p', (source.type === 'invoice' ? 'Due date · ' : 'Valid until · ') + source.dueDate);
    add('h2', 'Customer');
    add('p', source.customerName);
    if (source.propertyName) add('p', source.propertyName);
    const table = doc.createElement('table');
    doc.body.append(table);
    const head = table.createTHead().insertRow();
    for (const name of ['Description', 'Quantity', 'Price', ...(discountCents ? ['Discount'] : []), 'Amount'])
      add('th', name, head);
    const body = table.createTBody();
    for (const line of source.lines) {
      const row = body.insertRow();
      add('td', [line.name, line.description].filter(Boolean).join(' · '), row);
      add('td', line.quantity, row);
      add('td', line.rate || money(line.unitCents), row);
      if (discountCents) add('td', line.discountCents ? money(line.discountCents) : '—', row);
      add('td', money(line.totalCents), row);
    }
    if (discountCents) {
      add('p', 'Subtotal ' + money(source.totalCents + discountCents));
      add('p', 'Discounts −' + money(discountCents));
    }
    add('strong', 'Total ' + money(source.totalCents));
    for (const note of source.notes) add('p', note);
    const balance = source.balanceCents;
    if (balance !== undefined) add('strong', (balance < 0 ? 'Credit ' : 'Balance ') + money(Math.abs(balance)));
    if (source.terms) {
      add('h2', 'Terms');
      add('p', source.terms);
    }
    popup.focus();
    popup.print();
  } catch (e) {
    popup.close();
    throw e;
  }
}
