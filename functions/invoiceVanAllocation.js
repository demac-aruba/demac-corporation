'use strict';

// Sources are dispatch instructions, never additional products or billing data.
// Use a unit index within the original invoice line, including a quantity split
// across crews. The server always owns the order, titles, quantities and vans.
const { BOOKING_ERROR_CODES, BookingAuthorityError } = require('./bookingAuthorityCore');

function invalidEquipment() {
  throw new BookingAuthorityError(BOOKING_ERROR_CODES.INVALID_REQUEST,
    'Review the equipment for each installation before confirming.', { reason: 'invoice-equipment-changed' });
}

function normalizeEquipment(input) {
  if (input === undefined) return null;
  if (!Array.isArray(input) || !input.length || input.length > 60) invalidEquipment();
  return input.map(item => {
    if (!item || typeof item.lineId !== 'string' || !item.lineId || item.lineId.length > 120 ||
        !Number.isSafeInteger(item.unit) || item.unit < 1 || !['customer', 'demac'].includes(item.source)) invalidEquipment();
    return { lineId: item.lineId, unit: item.unit, source: item.source };
  });
}

function equipmentForVisit(lines, assignments, selections) {
  if (!selections) return null; // Older clients can still supply the original invoice reference.
  if (assignments.length !== 2) invalidEquipment();
  let i = 0;
  const byLine = new Map();
  for (const line of lines) {
    if (!line.installation) continue;
    const units = [];
    for (let unit = 1; unit <= line.quantity; unit++) {
      const choice = selections[i++];
      if (!choice || choice.lineId !== line.id || choice.unit !== unit ||
          (line.equipmentSource === 'demac' && choice.source !== 'demac')) invalidEquipment();
      units.push(choice.source);
    }
    byLine.set(line.id, units);
  }
  if (i !== selections.length) invalidEquipment();
  return byLine;
}

// Reattach scope to the current assignment when the booking changes time or
// crews. Never carry a former van name into a rebuilt dispatch instruction.
function previousUnitSources(appointment, workLines) {
  const previous = appointment.invoiceVanAssignments;
  if (!Array.isArray(previous)) return null;
  const rows = previous.flatMap(lane => lane.lines || []);
  const result = new Map();
  for (const item of workLines) {
    const group = rows.filter(row => row.id === item.id && row.serviceId === item.serviceId);
    if (!group.length || group.some(row => !Number.isSafeInteger(row.quantity) || row.quantity < 1) ||
        group.reduce((sum, row) => sum + row.quantity, 0) !== item.quantity) continue;
    if (group.every(row => ['customer','demac'].includes(row.equipmentSource))) {
      result.set(item.id, group.flatMap(row => Array(row.quantity).fill(row.equipmentSource)));
    }
    item.label = group[0].label || item.label;
  }
  return result;
}

function splitLine(line, offset, count, byLine) {
  const base = { id: line.id, serviceId: line.serviceId, label: line.label };
  const sources = byLine?.get(line.id);
  if (!sources) return [{ ...base, quantity: count, ...(line.equipmentSource ? { equipmentSource: line.equipmentSource } : {}) }];
  const rows = [];
  for (const equipmentSource of sources.slice(offset, offset + count)) {
    if (rows.at(-1)?.equipmentSource === equipmentSource) rows.at(-1).quantity++;
    else rows.push({ ...base, quantity: 1, equipmentSource });
  }
  return rows;
}

function invoiceVanAssignments(groups, lanes) {
  return groups.map((lines, i) => ({ vanId: lanes[i].vanId, vanName: lanes[i].vanName || lanes[i].vanId, lines }));
}

module.exports = { normalizeEquipment, equipmentForVisit, previousUnitSources, splitLine, invoiceVanAssignments, invalidEquipment };
