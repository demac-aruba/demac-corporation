export type PendingCommand = {
  userId: string;
  action: string;
  data: Record<string, unknown>;
  requestId: string;
};
const actions = new Set([
  'create_estimate',
  'update_estimate',
  'update_invoice',
  'create_invoice',
  'approve_estimate',
  'convert_estimate',
  'create_appointment_invoice',
  'update_invoice_stock',
  'reserve_invoice_products',
  'record_invoice_payment',
  'issue_credit_note',
  'record_invoice_refund',
  'review_payment',
  'record_customer_payment',
  'void_customer_payment',
  'record_estimate_payment',
  'save_item_account',
]);
const key = (uid: string) => 'demac.erp-next.commercial.documents.v1:' + encodeURIComponent(uid);
export function readPending(storage: Storage, uid: string): PendingCommand | null {
  const raw = storage.getItem(key(uid));
  if (!raw) return null;
  const record: PendingCommand = JSON.parse(raw);
  if (
    !record ||
    record.userId !== uid ||
    !actions.has(record.action) ||
    typeof record.requestId !== 'string' ||
    !record.requestId ||
    !record.data ||
    typeof record.data !== 'object' ||
    Array.isArray(record.data)
  )
    throw Error(
      'Could not verify the pending operation. Contact Administration before issuing another document.',
    );
  return record;
}
export function storePending(storage: Storage, record: PendingCommand) {
  const existing = readPending(storage, record.userId);
  if (existing && existing.requestId !== record.requestId)
    throw Error('Recover the pending operation first.');
  storage.setItem(key(record.userId), JSON.stringify(record));
}
export function clearPending(storage: Storage, record: PendingCommand) {
  if (readPending(storage, record.userId)?.requestId === record.requestId)
    storage.removeItem(key(record.userId));
}
