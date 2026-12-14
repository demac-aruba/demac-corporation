'use strict';

const { purchaseCost, saleQuote } = require('./supplierBillCosting');
const { isMeterUnit } = require('./inventoryUnits');

// A supplier sells whole rolls. Convert import costs once on the roll, then quote
// by metre. Keep the original costs and totals even if a metre rounds by a cent.
function evaluateRollPurchase(bill, line, rollLength) {
  let cost = null, roll = null;
  try {
    if (line.use !== 'material' || !isMeterUnit(line.unit))
      throw Error('Un rollo requiere un material para venta medido en metros.');
    if (!Number.isSafeInteger(rollLength) || rollLength <= 0 || rollLength > 100000)
      throw Error('Indica la longitud del rollo en metros enteros, de 1 a 100.000.');
    const count = Number(String(line.quantity).trim().replace(',', '.'));
    const metres = count * rollLength;
    if (!Number.isSafeInteger(count) || count <= 0 || !Number.isSafeInteger(metres * 1000))
      throw Error('Revisa la cantidad de rollos completos y el total de metros.');
    const full = purchaseCost(bill, line);
    const length = BigInt(rollLength);
    const perMetre = cents => (cents + length / 2n) / length;
    roll = { count, metres, full };
    const landed = perMetre(full.landed);
    if (!landed) throw Error('El costo por metro redondeado debe ser de al menos un centavo.');
    // Round the cumulative component amounts so unit costs reconcile exactly.
    const converted = perMetre(full.converted);
    const withWire = perMetre(full.converted + full.wire);
    cost = { cost:perMetre(full.cost), converted, wire:withWire - converted,
      shipping:landed - withWire, landed, supplierTotal:full.supplierTotal, landedTotal:full.landedTotal };
    return { cost, roll, quote:saleQuote(landed, line, 'projected', bill), error:'' };
  } catch (err) {
    return { cost, roll, quote:null, error: err instanceof Error ? err.message : 'Revisa la compra por rollo.' };
  }
}

module.exports = { evaluateRollPurchase };
