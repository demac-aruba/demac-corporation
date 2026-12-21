import type { CommercialDocument } from '../components/commercial/documents-types';

export type BookingDocument = Pick<CommercialDocument, 'number' | 'type' | 'customerId' | 'propertyId'>;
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
