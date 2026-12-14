'use strict';

const { createHash } = require('node:crypto');
const { isMeterUnit } = require('./inventoryUnits');

// Rolls partition existing onHand stock. They are never a second quantity to add.
// Untracked metres remain loose and cannot be substituted for a selected roll.
const MAX_ROLLS = 1000;
function check(ok, message = 'Revisa los rollos y las existencias de esta ubicación.', code = 'invalid_request') {
  if (!ok) throw Object.assign(new Error(message), { code, status: 409 });
}
function mm(value) {
  const result = Math.round(value * 1000);
  check(Number.isSafeInteger(result) && result >= 0 && result / 1000 === value);
  return result;
}
const validLength = n => Number.isSafeInteger(n) && n >= 1 && n <= 100000;
function inspect(stock, locationId) {
  const rolls = stock.rolls === undefined ? [] : stock.rolls;
  const transit = stock.inTransitRollCount ?? 0;
  check(Array.isArray(rolls) && Number.isSafeInteger(transit) && transit >= 0 && rolls.length + transit <= MAX_ROLLS);
  const ids = new Set();
  let tracked = 0, held = 0;
  for (const r of rolls) {
    check(r && typeof r.id === 'string' && r.id && !ids.has(r.id) && typeof r.locationId === 'string' &&
      r.locationId && validLength(r.capacity) && r.remaining > 0 && r.remaining <= r.capacity);
    ids.add(r.id);
    const remaining = mm(r.remaining), reserved = mm(r.reservedQuantity ?? 0);
    check(reserved <= remaining && Boolean(r.reservationId) === (reserved > 0));
    if (r.locationId === locationId) {
      tracked += remaining;
      held += reserved;
    }
  }
  const balance = stock.balances?.[locationId] || {};
  const loose = mm(balance.onHand ?? 0) - tracked;
  const looseHeld = mm(balance.reserved ?? 0) - held;
  check(loose >= looseHeld && looseHeld >= 0);
  return { rolls, ids, tracked, looseHeld, available: loose - looseHeld, transit };
}

function countRolls({ stock, locationId, onHand, rollCounts, requestId, catalog }) {
  if (stock.rolls === undefined && rollCounts === undefined) return {};
  const { rolls, tracked, looseHeld, ids, transit } = inspect(stock, locationId);
  check(mm(onHand) >= tracked + looseHeld, 'El conteo no puede eliminar metros de rollos identificados o reservados.');
  if (rollCounts === undefined) return {};
  check(catalog?.inventoryUse === 'material' && isMeterUnit(catalog.inventoryUnit),
    'Los rollos requieren un material medido en metros.');
  check(Array.isArray(rollCounts) && rollCounts.length > 0 && rolls.length + transit + rollCounts.length <= MAX_ROLLS &&
    rollCounts.every(validLength) && typeof requestId === 'string' && requestId.length > 0,
    'Usa longitudes enteras de 1 a 100.000 metros. El límite es de 1.000 rollos activos por artículo.');
  const previous = mm(stock.balances?.[locationId]?.onHand ?? 0);
  check(mm(onHand) - previous === rollCounts.reduce((n,v) => n + mm(v), 0),
    'El aumento del conteo debe corresponder exactamente a los rollos nuevos.');
  const seed = JSON.stringify([catalog.id, locationId, requestId]);
  const batch = 'R-' + createHash('sha256').update(seed).digest('hex').slice(0, 20);
  const added = rollCounts.map((capacity, index) => {
    const id = batch + '-' + (index + 1);
    check(!ids.has(id), 'Este rollo ya está registrado.');
    return { id, locationId, capacity, remaining:capacity };
  });
  return { rolls: [...rolls, ...added] };
}

function change({ stock, locationId, quantity, rollId, reservationId, operation, rollCapacity, requestedQuantity }, transfer) {
  if (!rollId && stock.rolls === undefined) return {};
  const { rolls, ids, available, looseHeld, transit } = inspect(stock, locationId);
  const q = mm(quantity);
  const release = operation === 'release' || operation === 'cancel';
  if (!rollId) {
    if (operation === 'reserve' || operation === 'issue') {
      check(q <= available, 'Selecciona el rollo o reduce la cantidad de metros sueltos.', 'insufficient_stock');
    }
    if (operation === 'commit' || release || operation === 'pickup')
      check(mm(requestedQuantity ?? quantity) <= looseHeld, 'La reserva de metros sueltos no coincide.');
    return {};
  }
  check(typeof rollId === 'string' && rollId.trim() === rollId && rollId.length <= 180 && !rollId.includes('/') && q > 0);
  if (operation === 'receive') {
    check(transfer && transit > 0 && validLength(rollCapacity) && quantity <= rollCapacity && !ids.has(rollId),
      'Revisa el rollo recibido, su longitud o su identificación.');
    return { rolls:[...rolls, { id:rollId, locationId, capacity:rollCapacity, remaining:quantity }], inTransitRollCount:transit - 1 };
  }
  const source = rolls.find(r => r.id === rollId && r.locationId === locationId);
  check(source, 'Este rollo ya no está en la ubicación seleccionada.');
  check(q <= mm(source.remaining), 'El rollo seleccionado no tiene suficientes metros.', 'insufficient_stock');
  if (transfer && operation !== 'issue') check(q === mm(source.remaining), 'Despacha todo el rollo seleccionado.');
  const updated = { ...source };
  if (operation === 'reserve' || operation === 'issue') {
    check(!source.reservationId, 'Este rollo ya está reservado.', 'insufficient_stock');
    if (operation === 'reserve') {
      check(typeof reservationId === 'string' && reservationId.length);
      Object.assign(updated, { reservationId, reservedQuantity:quantity });
    }
  } else {
    check(source.reservationId && source.reservationId === reservationId && source.reservedQuantity === quantity,
      'El rollo no coincide con la reserva.');
    delete updated.reservationId;
    delete updated.reservedQuantity;
  }
  if (['issue','pickup','commit'].includes(operation)) updated.remaining = (mm(source.remaining) - q) / 1000;
  return { rolls: rolls.map(r => r.id === rollId ? updated : r).filter(r => r.remaining > 0),
    ...(operation === 'pickup' ? { inTransitRollCount:transit + 1 } : {}) };
}
function transferRolls(input) {
  check(['reserve','pickup','receive','cancel','issue'].includes(input.operation));
  return change(input, true);
}
function saleRolls(input) {
  check(['reserve','commit','release'].includes(input.operation));
  return change(input, false);
}
module.exports = { transferRolls, saleRolls, countRolls };
