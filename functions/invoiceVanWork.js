'use strict';

// A technician sees the work assigned to this order. The customer, billing and
// visit reconciliation still own the full appointment scope on the primary.
function describe(lines) {
  if (!Array.isArray(lines) || !lines.length) return null;
  const grouped = new Map();
  let quantity = 0;
  for (const line of lines) {
    const label = typeof line?.label === 'string' && line.label.trim().slice(0, 240);
    if (!label || !Number.isSafeInteger(line.quantity) || line.quantity < 1) return null;
    const source = line.equipmentSource === 'demac' ? ' · equipo vendido por DEMAC'
      : line.equipmentSource === 'customer' ? ' · equipo del cliente' : '';
    const key = label + source;
    grouped.set(key, (grouped.get(key) || 0) + line.quantity);
    quantity += line.quantity;
  }
  return { work: [...grouped].map(([label, count]) => count + ' × ' + label).join(' · '), quantity };
}

function sameLines(left, right) {
  return Array.isArray(left) && left.length === right.length && right.every((line, index) => (
    ['id', 'serviceId', 'quantity', 'label', 'equipmentSource'].every(key => left[index]?.[key] === line[key])
  ));
}

function invoiceVanWork(order, appointment) {
  if (!appointment?.sourceInvoice?.id || appointment.workloadSupport !== true ||
      !appointment.offerId || order.bookingOfferId !== appointment.offerId ||
      !order.appointmentId || order.appointmentId !== (appointment.appointmentId || appointment.id) ||
      (appointment.customerId && appointment.customerId !== order.clientId) ||
      (appointment.propertyId && appointment.propertyId !== order.propertyId) ||
      !Array.isArray(appointment.workOrderIds) || !appointment.workOrderIds.includes(order.id)) return null;

  const own = describe(order.invoiceAssignment);
  if (!own) return null;
  const lanes = appointment.assignments;
  const index = appointment.workOrderIds.indexOf(order.id);
  const lane = lanes?.[index];
  if (lane && (lane.vanId !== order.vanId || lane.role !== order.appointmentAssignmentRole)) return null;
  const slots = lane?.slots ?? order.scheduledSlots;
  const capacity = Number.isSafeInteger(slots) && slots > 0 ? ' · ' + slots + (slots === 1 ? ' cupo' : ' cupos') : '';
  const summary = own.work + capacity;
  const assignment = { summary, quantity: own.quantity, instructions: 'Esta van · ' + summary };

  // Work orders and assignments have the same primary/support ordering.
  // Never take a crew name from a snapshot saved before a reassignment.
  if (!Array.isArray(lanes) || lanes.length !== 2 || appointment.workOrderIds.length !== 2) return assignment;
  const peer = lanes[1 - index];
  if (!lane || !peer?.vanId || peer.vanId === order.vanId) return assignment;
  const name = lane.vanName || lane.vanId;
  const other = peer.vanName || peer.vanId;
  const groups = appointment.invoiceVanAssignments;
  const companion = Array.isArray(groups) && groups.length === 2 && sameLines(groups[index]?.lines, order.invoiceAssignment)
    ? describe(groups[1 - index]?.lines) : null;
  const coordination = companion
    ? other + ' hará otro trabajo en la misma dirección · ' + companion.work
    : other + ' realizará su propia parte del trabajo en la misma dirección.';
  const separate = own.quantity === 1 && companion?.quantity === 1 &&
    [own, companion].every(item => /\b(?:installation|instalación|install)\b/i.test(item.work))
    ? 'Cada equipo instala un aire distinto.' : 'Cada equipo realiza únicamente su parte.';
  return {
    ...assignment,
    coordination: [coordination, separate].join('\n'),
    instructions: [name + ' · ' + summary, coordination, separate].join('\n'),
  };
}

module.exports = { invoiceVanWork };
