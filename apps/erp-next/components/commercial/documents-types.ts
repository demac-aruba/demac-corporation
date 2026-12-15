import { isMeterUnit, isPieceUnit } from '../../../../functions/inventoryUnits.js';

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
  totalCents: number;
  accountId: string;
  account?: { code: string; name: string };
};
export type QuotedSale = { lines: SaleLine[]; totalCents: number; quoteToken: string };
export type SourceReceipt = {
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
  receivedCents?: number;
  balanceCents?: number;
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
  'Afl ' + (cents / 100).toLocaleString('es', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Use the unit captured on the sale. Looking up today's catalog when reprinting
// an older invoice could give a different meaning to its quantity.
export function saleUnit(unit?: string) {
  if (!unit) return '';
  if (isMeterUnit(unit)) return 'm';
  if (isPieceUnit(unit)) return 'ud.';
  return unit;
}
export function saleQuantity(line: Pick<SaleLine, 'quantity' | 'inventoryUnit'>) {
  const unit = saleUnit(line.inventoryUnit);
  const suffix = unit === 'ud.' && line.quantity !== 1 ? 'uds.' : unit;
  return [line.quantity.toLocaleString('es', { maximumFractionDigits: 3 }), suffix].filter(Boolean).join(' ');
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
export const statusLabel = { issued: 'Emitida', approved: 'Aprobada', converted: 'Facturada' };
export const documentLabel = { estimate: 'Cotización', invoice: 'Factura' };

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
  cash: 'Efectivo',
  transfer: 'Transferencia bancaria',
  pos: 'Tarjeta (POS / Swipe)',
  suave: 'SUAVE',
};

export function availableCredit(doc: CommercialDocument, line: SaleLine) {
  return (doc.adjustments || []).reduce((remaining, event) => remaining -
    (event.lines?.find(item => item.lineId === line.id)?.amountCents ?? 0), line.totalCents);
}
export function adjustmentLabel(event: InvoiceAdjustment) {
  return event.type === 'credit_note' ? 'Nota de crédito' : 'Reembolso';
}
