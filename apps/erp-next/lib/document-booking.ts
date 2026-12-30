import { availableCredit, type CommercialDocument } from '../components/commercial/documents-types';

export type InvoiceWorkLine = {
  id: string; presetId: string; serviceId: string; label: string;
  quantity: number; durationMinutesPerUnit: number;
  installation?: boolean; equipmentSource?: 'demac' | 'customer';
};
export type InvoicePlan = {
  id: string; version: number; workToken: string; lines: InvoiceWorkLine[]; requiredSpots: number; materials: string[];
};
export type BookingDocument = Pick<CommercialDocument, 'number' | 'type' | 'customerId' | 'propertyId'> & {
  plan?: InvoicePlan;
  customerName?: string;
  propertyName?: string;
};
export type InvoiceWorkResult = {
  success: boolean;
  invoice: Pick<CommercialDocument, 'id' | 'version' | 'number' | 'customerId' | 'propertyId'> & { workToken: string };
  workLines: InvoiceWorkLine[];
  requiredSpots: number;
};

// Only include public line labels in the field checklist. Do not pass prices,
// internal sales decisions or payment details into scheduling.
export function invoicePlan(doc: CommercialDocument, work: InvoiceWorkResult): InvoicePlan | null {
  const { invoice, requiredSpots, workLines } = work;
  if (!work.success || !invoice?.workToken || invoice.id !== doc.id || invoice.number !== doc.number || invoice.version !== doc.version ||
      invoice.customerId !== doc.customerId || (invoice.propertyId || '') !== (doc.propertyId || '') ||
      !Number.isSafeInteger(requiredSpots) || requiredSpots < 1 ||
      !Array.isArray(workLines) || !workLines.length || workLines.some(line =>
        !line.id || !line.presetId || !line.serviceId || !line.label || !Number.isSafeInteger(line.quantity) ||
        line.quantity < 1 || !Number.isFinite(line.durationMinutesPerUnit) || line.durationMinutesPerUnit <= 0)) return null;
  const scheduled = new Set(workLines.map(line => line.id));
  if (scheduled.size !== workLines.length ||
      Math.ceil(workLines.reduce((n, line) => n + line.quantity * line.durationMinutesPerUnit, 0) / 60) !== requiredSpots ||
      workLines.some(item => !doc.lines.some(line => line.id === item.id && line.kind === 'service' &&
        line.catalogItemId === item.serviceId && line.quantity === item.quantity))) return null;
  return {
    id: doc.id, version: doc.version, workToken: invoice.workToken, requiredSpots, lines: workLines,
    materials: doc.lines.filter(line => !scheduled.has(line.id) &&
      (line.totalCents === 0 || availableCredit(doc, line) === line.totalCents))
      .map(line => line.quantity + ' × ' + line.label),
  };
}
type DocumentIntent = Pick<CommercialDocument, 'id' | 'type' | 'version'>;

export function canScheduleDocument(doc: CommercialDocument) {
  if (!doc.customerId || !doc.number || doc.sourceAppointmentId || doc.invoiceId) return false;
  if (doc.type === 'estimate') return doc.status === 'issued' || doc.status === 'approved';
  return doc.type === 'invoice' && doc.status === 'issued' && !(doc.creditedCents && doc.creditedCents >= doc.totalCents);
}

// Only a short-lived lookup key crosses pages. The document and CRM identities
// must be verified again before use. Normal visits to Scheduling ignore it.
const key = 'demac.erp-next.schedule-document.v1';
export const scheduleDocumentHash = '#from-document';

export function startDocumentBooking(storage: Storage, uid: string, { id, type, version }: DocumentIntent) {
  storage.setItem(key, JSON.stringify({ uid, id, type, version, at: Date.now() }));
}

export function takeDocumentBooking(storage: Storage, uid: string): DocumentIntent | null {
  const raw = storage.getItem(key);
  storage.removeItem(key);
  if (!raw) return null;
  const intent = JSON.parse(raw);
  const age = Date.now() - intent?.at;
  if (!intent || intent.uid !== uid || !uid || typeof intent.id !== 'string' || !intent.id ||
      !['estimate', 'invoice'].includes(intent.type) || !Number.isSafeInteger(intent.version) ||
      !(age >= 0 && age < 120_000)) return null;
  return { id: intent.id, type: intent.type, version: intent.version };
}

export function verifiedBookingDocument(intent: DocumentIntent, doc: CommercialDocument): BookingDocument | null {
  if (doc.id !== intent.id || doc.version !== intent.version || doc.type !== intent.type || !canScheduleDocument(doc)) return null;
  const { number, type, customerId, propertyId } = doc;
  return { number, type, customerId, propertyId };
}
