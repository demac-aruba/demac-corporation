import type { Guidance } from './guided-items';
import type { DocumentType } from './documents-types';

export const paymentTerms = ['Due on delivery', 'Due on receipt', 'Net 15', 'Net 30', 'Net 60', 'custom'] as const;
export type Term = typeof paymentTerms[number];
export type Row = {
  guided?: Guidance;
  key: string; catalogItemId: string; quantity: string; discount: string; btu: string; description: string;
  discountMode?: 'amount' | 'percent'; // Older drafts and issued revisions hold an amount.
};
export type FormData = {
  customerId: string; propertyId: string; date: string; manualDueDate: string;
  term: Term; notes: string; rows: Row[];
};
export function blankRow(): Row {
  return { key: crypto.randomUUID(), catalogItemId: '', quantity: '1', discount: '', btu: '', description: '' };
}
// A previous bundle must never interpret a percentage draft as an amount after rollback.
const key = (uid: string, type: DocumentType, version = 'v2') =>
  'demac.erp.document-draft.' + version + '.' + type + '.' + encodeURIComponent(uid);
const invalid = 'This draft could not be read. Discard it to start a new document.';
export function readDraft(storage: Storage, uid: string, type: DocumentType): FormData | null {
  const raw = storage.getItem(key(uid, type)) ?? storage.getItem(key(uid, type, 'v1'));
  if (raw === null) return null;
  try {
    const value: FormData = JSON.parse(raw);
    if (!paymentTerms.includes(value.term) ||
      [value.customerId, value.propertyId, value.date, value.manualDueDate, value.notes].some(x => typeof x !== 'string') ||
      !Array.isArray(value.rows) || value.rows.length < 1 || value.rows.length > 60 ||
      value.rows.some(r => [r.catalogItemId, r.quantity, r.discount, r.btu, r.description].some(x => typeof x !== 'string') ||
        (r.discountMode !== undefined && r.discountMode !== 'amount' && r.discountMode !== 'percent')))
      throw Error(invalid);
    return { ...value, rows: value.rows.map(row => ({ ...row, key: crypto.randomUUID() })) };
  } catch { throw Error(invalid); }
}
export function saveDraft(storage: Storage, uid: string, type: DocumentType, draft: FormData) {
  // No quotes, balances, credentials, customer profile or document numbers in a draft.
  storage.setItem(key(uid, type), JSON.stringify(draft));
  storage.removeItem(key(uid, type, 'v1'));
}
export function discardDraft(storage: Storage, uid: string, type: DocumentType) {
  storage.removeItem(key(uid, type, 'v1'));
  storage.removeItem(key(uid, type));
}
