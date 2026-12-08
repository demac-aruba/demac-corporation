import { commercialRequest } from '@/lib/commercial-workspace';
import type { DocumentRead } from './documents-detail';
import { documentLabel, methodLabel, money, type SourceReceipt } from './documents-types';

// Build the customer copy from selected persisted fields, without account classifications.
export async function printCommercialDocument(id: string) {
  const popup = window.open('', '_blank');
  if (!popup) throw Error('Permite abrir la vista de impresión en esta pestaña.');
  popup.opener = null;
  try {
    const fresh = await commercialRequest<DocumentRead>('get_document', { id });
    const source = fresh.document;
    const receipts = [...(fresh.receipts || [])];
    let cursor = fresh.nextReceiptCursor;
    const cursors = new Set<string>();
    while (cursor) {
      if (cursors.has(cursor)) throw Error('Actualiza el historial de cobros antes de imprimir.');
      cursors.add(cursor);
      const page = await commercialRequest<{ receipts: SourceReceipt[]; nextCursor: string | null }>(
        'list_invoice_payments',
        { invoiceId: id, cursor, limit: 50 },
      );
      receipts.push(...page.receipts);
      cursor = page.nextCursor;
    }
    if (
      source.type === 'invoice' &&
      (!fresh.paymentSummary ||
        new Set(receipts.map((r) => r.id)).size !== receipts.length ||
        receipts.filter((r) => r.status === 'recorded').reduce((sum, r) => sum + r.amountCents, 0) !==
          fresh.paymentSummary.receivedCents ||
        fresh.paymentSummary.balanceCents !== source.totalCents - fresh.paymentSummary.receivedCents)
    ) {
      throw Error('Los pagos requieren conciliación. Actualiza la factura antes de imprimir.');
    }
    if (
      !source.number ||
      !source.lines?.length ||
      source.currency !== 'AWG' ||
      !Number.isSafeInteger(source.totalCents) ||
      source.lines.some(
        (line) => !Number.isSafeInteger(line.totalCents) || !Number.isSafeInteger(line.unitCents),
      ) ||
      source.lines.reduce((sum, line) => sum + line.totalCents, 0) !== source.totalCents
    ) {
      throw Error('Actualiza el documento antes de imprimirlo.');
    }
    const doc = popup.document;
    doc.title = 'DEMAC ' + source.number;
    doc.documentElement.lang = 'es';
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
    add('h1', documentLabel[source.type] + ' ' + source.number);
    add('p', 'Fecha de emisión: ' + source.date);
    if (source.dueDate)
      add('p', (source.type === 'invoice' ? 'Vencimiento: ' : 'Válida hasta: ') + source.dueDate);
    add('h2', 'Cliente');
    add('p', source.customerName);
    if (source.propertyName) add('p', source.propertyName);
    const table = doc.createElement('table');
    doc.body.append(table);
    const head = table.createTHead().insertRow();
    for (const name of ['Descripción', 'Cantidad', 'Precio', 'Importe']) add('th', name, head);
    const body = table.createTBody();
    for (const line of source.lines) {
      const row = body.insertRow();
      add('td', [line.label, line.description].filter(Boolean).join(' · '), row);
      add('td', String(line.quantity), row);
      add('td', money(line.unitCents), row);
      add('td', money(line.totalCents), row);
    }
    add('strong', 'Total ' + money(source.totalCents));
    if (fresh.paymentSummary) {
      const { receivedCents, balanceCents } = fresh.paymentSummary;
      add('p', 'Recibido: ' + money(receivedCents));
      add('p', (balanceCents < 0 ? 'Crédito' : 'Saldo') + ': ' + money(Math.abs(balanceCents)));
      if (receipts.length) add('h2', 'Pagos');
      for (const receipt of receipts)
        add(
          'p',
          [
            receipt.date,
            methodLabel[receipt.method],
            receipt.reference,
            money(receipt.amountCents),
            receipt.status === 'voided' ? 'ANULADO' : '',
          ]
            .filter(Boolean)
            .join(' · '),
        );
    }
    if (source.terms) {
      add('h2', 'Condiciones');
      add('p', source.terms);
    }
    popup.focus();
    popup.print();
  } catch (e) {
    popup.close();
    throw e;
  }
}
