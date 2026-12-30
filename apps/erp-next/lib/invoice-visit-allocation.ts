import type { InvoicePlan } from './document-booking';
import { optionAssignmentStart, optionPrimaryAssignment, optionSupportWindows } from './live-appointment-edit-state';
import type { OfficeBookingOption, OfficeSupportSlotCandidate } from './office-booking-authority';

export type InvoiceSupport = { vanId: string; vanName: string; starts: string[] };

// Keep the original line IDs for Booking Authority. Group only the readable
// description, so repeated installations do not become duplicate text.
export function invoiceWorkDescription(lines: InvoicePlan['lines']) {
  const quantities = new Map<string, number>();
  for (const line of lines) quantities.set(line.label, (quantities.get(line.label) ?? 0) + line.quantity);
  return Array.from(quantities, ([label, quantity]) => `${quantity} × ${label}`).join('\n');
}

// Keep mutable crew assignments out of the saved operator notes. The field
// projection derives them from the current booking, including after a move.
export function invoiceTechnicianInstructions(number: string, plan: InvoicePlan) {
  return [`Invoice: ${number}`, ...plan.materials].join('\n');
}

// The authority assigns complete units from the end of the invoice to
// support. Preview that distribution separately from technician notes.
export function invoiceSplitPreview(plan: InvoicePlan, support: InvoiceSupport) {
  let minutes = support.starts.length * 60;
  const primary = [];
  const helper = [];
  for (const line of [...plan.lines].reverse()) {
    const count = Math.min(line.quantity, Math.floor(minutes / line.durationMinutesPerUnit));
    if (count) helper.unshift({ ...line, quantity: count });
    if (line.quantity > count) primary.unshift({ ...line, quantity: line.quantity - count });
    minutes -= count * line.durationMinutesPerUnit;
  }
  if (!minutes && primary.length && helper.length) {
    return [`Primary · ${invoiceWorkDescription(primary)}`, `Support · ${invoiceWorkDescription(helper)}`];
  }
  return [];
}

// Walk the same whole units in invoice order as Booking Authority. An
// installation line can have quantity two with one unit on each van.
export function invoiceEquipmentRows(plan: InvoicePlan, support: InvoiceSupport, primary: string) {
  const rows: { key: string; lineId: string; unit: number; label: string;
    van: string; source?: 'demac' | 'customer' }[] = [];
  let remaining = plan.lines.reduce((n, l) => n + l.durationMinutesPerUnit * l.quantity, 0) - support.starts.length * 60;
  for (const line of plan.lines) {
    if (!line.installation) {
      remaining -= line.durationMinutesPerUnit * line.quantity;
      continue;
    }
    for (let unit = 1; unit <= line.quantity; unit++) {
      rows.push({ key: JSON.stringify([plan.workToken, line.id, unit]), lineId: line.id, unit,
        van: remaining > 0 ? primary : support.vanName, label: line.label, source: line.equipmentSource });
      remaining -= line.durationMinutesPerUnit;
    }
  }
  return rows;
}

// The timetable supplies a proposal. Only the server can identify available
// support spots, and a partial match must never result in a different allocation.
export function invoiceSupportIds(support: InvoiceSupport, candidates: OfficeSupportSlotCandidate[]) {
  const ids: string[] = [];
  for (const time of support.starts) {
    const candidate = candidates.find(item => item.vanId === support.vanId && item.time === time);
    if (!candidate || candidate.slots !== 1 || ids.includes(candidate.id)) return null;
    ids.push(candidate.id);
  }
  return ids.length ? ids : null;
}

export function matchesInvoiceAllocation(option: OfficeBookingOption, requiredSpots: number, support?: InvoiceSupport) {
  const primary = optionPrimaryAssignment(option);
  if (!primary || primary.role === 'support' || optionAssignmentStart(option, primary) !== option.time) return false;
  if (!support) return option.assignments.length === 1 && primary.slots === requiredSpots;
  const [helper] = optionSupportWindows(option);
  return option.assignments.length === 2 && Boolean(helper)
    && helper.assignment.vanId === support.vanId && helper.assignment.vanId !== primary.vanId
    && helper.start === option.time && helper.start === support.starts[0]
    && helper.assignment.slots === support.starts.length
    && primary.slots > 0 && primary.slots + helper.assignment.slots === requiredSpots;
}
