'use strict';

const { purchaseCost, saleQuote } = require('./supplierBillCosting');
const { isMeterUnit, isPieceUnit } = require('./inventoryUnits');

// Convert and round import costs once on the supplier's entire package. Stock
// and price the contents in base units. Preserve the exact supplier totals.
function evaluatePresentation(bill, line, size, byRoll) {
  let cost = null, contents = null;
  try {
    if (byRoll && (line.use !== 'material' || !isMeterUnit(line.unit)))
      throw Error('Un rollo requiere un material para venta medido en metros.');
    if (!byRoll && !isPieceUnit(line.unit))
      throw Error('El empaque requiere una unidad de inventario por pieza.');
    if (!Number.isSafeInteger(size) || size < (byRoll ? 1 : 2) || size > 100000)
      throw Error(byRoll ? 'Indica la longitud del rollo en metros enteros, de 1 a 100.000.'
        : 'Indica entre 2 y 100.000 piezas por empaque.');
    const count = Number(String(line.quantity).trim().replace(',', '.'));
    const units = count * size;
    if (!Number.isSafeInteger(count) || count <= 0 || !Number.isSafeInteger(units * 1000))
      throw Error('Revisa la cantidad de empaques completos y sus unidades.');
    const full = purchaseCost(bill, line);
    const divisor = BigInt(size);
    const perUnit = cents => (cents + divisor / 2n) / divisor;
    contents = { count, units, full };
    const landed = perUnit(full.landed);
    if (!landed) throw Error('El costo unitario redondeado debe ser de al menos un centavo.');
    // Round cumulative component amounts so unit costs reconcile exactly.
    const converted = perUnit(full.converted);
    const withWire = perUnit(full.converted + full.wire);
    cost = { cost:perUnit(full.cost), converted, wire:withWire - converted,
      shipping:landed - withWire, landed, supplierTotal:full.supplierTotal, landedTotal:full.landedTotal };
    return { cost, contents, quote:saleQuote(landed, line, 'projected', bill), error:'' };
  } catch (err) {
    return { cost, contents, quote:null, error:err instanceof Error ? err.message : 'Revisa la presentación de compra.' };
  }
}

function evaluateRollPurchase(bill, line, rollLength) {
  const { contents, ...result } = evaluatePresentation(bill, line, rollLength, true);
  return { ...result, roll:contents && { count:contents.count, metres:contents.units, full:contents.full } };
}
function evaluatePackPurchase(bill, line, packSize) {
  const { contents, ...result } = evaluatePresentation(bill, line, packSize, false);
  return { ...result, pack:contents };
}

module.exports = { evaluateRollPurchase, evaluatePackPurchase };
