import { commercialRequest } from '@/lib/commercial-workspace';
import type { DocumentRead } from './documents-detail';
import { adjustmentLabel, documentLabel, methodLabel, money, saleQuantity, saleRate, type CommercialDocument, type SourceReceipt } from './documents-types';
import { customerDates, customerPayments, customerText, invoiceBrand, remainingTerms, type CustomerCopy } from './document-pdf';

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

function preparePrint(popup: Window, title: string, customerCopy = false) {
  const doc = popup.document;
  doc.title = 'DEMAC ' + title;
  doc.documentElement.lang = 'en';
  const style = doc.createElement('style');
  style.textContent = customerCopy ? customerStyles :
    '@page{size:letter;margin:16mm}body{font:11pt Arial,sans-serif;color:#102a46;max-width:180mm;margin:auto}h1{margin:18pt 0 6pt}h2{font-size:12pt;margin:18pt 0 5pt}p{white-space:pre-wrap;overflow-wrap:anywhere;margin:5pt 0}table{border-collapse:collapse;width:100%;margin:16pt 0}td,th{padding:6pt 3pt;border-bottom:1px solid #c6d2dd;text-align:right}td:first-child,th:first-child{text-align:left;overflow-wrap:anywhere}thead{display:table-header-group}tr{break-inside:avoid}strong{font-size:13pt}';
  doc.head.append(style);
  function add(tag: string, value: string, target: HTMLElement = doc.body) {
    const el = doc.createElement(tag);
    el.textContent = value;
    target.append(el);
    return el;
  }
  if (!customerCopy) add('strong', 'DEMAC Professional Cooling Solutions V.B.A.');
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

const customerStyles = `
  @page { size: letter; margin: 36pt;
    @bottom-right { content: 'Page ' counter(page) ' of ' counter(pages); color: #455e78; font: 8pt Arial, sans-serif }
  }
  body { max-width: 540pt; margin: auto; color: #102a46; font: 10pt/1.42 Arial, sans-serif;
    overflow-wrap: anywhere; print-color-adjust: exact; -webkit-print-color-adjust: exact }
  header, .details, .summary, .bank { display: flex; justify-content: space-between; gap: 20pt; break-inside: avoid }
  header { border-bottom: 1.4pt solid #155fc2; padding-bottom: 14pt; align-items: center; color: #155fc2 }
  header img { display: block; width: 166pt; height: auto; max-width: 48% }
  address { font: 9pt/1.5 Arial, sans-serif; color: #334e68; text-align: right }
  h1 { font-size: 21pt; margin: 0 0 12pt; line-height: 1.1; color: #155fc2; break-after: avoid }
  h2, .bank span { font-size: 8pt; text-transform: uppercase; letter-spacing: .5pt; margin: 0 0 4pt;
    color: #455e78; font-weight: bold; break-after: avoid }
  .details { margin-top: 16pt }
  .details strong { font-size: 12pt }
  .pairs { width: 226pt; flex: none }
  .pairs > div { display: flex; justify-content: space-between; gap: 10pt; padding: 2pt 0; text-align: right }
  .details .pairs > div:not(:first-child) b { font-weight: normal }
  .pairs span { color: #455e78; flex: none }
  table { border-collapse: collapse; width: 100%; margin: 14pt 0; font-size: 9.5pt; font-variant-numeric: tabular-nums }
  thead { display: table-header-group }
  tr { break-inside: avoid }
  td, th { text-align: right; padding: 9pt 7pt; vertical-align: top }
  th { background: #deeffc; color: #1055a6 }
  td { border-bottom: 1px solid #c6d2dd }
  td:first-child, th:first-child { text-align: left }
  td:first-child { color: #334e68; white-space: pre-wrap }
  td b { font-size: 10.5pt; color: #102a46 }
  td + td, th + th { width: 1%; white-space: nowrap }
  td:last-child { font-weight: bold }
  .compact td { font-size: 9pt; line-height: 1.28; padding-block: 5pt }
  .compact td b { font-size: 10pt }
  .summary { justify-content: flex-end }
  .summary section { color: #455e78; font-size: 8.5pt }
  .summary .pairs { width: 250pt }
  .summary .pairs > div { padding: 3pt 10pt; align-items: baseline }
  .summary .pairs b { font-weight: normal }
  .summary .pairs > div:last-child { background: #e9f6ff; margin-top: 4pt; padding-block: 8pt; font-size: 11pt }
  .summary .pairs > div:last-child span { color: #102a46; font-weight: bold }
  .summary .pairs > div:last-child b { color: #155fc2; font-size: 14pt; font-weight: bold }
  article { margin-top: 14pt; font-size: 9pt; white-space: pre-wrap }
  .payment { margin: 18pt 0 0; padding: 12pt; border-left: 2pt solid #155fc2; background: #e9f6ff;
    break-inside: avoid; break-after: avoid; font-size: 9pt }
  .bank { display: grid; grid-template-columns: repeat(3, 1fr); margin-bottom: 9pt;
    border-bottom: 1px solid #c6d2dd; padding-bottom: 8pt }
  .bank span { display: block; color: #1055a6 }
  .bank b { font-size: 11pt }
  footer { display: grid; grid-template-columns: 1fr auto; font-size: 8.5pt; padding-top: 10pt; margin-top: 18pt;
    border-top: 1pt solid #c6d2dd; color: #455e78; break-inside: avoid }
  footer strong { color: #102a46 }
  footer div:last-child { grid-column: 1 / -1; margin-top: 4pt }
  @media screen { body { padding: 36pt } }
  @media print {
    td b { display: block; margin-bottom: 3pt }
    td .separator { display: none }
  }
`;

export function printCustomerCopy(source: CustomerCopy) {
  const number = source.draft ? 'Not issued' : source.number;
  if (!number) throw Error('Save the document before printing.');
  const popup = printWindow();
  try {
    const { doc, add } = preparePrint(popup, source.draft ? 'DRAFT' : number, true);
    const title = documentLabel[source.type];
    const invoice = source.type === 'invoice';
    const discountCents = source.lines.reduce((total, line) => total + line.discountCents, 0);
    const pair = (target: HTMLElement, label: string, value: string) => {
      const row = add('div', '', target);
      add('span', label, row);
      add('b', customerText(value), row);
    };
    const section = (label: string, lines: string[]) => {
      const article = add('article', '');
      add('h2', label, article);
      for (const line of lines) add('div', customerText(line), article);
    };
    if (source.draft) {
      const watermark = add('div', 'DRAFT');
      watermark.style.cssText = 'position:fixed;top:45%;left:24%;transform:rotate(-28deg);font:bold 86pt Arial;color:rgba(15,55,90,.09);pointer-events:none';
    }
    const header = add('header', '');
    const brand = doc.createElement('img');
    brand.alt = invoiceBrand.logoAlt;
    if (invoiceBrand.logoSrc) {
      brand.src = invoiceBrand.logoSrc;
      header.append(brand);
    } else {
      add('strong', invoiceBrand.logoAlt, header);
    }
    const contact = add('address', '', header);
    for (const value of [invoiceBrand.address, invoiceBrand.phone, invoiceBrand.email])
      if (value) add('div', value, contact);

    const details = add('div', '');
    details.className = 'details';
    const billTo = add('div', '', details);
    add('h1', (source.draft ? 'DRAFT · ' : '') + title.toUpperCase(), billTo);
    add('h2', invoice ? 'Bill to' : 'Prepared for', billTo);
    add('strong', customerText(source.customerName), billTo);
    if (source.propertyName) add('div', customerText(source.propertyName), billTo);
    const metadata = add('div', '', details);
    metadata.className = 'pairs';
    pair(metadata, title + ' no.', number);
    for (const field of customerDates(source)) pair(metadata, field.label, field.value);

    const table = doc.createElement('table');
    if (source.lines.length >= 3) table.className = 'compact';
    doc.body.append(table);
    const head = table.createTHead().insertRow();
    for (const name of ['Product / Service', 'Qty', 'Rate', ...(discountCents ? ['Discount'] : []), 'Amount'])
      add('th', name, head);
    const body = table.createTBody();
    for (const line of source.lines) {
      const row = body.insertRow();
      const item = add('td', '', row);
      add('b', customerText(line.name), item);
      if (line.description) {
        add('span', ' · ', item).className = 'separator';
        item.append(customerText(line.description));
      }
      add('td', customerText(line.quantity), row);
      add('td', customerText(line.rate || money(line.unitCents)), row);
      if (discountCents) add('td', line.discountCents ? money(line.discountCents) : '—', row);
      add('td', money(line.totalCents), row);
    }
    const summary = add('div', '');
    summary.className = 'summary';
    if (invoice && invoiceBrand.warranty) {
      const warranty = add('section', '', summary);
      add('h2', 'Warranty information', warranty);
      add('div', invoiceBrand.warranty, warranty);
    }
    const totals = add('div', '', summary);
    totals.className = 'pairs';
    if (discountCents) {
      pair(totals, 'Subtotal', money(source.totalCents + discountCents));
      pair(totals, 'Discounts', '−' + money(discountCents));
    }
    const balance = source.balanceCents;
    if (balance !== undefined) pair(totals, title + ' total', money(source.totalCents));
    const { received, history } = customerPayments(source);
    if (received) pair(totals, received.label, received.value);
    const label = balance === undefined ? title + ' total' : balance < 0 ? 'Credit' : invoice ? 'Balance due' : 'Balance';
    pair(totals, label, money(Math.abs(balance ?? source.totalCents)));
    if (history.length) section('Payments & adjustments', history);
    const terms = remainingTerms(source);
    if (terms) section('Terms', [terms]);
    if (invoice && !source.draft && invoiceBrand.account) {
      const payment = add('div', '');
      payment.className = 'payment';
      const bank = add('div', '', payment);
      bank.className = 'bank';
      pair(bank, 'Bank', invoiceBrand.bank);
      pair(bank, 'Account name', invoiceBrand.beneficiary);
      pair(bank, 'Account number', invoiceBrand.account);
      if (balance === undefined || balance > 0) add('div', 'Please include ' + number + ' as your payment reference.', payment);
    }
    const footer = add('footer', '');
    add('strong', invoiceBrand.legal, footer);
    add('div', invoiceBrand.registration + '  |  ' + invoiceBrand.tax, footer);
    add('div', invoiceBrand.thanks, footer);
    const print = () => {
      if (popup.closed) return;
      popup.focus();
      popup.print();
    };
    // A cold print popup may be ready before its embedded PNG is decoded.
    if (!invoiceBrand.logoSrc || (brand.complete && brand.naturalWidth)) print();
    else {
      brand.addEventListener('load', print, { once: true });
      brand.addEventListener('error', () => add('p', 'Could not load the logo. Reopen Print or Download.'), { once: true });
    }
  } catch (e) {
    popup.close();
    throw e;
  }
}
