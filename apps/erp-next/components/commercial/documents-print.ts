import { commercialRequest } from '@/lib/commercial-workspace';
import type { DocumentRead } from './documents-detail';
import { adjustmentLabel, discountTotal, documentLabel, methodLabel, money, saleQuantity, saleRate, type SourceReceipt } from './documents-types';

// Build the customer copy from selected persisted fields, without account classifications.
export async function printCommercialDocument(id: string, adjustmentId?: string) {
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
    const estimate = source.type === 'estimate';
    const adjustment = source.adjustments?.find(event => event.id === adjustmentId);
    if (adjustmentId && !adjustment) throw Error('El comprobante no pertenece a esta factura.');
    const credited = source.creditedCents ?? 0, refunded = source.refundedCents ?? 0;
    const due = source.refundDueCents ?? 0;
    if (source.adjustments && (
      source.adjustments.some(event => event.invoiceId !== id || !Number.isSafeInteger(event.amountCents) ||
        event.amountCents <= 0 || (event.type === 'credit_note' &&
          event.lines?.reduce((n, item) => n + item.amountCents, 0) !== event.amountCents)) ||
      source.adjustments.reduce((n, item) => n + (item.type === 'credit_note' ? item.amountCents : 0), 0) !== credited ||
      source.adjustments.reduce((n, item) => n + (item.type === 'refund' ? item.amountCents : 0), 0) !== refunded
    )) throw Error('Revisa los ajustes antes de imprimir.');
    const summaryRequired = !estimate || source.status === 'approved' || source.status === 'converted';
    if (
      (summaryRequired || receipts.length > 0 || fresh.paymentSummary) &&
      (fresh.paymentWarning || !fresh.paymentSummary ||
        new Set(receipts.map((r) => r.id)).size !== receipts.length ||
        receipts.filter((r) => r.status === 'recorded').reduce((sum, r) => sum + r.amountCents, 0) !==
          fresh.paymentSummary.receivedCents ||
        fresh.paymentSummary.balanceCents - due !== source.totalCents - credited - fresh.paymentSummary.receivedCents + refunded)
    ) {
      throw Error('Los pagos requieren conciliación. Actualiza el documento antes de imprimir.');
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
      throw Error('Actualiza el documento antes de imprimirlo.');
    }
    const discountCents = discountTotal(source.lines);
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
    if (adjustment) {
      doc.title = 'DEMAC ' + adjustment.number;
      add('h1', adjustmentLabel(adjustment) + ' ' + adjustment.number);
      add('p', 'Factura original ' + source.number + ' · ' + source.date);
      add('p', 'Fecha del ajuste ' + adjustment.date);
      add('h2', 'Cliente');
      add('p', source.customerName);
      if (source.propertyName) add('p', source.propertyName);
      if (adjustment.lines) {
        const rows = doc.createElement('table');
        doc.body.append(rows);
        const head = rows.createTHead().insertRow();
        add('th', 'Concepto', head);
        add('th', 'Importe acreditado', head);
        const body = rows.createTBody();
        for (const item of adjustment.lines) {
          const original = source.lines.find(line => line.id === item.lineId);
          if (!original) throw Error('Revisa las líneas de la nota de crédito.');
          const row = body.insertRow();
          add('td', [original.label, original.description].filter(Boolean).join(' · '), row);
          add('td', money(item.amountCents), row);
        }
      }
      if (adjustment.method) add('p', methodLabel[adjustment.method]);
      add('strong', (adjustment.type === 'credit_note' ? 'Total acreditado ' : 'Total reembolsado ') +
        money(adjustment.amountCents));
      popup.focus();
      popup.print();
      return;
    }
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
    for (const name of ['Descripción', 'Cantidad', 'Precio', ...(discountCents ? ['Descuento'] : []), 'Importe'])
      add('th', name, head);
    const body = table.createTBody();
    for (const line of source.lines) {
      const row = body.insertRow();
      add('td', [line.label, line.description].filter(Boolean).join(' · '), row);
      add('td', saleQuantity(line), row);
      add('td', saleRate(line), row);
      if (discountCents) add('td', line.discountCents ? money(line.discountCents) : '—', row);
      add('td', money(line.totalCents), row);
    }
    if (discountCents) {
      add('p', 'Subtotal ' + money(source.totalCents + discountCents));
      add('p', 'Descuentos −' + money(discountCents));
    }
    add('strong', 'Total ' + money(source.totalCents));
    if (fresh.paymentSummary) {
      const { receivedCents, balanceCents } = fresh.paymentSummary;
      if (credited) {
        add('p', 'Notas de crédito −' + money(credited));
        add('strong', 'Venta neta ' + money(source.totalCents - credited));
      }
      add('p', (estimate ? 'Anticipos ' : 'Recibido ') + money(receivedCents));
      if (refunded) add('p', 'Reembolsado ' + money(refunded));
      if (due) add('p', 'Por devolver ' + money(due));
      if (estimate && source.status === 'converted')
        add('p', 'Consulta el saldo actual en la factura ' + source.invoiceId + '.');
      else add('p', (balanceCents < 0 ? 'Crédito ' : 'Saldo ') + money(Math.abs(balanceCents)));
      if (source.adjustments?.length) {
        add('h2', 'Ajustes');
        for (const item of source.adjustments)
          add('p', [adjustmentLabel(item), item.number, item.date, money(item.amountCents)].join(' · '));
      }
      if (receipts.length) add('h2', estimate ? 'Anticipos registrados' : 'Pagos');
      for (const receipt of receipts)
        add(
          'p',
          [
            receipt.number,
            !estimate && receipt.estimateId ? 'Anticipo' : '',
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
