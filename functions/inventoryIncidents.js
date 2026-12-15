'use strict';

const { createHash } = require('node:crypto');
const { arubaDate } = require('./commercialSalesTax');
const { planPhysicalValuation, writeValuations, validPhysicalQuantity } = require('./inventoryReplenishmentValuation');

const issues = new Set(['stock_damage', 'stock_loss', 'stock_waste', 'stock_internal_use']);
const receipt = 'supplier_purchase_receipt';
const delivery = 'commercial_reservation_committed';
const warehouse = 'WH-MAIN';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const millis = value => Math.round(value * 1000);

// The original private valuation is the only basis for a reversal. Cumulative rounding
// makes separate returns of fractional quantities recover the original cents exactly.
function returnValue(total, before, after, units) {
  if (!Number.isSafeInteger(total) || total < 0) return null;
  const cumulative = qty => Number((2n * BigInt(total) * BigInt(qty) + BigInt(units)) / (2n * BigInt(units)));
  return cumulative(before) - cumulative(after);
}

function createInventoryIncidents({
  db, enabled, roles, ErrorType, apiVersion, readStockRecords, writeStockRecord,
  inventoryUse, quantityKind, rollMutation, movement, movementRef, normalizeBalance,
}) {
  function requireValid(ok, message, code = 'invalid_request') {
    if (!ok) throw new ErrorType(code, message);
  }
  function text(value, max = 180, optional = false) {
    if (optional && (value == null || value === '')) return '';
    requireValid(typeof value === 'string' && !!value.trim() && value.length <= max && !value.includes('/'),
      'Revisa el identificador del registro.');
    return value.trim();
  }
  function serialNumber(value) {
    const serial = text(value, 96).toUpperCase();
    requireValid(/^[A-Z0-9][A-Z0-9._-]{0,95}$/.test(serial), 'Revisa el serial del equipo.');
    return serial;
  }
  const serialRef = (itemId, serial) => db.collection('commercialProductStock/' + itemId + '/serialAudit').doc(hash(serial));
  const controlRef = id => db.collection('inventoryMovements/' + id + '/references').doc('controls');
  const costRef = id => db.collection('commercialWorkspaces/DEMAC/stockReplenishmentEvents').doc(id);

  async function authorize(tx, actor) {
    const profile = (await tx.get(db.collection('users').doc(text(actor?.uid, 160)))).data();
    const role = String(profile?.role || '').trim().toLowerCase();
    if (!enabled || profile?.active !== true || role !== actor.role || !roles.includes(role)) {
      throw Object.assign(Error('Se requiere acceso activo al inventario comercial.'), { code: 'permission_denied' });
    }
    return { uid: actor.uid, name: profile.name || actor.name || actor.uid };
  }

  // Exact reference lookup works even when the receipt or delivery is no longer
  // in the latest 100 movements. No private cost, supplier amounts or CRM details.
  async function lookup(data, actor) {
    return db.runTransaction(async tx => {
      await authorize(tx, actor);
      if (data.serial) {
        const itemId = text(data.itemId), number = serialNumber(data.serial);
        const serial = (await tx.get(serialRef(itemId, number))).data();
        requireValid(serial?.itemId === itemId && serial.serial === number, 'Este serial no tiene registros para el producto.', 'serial_not_found');
        const { status, receiptId, deliveryId, supplierWarrantyUntil, saleId, warrantyUntil, movementId } = serial;
        return { success: true, serial: { itemId, serial: number, status, receiptId, deliveryId,
          supplierWarrantyUntil, saleId, warrantyUntil, movementId } };
      }
      const id = text(data.movementId);
      const m = (await tx.get(movementRef(id))).data();
      requireValid(m?.id === id && m.itemKind === 'product' && [receipt, delivery, 'customer_return'].includes(m.type),
        'Busca una recepción de producto, una entrega confirmada o una devolución.', 'movement_not_found');
      const summary = (await tx.get(controlRef(id))).data();
      const { itemId, itemKind, itemName, type, quantity, occurredAt } = m;
      return { success: true, movement: { id, itemId, itemKind, itemName, type, quantity, occurredAt,
        saleId: m.saleId || m.originalSaleId || '', expenseId: m.expenseId || '', rollId: m.rollId || '',
        originalMovementId: m.originalMovementId || '', previousReturnId: m.previousReturnId || '',
        lastReturnId: summary?.lastReturnId || '',
        returnedQuantity: (summary?.returnedMillis || 0) / 1000, registeredSerials: summary?.registered || 0 } };
    });
  }

  async function record(data, actor) {
    const key = text(data.requestId, 240);
    const type = data.type;
    const returning = type === 'customer_return';
    const registering = type === 'serial_registration';
    const issuing = issues.has(type);
    requireValid(key.length >= 8 && (issuing || returning || registering), 'Indica una operación y una referencia válidas.');
    const { itemKind, quantity, expectedOnHand } = data;
    const itemId = text(data.itemId);
    const locationId = registering ? '' : text(data.locationId, 160);
    const originalMovementId = text(data.originalMovementId, 180, issuing);
    const rollId = text(data.rollId, 180, true);
    const serial = data.serial ? serialNumber(data.serial) : '';
    const warrantyUntil = text(data.warrantyUntil, 10, true);
    const reason = typeof data.reason === 'string' ? data.reason.trim().replace(/\s+/g, ' ') : '';
    requireValid(reason.length >= 4 && reason.length <= 800, 'Escribe el motivo o la evidencia del movimiento.');
    requireValid(itemKind === 'product' || (issuing && itemKind === 'material'), 'Revisa el tipo de inventario.');
    requireValid(typeof quantity === 'number' && quantity > 0 && validPhysicalQuantity(quantity), 'Revisa la cantidad.');
    requireValid(registering || (typeof expectedOnHand === 'number' && validPhysicalQuantity(expectedOnHand)),
      'Verifica las existencias antes de continuar.');
    requireValid(!returning || (locationId === warehouse && data.inspected === true),
      'Solo se pueden reintegrar artículos inspeccionados y aptos para venta en el depósito.');
    requireValid((!registering || serial) && (!serial || quantity === 1) && (!rollId || issuing) &&
      (!warrantyUntil || registering), 'Revisa el serial, la cantidad y la operación.');
    const id = 'IM-' + hash(['inventory-incident', key]).slice(0, 32);
    const fingerprint = hash([actor.uid, type, itemKind, itemId, locationId, quantity, expectedOnHand,
      originalMovementId, rollId, serial, warrantyUntil, reason]);

    return db.runTransaction(async tx => {
      const user = await authorize(tx, actor);
      const existing = (await tx.get(movementRef(id))).data();
      if (existing) {
        requireValid(existing.fingerprint === fingerprint, 'La referencia ya corresponde a otra operación.', 'idempotency_conflict');
        return { success: true, version: apiVersion, replayed: true, movement: existing };
      }
      if (!registering && ![warehouse, 'OFFICE-MAIN'].includes(locationId)) {
        const van = (await tx.get(db.collection('vans').doc(locationId))).data();
        requireValid(locationId !== 'LEGACY-UNASSIGNED' && van && van.active !== false, 'Ubicación inactiva o desconocida.', 'invalid_location');
      }
      const [entry] = await readStockRecords(tx, [{ itemKind, itemId }]);
      const use = inventoryUse(entry);
      requireValid(entry.catalog.active !== false && entry.stock.active !== false &&
        (itemKind !== 'product' || !entry.stock.productId || entry.stock.productId === itemId) &&
        validPhysicalQuantity(quantity, quantityKind(entry)), 'Producto inactivo o cantidad incompatible con la unidad.');
      requireValid(!serial || (itemKind === 'product' && use === 'equipment'), 'El serial corresponde a un equipo.');
      const before = normalizeBalance(entry.balances[locationId]);
      if (!registering) {
        const raw = itemKind === 'product' ? entry.stock.balances || entry.stock.stockByLocation
          : entry.stock.stockByLocation || entry.stock.balances;
        if (itemKind === 'product') {
          requireValid((entry.stock.version === 2 || entry.stock.verifiedAt) && raw && !Array.isArray(raw) &&
            Object.keys(raw).length > 0 && !entry.balances['LEGACY-UNASSIGNED']?.onHand &&
            Object.keys(raw).every(key => key && key.length <= 160 && key.trim() === key && !key.includes('/')),
          'Primero verifica la ficha y asigna los saldos históricos a sus ubicaciones.', 'stock_changed');
        }
        for (const value of Object.values(raw || {})) {
          requireValid(value && typeof value.onHand === 'number' && validPhysicalQuantity(value.onHand, quantityKind(entry)) &&
            typeof (value.reserved ?? 0) === 'number' && validPhysicalQuantity(value.reserved ?? 0, quantityKind(entry)) && (value.reserved ?? 0) <= value.onHand,
          'Revisa los saldos o reservas del artículo antes del ajuste.', 'stock_changed');
        }
        requireValid(before.onHand === expectedOnHand, 'La existencia cambió. Actualiza el inventario.', 'stock_changed');
      }
      const now = new Date().toISOString();
      const source = originalMovementId ? (await tx.get(movementRef(originalMovementId))).data() : null;
      if (originalMovementId) {
        requireValid(source?.id === originalMovementId && source.itemKind === itemKind && source.itemId === itemId &&
          (source.type === delivery && source.saleId || registering && source.type === receipt && source.expenseId) &&
          validPhysicalQuantity(source.quantity, quantityKind(entry)) && source.quantity > 0 && Number.isFinite(Date.parse(source.occurredAt)),
        'El movimiento de origen no corresponde al producto o no está confirmado.', 'movement_mismatch');
        requireValid(!issuing || (source.sourceLocationId === locationId && (source.rollId || '') === rollId),
          'El desperdicio debe corresponder a la ubicación y al rollo de la entrega.');
      }
      if (warrantyUntil) {
        const end = Date.parse(warrantyUntil + 'T00:00:00Z');
        requireValid(/^\d{4}-\d{2}-\d{2}$/.test(warrantyUntil) && Number.isFinite(end) &&
          new Date(end).toISOString().slice(0, 10) === warrantyUntil && warrantyUntil >= arubaDate(new Date(source.occurredAt)),
        'Verifica la fecha de vencimiento de la garantía documentada.');
      }

      const writes = [];
      let previousReturnId = '';
      const serialState = serial ? (await tx.get(serialRef(itemId, serial))).data() : null;
      if (serial) {
        requireValid(!serialState || (serialState.itemId === itemId && serialState.serial === serial),
          'Revisa la identidad del serial y el producto.', 'serial_conflict');
        const delivered = source?.type === delivery;
        if (registering) {
          requireValid(!serialState || (delivered && ['received', 'returned'].includes(serialState.status) &&
            source.occurredAt >= serialState.effectiveAt && source.id !== serialState.deliveryId),
          'Este serial ya está identificado o su registro es posterior al movimiento.', 'serial_conflict');
        } else if (returning) {
          requireValid(serialState?.status === 'delivered' && serialState.deliveryId === originalMovementId,
            'El serial no se encuentra activo en esa entrega.', 'serial_conflict');
        } else requireValid(['received', 'returned'].includes(serialState?.status),
          'El equipo debe estar registrado como recibido o devuelto.', 'serial_conflict');
        writes.push([serialRef(itemId, serial), {
          ...serialState, serial, itemId, movementId: id, updatedAt: now, effectiveAt: registering ? source.occurredAt : now,
          status: registering ? (delivered ? 'delivered' : 'received') : returning ? 'returned' : type,
          ...(registering && delivered ? { deliveryId: originalMovementId, saleId: source.saleId, warrantyUntil } : {}),
          ...(registering && !delivered ? { receiptId: originalMovementId, supplierWarrantyUntil: warrantyUntil } : {}),
        }]);
      }
      if (registering || returning) {
        const control = (await tx.get(controlRef(originalMovementId))).data() || { registered: 0, returnedMillis: 0 };
        requireValid(Number.isSafeInteger(control.registered) && control.registered >= 0 &&
          Number.isSafeInteger(control.returnedMillis) && control.returnedMillis >= 0,
          'Revisa el historial de cantidades del movimiento original.', 'quantity_conflict');
        const registered = control.registered + (registering ? 1 : serial ? -1 : 0);
        const returnedMillis = control.returnedMillis + (returning ? millis(quantity) : 0);
        const total = millis(source.quantity);
        requireValid(Number.isSafeInteger(registered) && registered >= 0 && Number.isSafeInteger(returnedMillis) &&
          returnedMillis >= 0 && returnedMillis + registered * 1000 <= total,
        'La cantidad supera el saldo de la entrega o falta indicar el serial registrado.', 'quantity_conflict');
        previousReturnId = control.lastReturnId || '';
        writes.push([controlRef(originalMovementId), { registered, returnedMillis, lastMovementId: id,
          lastReturnId: returning ? id : previousReturnId }]);
        if (returning) {
          const basis = (await tx.get(costRef(originalMovementId))).data();
          requireValid(basis?.movementId === originalMovementId && basis.saleId === source.saleId && basis.itemId === itemId &&
            basis.type === delivery && (basis.rollId || '') === (source.rollId || '') &&
            (basis.reservationId || '') === (source.reservationId || '') &&
            (basis.sourceLocationId || '') === (source.sourceLocationId || '') &&
            basis.itemKind === itemKind && basis.quantity === source.quantity && ['equipment','materials','consumables'].includes(basis.bucket),
          'Falta el vínculo con el costo original de la entrega. Solicita conciliación.', 'movement_mismatch');
          const costCents = returnValue(basis.matchedPhysicalCents, control.returnedMillis, returnedMillis, total);
          writes.push([costRef(id), { movementId: id, date: arubaDate(new Date(now)), occurredAt: now, originalMovementId,
            originalSaleId: source.saleId, itemKind, itemId, type, bucket: basis.bucket, quantity,
            amountCents: costCents, costCents, sourceLocationId: '', destinationLocationId: warehouse, direction: 'return' }]);
        }
      }
      const next = (millis(before.onHand) + (returning ? 1 : -1) * millis(quantity)) / 1000;
      requireValid(registering || (validPhysicalQuantity(next, quantityKind(entry)) && next >= before.reserved),
        'La cantidad excede el saldo disponible sin reserva.', 'insufficient_stock');
      const patch = issuing ? rollMutation(entry, 'issue', { locationId, rollId: rollId || undefined, quantity }) : {};
      const event = {
        ...movement({ id, type, itemId, itemKind, itemName: entry.catalog.name, reason, actor: user, now,
          quantity: registering ? 0 : quantity, sourceLocationId: issuing ? locationId : '', destinationLocationId: returning ? warehouse : '',
          ...(registering ? {} : { previousOnHand: before.onHand, resultingOnHand: next }),
          ...(rollId ? { rollId, rollCapacity: entry.stock.rolls.find(r => r.id === rollId).capacity,
            rollRemaining: patch.rolls.find(r => r.id === rollId)?.remaining ?? 0 } : {}) }),
        fingerprint, unit: String((itemKind === 'product' ? entry.catalog.inventoryUnit : entry.catalog.unit) || 'unit').slice(0, 80),
        ...(issuing ? { billable: false } : {}),
        ...(originalMovementId ? { originalMovementId, originalSaleId: source.saleId || '' } : {}),
        ...(returning ? { inspected: true, previousReturnId, returnedFromRoll: source.rollId || '' } : {}),
        ...(serial ? { serial, warrantyUntil, previousSerialEventId: serialState?.movementId || '' } : {}),
      };
      if (issuing) {
        try {
          writes.push(...await planPhysicalValuation({ db, tx, movement: event, beforeOnHand: before.onHand,
            stock: entry.stock, inventoryUse: use }));
        } catch (error) {
          if (error.status === 409 && error.code === 'invalid_request') throw new ErrorType(error.code, error.message);
          throw error;
        }
      }
      if (!registering) writeStockRecord(tx, entry, { ...entry.balances, [locationId]: { ...before, onHand: next } }, user, now, patch);
      writeValuations(tx, writes);
      tx.create(movementRef(id), event);
      return { success: true, version: apiVersion, replayed: false, movement: event };
    });
  }
  return { record, lookup };
}
module.exports = { createInventoryIncidents };
