'use strict';

// The first entry is the ERP's baseline. Append a government rate change with
// its Aruba business date; keep earlier entries for backdated invoices.
const salesTaxSchedule = [
  { from: '', bps: 700 },
];

function arubaDate(instant = new Date()) {
  return new Date(instant.getTime() - 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function salesTaxBpsOn(date = arubaDate()) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date + 'T00:00:00Z')) ||
      new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date) {
    throw new RangeError('Se requiere una fecha válida para el impuesto sobre ventas.');
  }
  return salesTaxSchedule.findLast(entry => entry.from <= date).bps;
}

module.exports = { salesTaxBpsOn, arubaDate };
