import { callOfficeBookingAuthority } from './office-booking-authority';

export type ChargeLineInput = { id: string; workLineId?: string; presetId?: string; serviceId?: string; label: string; description?: string; btu?: number | string | null; quantity: number | string; unitPrice?: number | string | null; reason?: string };
export type PaymentMethod = 'cash' | 'transfer' | 'pos' | 'suave';
export type PaymentInput = { method: PaymentMethod; amount: string; reference: string; receivedAt?: string; receivedDate?: string; note?: string };
export type ChargeDraft = { lines: ChargeLineInput[]; quoteToken?: string; note?: string; payment?: PaymentInput | null; purpose?: 'projection' };
export type ChargeLine = ChargeLineInput & { quantityMillis: number; baseUnitCents: number | null; unitCents: number | null; totalCents: number | null; pendingReason: string; manualPrice: boolean; pricingVersion: string; overrideCents: number | null; projectionOnly?: boolean; retainedPrice?: boolean };
export type ChargeCandidateEvidence = { fingerprint: string; records: { id: string; revisionNumber: number; status: string; lines: { description: string; quantity: number; lineTotal: number }[]; blockers: { message: string }[] }[] };
export type ChargeQuote = { lines: ChargeLine[]; totalCents: number | null; knownTotalCents: number; currency: 'AWG'; capturedAt: string; quoteToken: string; note?: string; actor?: { id: string; name: string }; candidateEvidence?: ChargeCandidateEvidence };
export type ChargeState = { schemaVersion: 1; version: number; originalEstimate: ChargeQuote | null; estimate: ChargeQuote | null; final: ChargeQuote | null; receivedCents: number; paymentCount: number };
export type PaymentSnapshot = { amountCents: number; method: PaymentMethod; reference: string; receivedAt: string; receivedDate?: string; note?: string };
export type AppointmentPayment = PaymentSnapshot & { id: string; source: string; createdAt: string; createdByName: string; updatedAt?: string; updatedByName?: string; status: 'recorded' | 'voided'; voidReason?: string; voidedAt?: string; voidedByName?: string };
export type ChargeHistory = { id: string; action: string; at: string; actor: { id: string; name: string }; reason?: string; amountCents?: number; after?: ChargeQuote; version: number; paymentId?: string; paymentBefore?: PaymentSnapshot; paymentAfter?: PaymentSnapshot };
export type ChargeRecord = { success: true; nativeInvoiceId?: string; state: ChargeState | null; payments: AppointmentPayment[]; history: ChargeHistory[]; blocker: string; candidateEvidence?: ChargeCandidateEvidence; appointmentStatus: string; workItems?: ChargeLineInput[]; paymentCorrections?: boolean };
export function paymentDate(value: { receivedAt?: string; receivedDate?: string }) {
  if (value.receivedDate) return value.receivedDate;
  const timestamp = Date.parse(value.receivedAt || '');
  return Number.isFinite(timestamp) ? new Date(timestamp - 4 * 3600000).toISOString().slice(0, 10) : '';
}
export function paymentDateInput(date: string) {
  return { receivedDate: date, receivedAt: /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T04:00:00.000Z` : '' };
}
export const paymentMethods: { id: PaymentMethod; label: string }[] = [{ id: 'cash', label: 'Efectivo' }, { id: 'transfer', label: 'Transferencia' }, { id: 'pos', label: 'POS' }, { id: 'suave', label: 'SUAVE' }];
export const chargeMoney = (cents: number | null | undefined) => cents === null || cents === undefined ? 'Por confirmar' : `Afl. ${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export function chargeInputFromQuote(quote: ChargeQuote | null | undefined): ChargeLineInput[] {
  return (quote?.lines || []).map(line => ({ id: line.id, workLineId: line.workLineId, presetId: line.presetId, serviceId: line.serviceId,
    label: line.label, ...(line.description !== undefined ? { description: line.description } : {}), btu: line.btu, quantity: line.quantityMillis / 1000,
    // Freeze the last agreed price when editing an existing monetary record.
    unitPrice: line.unitCents === null || line.projectionOnly ? '' : (line.unitCents / 100).toFixed(2),
    reason: line.reason || 'Precio conservado del registro anterior' }));
}
export function bookingChargeDraft(seeds: ChargeLineInput[], draft: ChargeDraft | null): ChargeDraft | undefined {
  if (!seeds.length) return undefined;
  const lines = seeds.flatMap<ChargeLineInput>(seed => {
    const saved = draft?.lines.filter(line => line.workLineId === seed.workLineId) || [];
    if (saved.length > 1 && saved.reduce((sum, line) => sum + Number(line.quantity), 0) === Number(seed.quantity)) {
      return saved.map(line => ({ ...line, label: seed.label, presetId: seed.presetId }));
    }
    return [{ ...seed, ...draft?.lines.find(line => line.id === seed.id), quantity: seed.quantity, label: seed.label,
      workLineId: seed.workLineId, presetId: seed.presetId }];
  }).concat(draft?.lines.filter(line => !line.workLineId) || []);
  return { lines, purpose: 'projection', quoteToken: JSON.stringify(lines) === JSON.stringify(draft?.lines) ? draft?.quoteToken : undefined,
    note: draft?.note || '', payment: draft?.payment || null };
}
export function quoteAppointmentCharges(lines: ChargeLineInput[], context?: { appointmentId: string; expectedVersion: number }, purpose: 'projection' | 'final' = 'final') { return callOfficeBookingAuthority<{ success: true; quote: ChargeQuote }>('quote_appointment_charges', { lines, ...context, purpose }); }
export function getAppointmentCharges(appointmentId: string) { return callOfficeBookingAuthority<ChargeRecord>('get_appointment_charges', { appointmentId }); }
export function mutateAppointmentCharges(action: string, data: Record<string, unknown>) { return callOfficeBookingAuthority<{ success: true; state: ChargeState; replayed?: boolean }>(action, data, 20_000); }
export function newChargeRequestId() { return `charge-${crypto.randomUUID()}`; }

// Optional metadata keeps clients compatible with the previous read response.
// Prices always come from quoteAppointmentCharges, never from this search list.
export type ChargeCatalogItem = { id: string; name: string; itemType?: 'Servicio' | 'Producto'; description?: string; category?: string; sku?: string; durationMinutes?: number | null; presetId?: string };

// Old drafts predate descriptions. Copy catalog text into those draft lines once;
// an explicit empty string is an intentional invoice edit and must stay empty.
export function fillMissingChargeDescriptions(lines: ChargeLineInput[], catalog: ChargeCatalogItem[]) {
  if (!lines.some(line => line.description === undefined && line.serviceId)) return lines;
  const byId = new Map(catalog.map(item => [item.id, item]));
  let changed = false;
  const next = lines.map(line => {
    const item = line.description === undefined && line.serviceId ? byId.get(line.serviceId) : undefined;
    if (!item || typeof item.description !== 'string') return line;
    changed = true;
    return { ...line, description: item.description };
  });
  return changed ? next : lines;
}
export function listChargeServices() { return callOfficeBookingAuthority<{ success: true; services: ChargeCatalogItem[] }>('list_charge_services', {}); }
