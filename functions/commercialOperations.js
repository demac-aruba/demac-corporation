'use strict';

const {
  candidateEvidence, legacyBlocker, paymentRecords, receiptBlocker, validateState,
} = require('./appointmentCharges');
const { fullyCredited } = require('./commercialAdjustments');
const { createCommercialSalesAuthority } = require('./commercialSalesAuthority');
const { createHash } = require('node:crypto');
const { isMeterUnit, isPieceUnit } = require('./inventoryUnits');
const { countRolls } = require('./inventoryRolls');

const governedServicePresets = new Set(['standard_service', 'deep_cleaning', 'standard_installation']);
const conflict = (code, message) => { throw Object.assign(new Error(message), { code, status: 409 }); };
function identifier(value, field) {
  if (typeof value !== 'string' || value.length > 180 || !value.trim() || value.trim() !== value ||
      value === '.' || value === '..' || /^__.*__$/.test(value) || /[/\\\u0000-\u001f]/.test(value)) {
    throw Object.assign(new Error('Identidad inválida: ' + field), { code: 'invalid_argument', status: 400 });
  }
  return value;
}

function confirmedLine(line) {
  const catalogItemId = line.serviceId ? identifier(line.serviceId, 'artículo') : '';
  if (!catalogItemId && !governedServicePresets.has(line.presetId)) {
    conflict('unidentified_line', 'El cierre incluye una línea sin identidad comercial verificable.');
  }
  if (line.projectionOnly || !Number.isSafeInteger(line.quantityMillis) || line.quantityMillis <= 0 ||
      !Number.isSafeInteger(line.unitCents) || line.unitCents < 0 ||
      !Number.isSafeInteger(line.unitCents * line.quantityMillis) ||
      Math.round(line.unitCents * line.quantityMillis / 1000) !== line.totalCents) {
    conflict('unreconciled_charge', 'El importe confirmado no coincide con las cantidades y precios.');
  }
  return {
    id: identifier(line.id, 'línea'), catalogItemId,
    ...(!catalogItemId ? { presetId: line.presetId, kind: 'service' } : {}),
    description: line.description || line.label, label: line.label || line.description, pricingVersion: line.pricingVersion || '',
    quantity: line.quantityMillis / 1000, unitCents: line.unitCents, totalCents: line.totalCents,
  };
}

function operationalReceipt(payment, appointmentId, appointment) {
  if (payment.appointmentId !== appointmentId || payment.customerId !== appointment.customerId ||
      payment.propertyId !== appointment.propertyId || payment.currency !== 'AWG' ||
      payment.amount?.currency !== 'AWG' || Math.round(Number(payment.amount.amount) * 100) !== payment.amountCents ||
      payment.verificationStatus !== 'office_recorded') {
    conflict('receipt_mismatch', 'El recibo no coincide con la identidad, moneda o importe de la cita.');
  }
  const date = new Date(Date.parse(payment.receivedAt) - 4 * 3600000).toISOString().slice(0, 10);
  if (payment.receivedDate && payment.receivedDate !== date) conflict('receipt_date', 'La fecha local del pago requiere revisión.');
  return { id: payment.id, date, method: payment.method, reference: payment.reference || '', amountCents: payment.amountCents };
}

// This is a read of the existing appointment, receipts and approved Field evidence in
// the caller's transaction. Never create a payment or derive prices from current catalog rates.
async function readAppointmentForInvoice({ db, tx, appointmentId, expectedChargeVersion }) {
  identifier(appointmentId, 'cita');
  const get = ref => tx.get(ref);
  const appointmentSnap = await get(db.collection('appointments').doc(appointmentId));
  if (!appointmentSnap.exists) conflict('appointment_not_found', 'La cita seleccionada no existe.');
  const appointment = appointmentSnap.data();
  if (['cancelled', 'canceled', 'temporary_hold'].includes(appointment.status)) {
    conflict('appointment_unavailable', 'Selecciona una cita confirmada con trabajos cerrados.');
  }
  const state = validateState(appointment.jobCharges);
  if (expectedChargeVersion !== undefined && state.version !== expectedChargeVersion) {
    conflict('charge_conflict', 'Los cargos o recibos cambiaron. Revisa el cierre actualizado.');
  }
  const final = state.final;
  if (!final || final.currency !== 'AWG' || !Number.isSafeInteger(final.totalCents) || final.totalCents < 0 ||
      !Array.isArray(final.lines) || !final.lines.length || final.lines.length > 60) {
    conflict('final_charge_required', 'Confirma los trabajos y el monto final de la cita antes de facturar.');
  }
  const [payments, candidates, legacy] = await Promise.all([
    paymentRecords(db, get, appointmentId),
    candidateEvidence({ db, get, appointment, appointmentId }),
    legacyBlocker({ db, get, appointment, appointmentId }),
  ]);
  const blocker = legacy || candidates.blocker || receiptBlocker(payments, state);
  if (blocker) conflict('appointment_review_required', blocker);
  if ((candidates.records.length || final.candidateEvidence?.records?.length) &&
      candidates.fingerprint !== final.candidateEvidence?.fingerprint) {
    conflict('field_revision_changed', 'La revisión técnica cambió después del cierre.');
  }
  const lines = final.lines.map(confirmedLine);
  const totalCents = lines.reduce((total, line) => total + line.totalCents, 0);
  if (!Number.isSafeInteger(totalCents) || final.totalCents !== totalCents || new Set(lines.map(line => line.id)).size !== lines.length) {
    conflict('unreconciled_total', 'El cierre no coincide con sus líneas confirmadas.');
  }
  const activePayments = payments.filter(payment => payment.status === 'recorded');
  const receipts = activePayments.map(payment => operationalReceipt(payment, appointmentId, appointment));
  const explicitLinks = ['invoiceId', 'qboInvoiceId', 'qboPaymentId', 'externalId', 'externalAccountingId', 'allocationId'];
  if (state.paymentCount !== payments.length || activePayments.some(payment => explicitLinks.some(key => payment[key]) ||
      ['invoiceIds', 'allocationIds'].some(key => payment[key] && (!Array.isArray(payment[key]) || payment[key].length > 0)))) {
    conflict('receipt_already_linked', 'La relación de recibos requiere conciliación antes de emitir.');
  }
  const allocations = await Promise.all(receipts.map(payment => get(db.collection('payment_allocations').where('paymentId', '==', payment.id).limit(1))));
  if (allocations.some(result => !result.empty)) conflict('receipt_already_linked', 'Un abono ya fue aplicado a otro documento.');
  return {
    appointmentId, customerId: identifier(appointment.customerId, 'cliente'), propertyId: identifier(appointment.propertyId, 'propiedad'),
    chargeVersion: state.version, lines, totalCents, receivedCents: state.receivedCents, receipts: receipts.sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function fulfillmentCollection(db, invoiceId) {
  return db.collection('commercialWorkspaces').doc('DEMAC').collection('documents')
    .doc(identifier(invoiceId, 'factura')).collection('fulfillments');
}

async function readInvoiceStock({ db, tx, invoice }) {
  if (invoice.type !== 'invoice') return [];
  const result = await tx.get(fulfillmentCollection(db, invoice.id).limit(101));
  if (result.docs.length > 100) conflict('stock_review_required', 'La entrega requiere revisión de inventario.');
  return result.docs.map(doc => doc.data());
}

function requiredText(value, max, message) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw Object.assign(new Error(message), { code: 'invalid_argument', status: 400 });
  }
  return value.trim();
}

async function processInvoiceStock({ db, tx, invoice, input, actor, now }) {
  if (invoice.type !== 'invoice' || invoice.status !== 'issued') conflict('issued_invoice_required', 'La entrega requiere una factura emitida.');
  if (invoice.sourceAppointmentId || invoice.appointmentId || invoice.source?.appointmentId || invoice.source?.type === 'appointment') {
    // Field may already have issued the product to its work order. Billing that
    // approved work cannot imply a second physical issue from the warehouse.
    conflict('work_order_stock', 'Revisa la salida física en la orden de trabajo vinculada.');
  }
  const lineId = identifier(input.lineId, 'línea');
  const line = invoice.lines?.find(item => item.id === lineId);
  if (!line || line.kind !== 'product') conflict('product_line_required', 'Selecciona una línea de producto físico.');
  verifiedQuantity(line.quantity, ['material','consumable'].includes(line.inventoryUse) && !isPieceUnit(line.inventoryUnit) ? 'material' : 'product');
  const productId = identifier(line.catalogItemId, 'producto');
  const operation = input.operation;
  if (!['reserve', 'release', 'deliver'].includes(operation)) conflict('unknown_operation', 'Movimiento de inventario inválido.');
  if (operation !== 'release' && fullyCredited(invoice, line))
    conflict('line_credited', 'La línea ya fue acreditada por completo. Revisa el historial de la factura.');
  const ref = fulfillmentCollection(db, invoice.id).doc(lineId);
  const saved = await tx.get(ref);
  const previous = saved.exists ? saved.data() : null;
  if (previous && (previous.invoiceId !== invoice.id || previous.lineId !== lineId ||
      previous.productId !== productId || previous.quantity !== line.quantity || previous.customerId !== invoice.customerId)) {
    conflict('fulfillment_mismatch', 'La entrega existente no corresponde a esta línea de factura.');
  }
  const version = previous?.version || 0;
  if (input.expectedStockVersion !== version) conflict('stock_version', 'El movimiento cambió. Actualiza la línea y confirma de nuevo.');
  const rollId = operation === 'reserve' ? (input.rollId ? identifier(input.rollId, 'rollo') : '') : previous?.rollId || '';
  if (operation !== 'reserve' && input.rollId && input.rollId !== rollId)
    conflict('roll_mismatch', 'Confirma la entrega del mismo rollo reservado.');
  const sales = createCommercialSalesAuthority({
    db, transaction: tx, clock: () => new Date(now), serverTimestamp: () => new Date(now),
  });
  const performer = { id: actor.uid, name: actor.name || actor.uid, source: 'native-commercial-invoice' };
  let result;
  let locationId;
  let recipient = '';
  let reason = '';
  if (operation === 'reserve') {
    if (previous && previous.status !== 'released') conflict('stock_already_reserved', 'La línea ya tiene una reserva o entrega.');
    locationId = identifier(input.locationId, 'ubicación');
    const identity = createHash('sha256').update(JSON.stringify([invoice.id, lineId, version])).digest('hex');
    result = await sales.createReservation({
      productId, quantity: line.quantity, sourceLocationId: locationId, customerId: invoice.customerId,
      ...(rollId ? {rollId} : {}),
      idempotencyKey: 'invoice-stock-' + identity, actor: performer,
    });
  } else {
    if (previous?.status !== 'reserved') conflict('stock_not_reserved', 'Primero reserva las unidades de esta línea.');
    const reservation = await sales.getReservation(previous.reservationId);
    if (reservation.customerId !== invoice.customerId || reservation.productId !== productId || (reservation.rollId || '') !== rollId ||
        reservation.quantity !== line.quantity || reservation.sourceLocationId !== previous.locationId || reservation.status !== 'active') {
      conflict('stock_reservation_changed', 'La reserva original cambió. Revisa los movimientos físicos.');
    }
    locationId = previous.locationId;
    if (operation === 'release') {
      reason = requiredText(input.reason, 500, 'Indica el motivo de la liberación.');
      result = await sales.releaseReservation({ reservationId: previous.reservationId, reason, actor: performer });
    } else {
      recipient = requiredText(input.recipient, 180, 'Indica quién recibió la mercancía.');
      result = await sales.commitReservation({ reservationId: previous.reservationId, saleId: invoice.id, actor: performer });
    }
  }
  if (!result.movement?.id) conflict('movement_reconciliation', 'La reserva requiere conciliación con sus movimientos de inventario.');
  if ((result.movement.rollId || '') !== rollId) conflict('roll_mismatch', 'Revisa la identificación del rollo.');
  const stock = {
    invoiceId: invoice.id, lineId, customerId: invoice.customerId, productId, quantity: line.quantity,
    ...(rollId ? { rollId, rollRemaining:result.movement.rollRemaining } : {}),
    locationId, version: version + 1, recipient, reason,
    status: { reserve: 'reserved', release: 'released', deliver: 'delivered' }[operation],
    reservationId: result.reservationId, movementId: result.movement.id, updatedAt: now, updatedBy: performer.id,
  };
  tx.set(ref, stock);
  return { stock };
}

function verifiedQuantity(value, kind, allowZero = false) {
  if ((typeof value !== 'number' || !Number.isFinite(value)) || value < 0 || (!allowZero && value === 0) ||
      !Number.isSafeInteger(Math.round(value * 1000)) || Math.round(value * 1000) / 1000 !== value ||
      (kind === 'product' && !Number.isSafeInteger(value))) {
    conflict('invalid_stock_quantity', 'Usa unidades enteras de producto o hasta tres decimales para un insumo.');
  }
  return value;
}

function validatePurchaseBalances(record) {
  // Counts can be normalized for display elsewhere. A receipt must never repair a
  // negative, fractional Product or unallocated legacy balance as a side effect.
  if (record.stock.active === false || record.catalog.active === false ||
      (record.kind === 'product' && record.stock.productId && record.stock.productId !== record.itemId)) {
    conflict('inactive_inventory_item', 'El artículo de inventario requiere revisión.');
  }
  const raw = record.kind === 'product' ? record.stock.balances || record.stock.stockByLocation : record.stock.stockByLocation || record.stock.balances;
  if (record.kind === 'product' && (record.balances['LEGACY-UNASSIGNED'] ||
      (raw && Object.keys(raw).length && !record.stock.verifiedAt))) {
    conflict('unverified_inventory', 'Confirma las existencias por ubicación antes de recibir esta compra.');
  }
  const precision = stockQuantityKind(record);
  const balances = raw || (record.kind === 'material' ? { 'WH-MAIN': {
    onHand: record.stock.quantity ?? 0, minimum: record.stock.minimum, target: record.stock.target,
  } } : {});
  for (const value of Object.values(balances)) {
    if (!value || typeof value !== 'object') conflict('unverified_inventory', 'El saldo de inventario requiere revisión.');
    const count = verifiedQuantity(value.onHand, precision, true);
    const reserved = verifiedQuantity(value.reserved ?? 0, precision, true);
    const minimum = verifiedQuantity(value.minimum ?? 0, precision, true);
    const target = verifiedQuantity(value.target ?? minimum, precision, true);
    if (reserved > count || target < minimum) conflict('unverified_inventory', 'El saldo de inventario requiere revisión.');
  }
}

function stockQuantityKind(record) {
  const unit = record.kind === 'product' ? record.catalog.inventoryUnit : record.catalog.unit;
  return isPieceUnit(unit) || (record.kind === 'product' && !['material','consumable'].includes(record.catalog.inventoryUse))
    ? 'product' : 'material';
}

function stockIdentity(record) {
  const { catalog, kind } = record;
  if (catalog.id !== record.itemId || catalog.active === false || record.stock.active === false ||
      (kind === 'product' && record.stock.productId && record.stock.productId !== record.itemId))
    conflict('inactive_inventory_item', 'Review the inventory item before continuing.');
  const unit = kind === 'product' ? catalog.inventoryUnit || 'unit' : catalog.unit;
  if (typeof unit !== 'string' || !unit.trim() || (catalog.sku != null && typeof catalog.sku !== 'string'))
    conflict('purchase_identity', 'Check the SKU and inventory unit on this item.');
  return { sku: catalog.sku || '', unit, use: kind === 'product' ? catalog.inventoryUse || 'equipment' : 'internal' };
}

// Resolve identities before the expense, supplier reference and revision commit.
// Mixed expenses keep one full receipt per inventory line. Supplier bills retain
// their own pricing, packaging, valuation and partial-receipt procedure.
async function bindExpenseStock({ db, tx, expense, data }) {
  const { stockRecordAccess } = require('./inventoryAuthority');
  const { resolveInventorySourceLocation } = require('./inventoryProductStockAuthority');
  const inventory = stockRecordAccess(db);
  const records = new Map(), locations = new Map();
  await Promise.all(expense.lines.map(async (line, index) => {
    if (data.stockReview && line.lineId !== data.stockReview.lineId) return;
    const order = (data.stockReview || data.lines[index]).stockOrder;
    if (line.account.type !== 'inventory_asset') {
      if (order != null) conflict('inventory_asset_required', 'Only an inventory purchase can be linked to stock.');
      return;
    }
    if (!order || !['product','material'].includes(order.itemKind))
      conflict('stock_order_required', 'Select the billed item, quantity and destination for each inventory line.');
    const itemId = identifier(order.itemId, 'item'), itemKind = order.itemKind;
    const locationId = identifier(order.locationId, 'location');
    const key = itemKind + '/' + itemId;
    if (!locations.has(locationId)) locations.set(locationId,
      resolveInventorySourceLocation({ db, reader: tx, sourceLocationId: locationId }));
    if (!records.has(key)) records.set(key, inventory.readStockRecords(tx, [{ itemId, itemKind }]));
    const [[record], location] = await Promise.all([records.get(key), locations.get(locationId)]);
    const identity = stockIdentity(record);
    if (location.id !== locationId || (order.unit !== undefined && order.unit !== identity.unit) ||
        (order.sku !== undefined && order.sku !== identity.sku))
      conflict('purchase_identity', 'The selected item or destination changed. Reload the list.');
    const quantity = verifiedQuantity(order.quantity, stockQuantityKind(record));
    line.stockOrder = { itemId, itemKind, ...identity, itemName: record.catalog.name || itemId,
      locationId, locationName: location.name, quantity };
  }));
}

// A bill can arrive in several shipments. Keep cumulative units per bill line and
// retain the individual quantities, timestamps and actors in immutable movements.

async function receiveExpenseStock({ db, tx, expense, input, actor, now }) {
  const { stockRecordAccess } = require('./inventoryAuthority');
  const { resolveInventorySourceLocation } = require('./inventoryProductStockAuthority');
  const expenseId = identifier(input.expenseId, 'compra');
  if (expense.id !== expenseId || expense.status !== 'active' || expense.currency !== 'AWG') {
    conflict('expense_required', 'Selecciona una compra vigente en florines.');
  }
  if (input.expectedExpenseVersion !== expense.version) conflict('expense_version', 'Actualiza la compra antes de recibir.');
  const lineId = identifier(input.lineId, 'línea');
  const line = expense.lines.find(item => item.lineId === lineId);
  if (line?.account?.type !== 'inventory_asset') conflict('inventory_asset_required', 'Esta línea no es una compra para inventario.');
  const receipts = expense.stockReceipts || [];
  const purchase = expense.type === 'supplier_bill' ? line.purchase : null;
  if (expense.type === 'supplier_bill' && !purchase) conflict('purchase_line_missing', 'Revisa la ficha de esta línea de compra.');
  if (!Array.isArray(receipts) || (!purchase && receipts.some(item => item.lineId === lineId))) {
    conflict('expense_already_received', 'Esta línea ya tiene una recepción registrada.');
  }
  const order = purchase || line.stockOrder;
  if (!order) conflict('stock_order_required', 'Finance must match this entry to the original bill before receipt.');
  const itemId = identifier(input.itemId, 'artículo');
  const itemKind = input.itemKind;
  if (itemKind !== 'product' && itemKind !== 'material') conflict('stock_item_required', 'Elige un producto físico o un insumo.');
  const locationId = identifier(input.locationId, 'ubicación');
  if (order.itemId !== itemId || order.itemKind !== itemKind || locationId !== (purchase ? 'WH-MAIN' : order.locationId))
    conflict('purchase_identity', 'Receive only the billed item at its recorded destination.');
  const location = await resolveInventorySourceLocation({ db, reader: tx, sourceLocationId: locationId });
  const inventory = stockRecordAccess(db);
  const [record] = await inventory.readStockRecords(tx, [{ itemId, itemKind }]);
  const current = stockIdentity(record);
  if (location.id !== locationId || current.sku !== order.sku || current.unit !== order.unit || current.use !== order.use ||
      receipts.some(row => row.lineId === lineId && (row.itemId !== itemId || row.itemKind !== itemKind || row.locationId !== locationId)))
    conflict('purchase_identity', 'The SKU, unit, destination or earlier receipt needs review.');
  validatePurchaseBalances(record);
  const kind = stockQuantityKind(record);
  const quantity = verifiedQuantity(input.quantity, kind);
  if (!purchase && quantity !== order.quantity)
    conflict('purchase_quantity', 'Confirm the full quantity recorded on this expense line.');
  const previousMillis = receipts.filter(receipt => receipt.lineId === lineId)
    .reduce((sum, receipt) => sum + Math.round(verifiedQuantity(receipt.quantity, kind) * 1000), 0);
  const totalReceived = (previousMillis + Math.round(quantity * 1000)) / 1000;
  if (purchase && (record.kind === 'product' && record.catalog.inventoryUse !== purchase.use ||
      totalReceived > verifiedQuantity(purchase.quantity, kind)))
    conflict('purchase_quantity', 'La recepción excede el saldo pendiente o cambió la ficha del artículo.');
  if (purchase && Object.hasOwn(purchase, 'packSize')) {
    const {packSize, packCount, packLandedCostCents} = purchase;
    if (Object.hasOwn(purchase, 'rollLength') || !isPieceUnit(purchase.unit) ||
        !isPieceUnit(record.kind === 'product' ? record.catalog.inventoryUnit : record.catalog.unit) ||
        !Number.isSafeInteger(packSize) || packSize < 2 || packSize > 100000 ||
        !Number.isSafeInteger(packCount) || packCount < 1 || purchase.quantity !== packSize * packCount ||
        !Number.isSafeInteger(packLandedCostCents) || packLandedCostCents <= 0 ||
        purchase.landedTotalCents !== packCount * packLandedCostCents || quantity % packSize || totalReceived % packSize)
      conflict('pack_receipt', 'Recibe empaques completos con las piezas indicadas en esta línea.');
  }
  const identity = ['expense-receipt', expenseId, lineId];
  if (purchase) identity.push(previousMillis);
  const movementId = 'IM-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 32);
  const movementRef = db.collection('inventoryMovements').doc(movementId);
  if ((await tx.get(movementRef)).exists) conflict('movement_reconciliation', 'Ya hay un movimiento para esta línea. Revisa la recepción.');
  const before = record.balances[locationId] || { onHand: 0, reserved: 0, minimum: 0, target: 0 };
  const millis = Math.round(before.onHand * 1000) + Math.round(quantity * 1000);
  const after = verifiedQuantity(millis / 1000, kind);
  const balances = { ...record.balances, [locationId]: { ...before, onHand: after } };
  let rollPatch = {}, rollInfo = {};
  if (purchase && Object.hasOwn(purchase, 'rollLength')) {
    const {rollLength, rollCount, rollLandedCostCents} = purchase;
    const count = quantity / rollLength;
    if (itemKind !== 'product' || purchase.use !== 'material' || !isMeterUnit(record.catalog.inventoryUnit) ||
        !isMeterUnit(purchase.unit) || !Number.isSafeInteger(rollLength) || rollLength <= 0 ||
        !Number.isSafeInteger(count) || count < 1 || count > 1000 || !Number.isSafeInteger(totalReceived / rollLength) ||
        !Number.isSafeInteger(rollCount) || purchase.quantity !== rollCount * rollLength ||
        !Number.isSafeInteger(rollLandedCostCents) || rollLandedCostCents <= 0 ||
        purchase.landedTotalCents !== rollCount * rollLandedCostCents) {
      conflict('roll_receipt', 'Recibe rollos enteros de la longitud indicada en la compra y verifica el costo.');
    }
    rollPatch = countRolls({ stock:record.stock, locationId, onHand:after, catalog:record.catalog,
      requestId:movementId, rollCounts:Array(count).fill(rollLength) });
    const rollIds = rollPatch.rolls.slice(-count).map(roll => roll.id);
    rollInfo = { rollIds, rollLength, rollCount:count };
    // Keep purchase prices private. All rolls from this receipt share one immutable cost basis.
    const batch = rollIds[0].split('-').slice(0,2).join('-');
    const basis = db.collection('commercialWorkspaces/DEMAC/stockTransferValues').doc('roll-' + batch);
    if ((await tx.get(basis)).exists) conflict('roll_receipt', 'La recepción de este lote ya existe.');
    tx.create(basis, {itemId, rollLength, rollLandedCostCents, movementId, expenseId, lineId, count});
  }
  const stockReceipt = { lineId, itemId, itemKind, quantity, locationId, movementId, receivedAt: now, receivedBy: actor.uid, ...rollInfo };
  const summaries = purchase ? [...receipts.filter(row => row.lineId !== lineId),
    { lineId, itemId, itemKind, locationId, movementId, receivedAt:now, receivedBy:actor.uid, quantity:totalReceived,
      ...(rollInfo.rollLength ? { rollLength:rollInfo.rollLength, rollCount:totalReceived / rollInfo.rollLength } : {}) }] : [...receipts, stockReceipt];
  const next = { ...expense, version: expense.version + 1, updatedAt: now, updatedBy: actor.uid, stockReceipts:summaries };
  if (purchase) {
    const complete = expense.lines.every(row => summaries.find(entry => entry.lineId === row.lineId)?.quantity === row.purchase.quantity);
    next.receiptStatus = complete ? 'received' : 'partial';
    const { planStockReplacementCost } = require('./commercialSupplierBills');
    const cost = planStockReplacementCost({ db, itemKind, itemId, unitCostCents:purchase.unitLandedCostCents,
      bucket:{equipment:'equipment',material:'materials',consumable:'consumables',internal:'consumables'}[purchase.use],
      unit:purchase.unit, actor, now, source:{ type:'supplier_receipt', sourceExpenseId:expenseId, sourceLineId:lineId, movementId,
        ...(purchase.packSize ? { packSize:purchase.packSize, packLandedCostCents:purchase.packLandedCostCents } : {}) } });
    tx.set(cost.ref, cost.value);
  }
  const expenseRef = db.collection('commercialWorkspaces').doc('DEMAC').collection('expenses').doc(expenseId);
  inventory.writeStockRecord(tx, record, balances, actor, now, rollPatch);
  tx.set(movementRef, { id: movementId, version: 1, itemId, itemKind, itemName: record.catalog.name || itemId,
    type: 'supplier_purchase_receipt', quantity, ...rollInfo, destinationLocationId: locationId, destinationLocationName: location.name,
    previousOnHand: before.onHand, resultingOnHand: after, expenseId, expenseLineId: lineId,
    occurredAt: now, performedById: actor.uid, performedByName: actor.name || actor.uid, reason: 'Recepción confirmada de compra' });
  tx.set(expenseRef, next);
  tx.set(expenseRef.collection('revisions').doc(String(next.version)), next);
  return { expense: next, stockReceipt };
}

module.exports = { readAppointmentForInvoice, readInvoiceStock, processInvoiceStock, bindExpenseStock, receiveExpenseStock };
