import type { Guidance } from './guided-items';
import { isMeterUnit, isPieceUnit } from '../../../../functions/inventoryUnits.js';

export { billingName, invoiceDueDate } from '../../../../functions/commercialTerms.js';

export type DocumentType = 'estimate' | 'invoice';
export type IncomeAccount = {
  id: string;
  code: string;
  name: string;
  parentId: string | null;
  active: boolean;
  type: string;
};
export type SaleLine = {
  guided?: Guidance;
  id: string;
  catalogItemId: string;
  kind: 'service' | 'product';
  inventoryUnit?: string;
  label: string;
  description?: string;
  btu?: number;
  quantity: number;
  unitCents: number;
  /** Total discount on this line. The catalog rate is gross and totalCents is net. */
  discountCents?: number;
  discountBps?: number;
  totalCents: number;
  accountId: string;
  account?: { code: string; name: string };
};
export type QuotedSale = { lines: SaleLine[]; totalCents: number; quoteToken: string };
export type SourceReceipt = {
  paymentGroupId?: string;
  groupTotalCents?: number;
  groupSize?: number;
  reviewCount?: number;
  kind?: 'deposit_refund';
  originalReceiptId?: string;
  id: string;
  number?: string;
  estimateId?: string;
  amountCents: number;
  method: string;
  date?: string;
  reference?: string;
  status?: string;
};
export type InvoiceAdjustment = {
  id: string;
  number: string;
  date: string;
  createdBy: string;
  createdAt: string;
  invoiceId: string;
  type: 'credit_note' | 'refund';
  reference: string;
  reason: string;
  amountCents: number;
  method?: string;
  lines?: { lineId: string; amountCents: number; returnMovementId?: string; returnedQuantity?: number }[];
};
export type CommercialDocument = {
  id: string;
  number: string;
  type: DocumentType;
  status: 'issued' | 'approved' | 'converted';
  customerId: string;
  customerName: string;
  propertyId?: string;
  propertyName?: string;
  date: string;
  dueDate?: string;
  terms?: string;
  currency: string;
  totalCents: number;
  version: number;
  lines: SaleLine[];
  approvalReference?: string;
  invoiceId?: string;
  sourceEstimateId?: string;
  sourceAppointmentId?: string;
  paymentWarning?: boolean | string;
  receivedCents?: number;
  balanceCents?: number;
  depositRefunds?: {id:string; originalReceiptId:string; number:string; createdBy:string; amountCents:number; reason:string}[];
  adjustments?: InvoiceAdjustment[];
  creditedCents?: number;
  refundedCents?: number;
  refundDueCents?: number;
  receivedCentsAtIssue?: number;
  receiptsAtIssue?: SourceReceipt[];
};
export type AppointmentSource = {
  appointmentId: string;
  customerId: string;
  propertyId?: string;
  customerName?: string;
  propertyName?: string;
  chargeVersion: number;
  lines: (Pick<SaleLine, 'id' | 'catalogItemId' | 'quantity' | 'unitCents' | 'totalCents' | 'inventoryUnit'> & {
    label?: string;
    description?: string;
  })[];
  totalCents: number;
  receivedCents: number;
  receipts: SourceReceipt[];
};
export const money = (cents: number) =>
  'Afl ' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Use the unit captured on the sale. Looking up today's catalog when reprinting
// an older invoice could give a different meaning to its quantity.
export function saleUnit(unit?: string) {
  if (!unit) return '';
  if (isMeterUnit(unit)) return 'm';
  if (isPieceUnit(unit)) return 'unit';
  return unit;
}
export function saleQuantity(line: Pick<SaleLine, 'quantity' | 'inventoryUnit'>) {
  const unit = saleUnit(line.inventoryUnit);
  const suffix = unit === 'unit' && line.quantity !== 1 ? 'units' : unit;
  return [line.quantity.toLocaleString('en-US', { maximumFractionDigits: 3 }), suffix].filter(Boolean).join(' ');
}
export function saleRate(line: Pick<SaleLine, 'unitCents' | 'inventoryUnit'>) {
  const unit = saleUnit(line.inventoryUnit);
  return money(line.unitCents) + (unit ? ' / ' + unit : '');
}
export function parseAfl(value: string): number | null {
  if (!/^(?:\d+|\d*\.\d{1,2})$/.test(value)) return null;
  const [units, fraction = ''] = value.split('.');
  const cents = Number(units) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}
export const discountTotal = (lines: SaleLine[]) =>
  lines.reduce((total, line) => total + (line.discountCents ?? 0), 0);
export function arubaDate() {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Aruba',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}
export const statusLabel = { issued: 'Issued', approved: 'Approved', converted: 'Invoiced' };
export const documentLabel = { estimate: 'Estimate', invoice: 'Invoice' };

// Lifecycle and settlement are separate. Only current balances can establish
// payment, especially on appointment invoices whose later receipts live in Booking.
export function paymentStatus(doc: CommercialDocument, today = arubaDate()) {
  if (doc.type === 'estimate') return statusLabel[doc.status];
  const { balanceCents, receivedCents, totalCents, creditedCents = 0, refundedCents = 0, refundDueCents = 0 } = doc;
  if (doc.paymentWarning || balanceCents == null || receivedCents == null ||
      ![balanceCents, receivedCents, totalCents, creditedCents, refundedCents, refundDueCents].every(Number.isSafeInteger) ||
      Math.min(receivedCents, totalCents, creditedCents, refundedCents, refundDueCents) < 0 ||
      creditedCents > totalCents || refundedCents > receivedCents ||
      balanceCents - refundDueCents !== totalCents - creditedCents - (receivedCents - refundedCents))
    return 'Check balance';
  if (balanceCents < 0) return 'Customer credit';
  if (refundDueCents > 0) return 'Refund due';
  if (balanceCents === 0) {
    if (totalCents === 0) return 'No charge';
    return creditedCents === totalCents ? 'Fully credited' : 'Paid';
  }
  const partial = receivedCents > refundedCents;
  if (doc.dueDate && doc.dueDate < today) return partial ? 'Overdue · Partially paid' : 'Overdue';
  return partial ? 'Partially paid' : 'Unpaid';
}

export function incomeChoices(accounts: IncomeAccount[]) {
  // Only active posting accounts can classify a sale. Display the complete hierarchy.
  const parentIds = new Set(accounts.filter((account) => account.active).map((account) => account.parentId));
  const byId = new Map(accounts.map((account) => [account.id, account]));
  return accounts
    .filter((account) => account.active && account.type === 'income' && !parentIds.has(account.id))
    .map((account) => {
      const names = [account.name],
        seen = new Set([account.id]);
      let parent = account.parentId ? byId.get(account.parentId) : undefined;
      while (parent && !seen.has(parent.id)) {
        if (!parent.active) return null;
        seen.add(parent.id);
        names.unshift(parent.name);
        parent = parent.parentId ? byId.get(parent.parentId) : undefined;
      }
      return { id: account.id, label: account.code + ' · ' + names.join(' / ') };
    })
    .filter((item): item is { id: string; label: string } => item !== null)
    .sort((a, b) => a.label.localeCompare(b.label));
}

export type StockLine = {
  movementId?: string;
  lineId: string;
  locationId: string;
  rollId?: string;
  rollRemaining?: number;
  recipient: string;
  quantity: number;
  status: 'reserved' | 'released' | 'delivered';
  version: number;
};
export const methodLabel: Record<string, string> = {
  cash: 'Cash',
  transfer: 'Bank transfer',
  pos: 'Card (POS / Swipe)',
  suave: 'SUAVE',
};

export function availableCredit(doc: CommercialDocument, line: SaleLine) {
  return (doc.adjustments || []).reduce((remaining, event) => remaining -
    (event.lines?.find(item => item.lineId === line.id)?.amountCents ?? 0), line.totalCents);
}
export function adjustmentLabel(event: InvoiceAdjustment) {
  return event.type === 'credit_note' ? 'Credit Note' : 'Refund';
}
