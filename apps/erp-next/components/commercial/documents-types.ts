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
  label: string;
  description?: string;
  btu?: number;
  quantity: number;
  unitCents: number;
  totalCents: number;
  accountId: string;
  account?: { code: string; name: string };
};
export type QuotedSale = { lines: SaleLine[]; totalCents: number; quoteToken: string };
export type SourceReceipt = {
  id: string;
  amountCents: number;
  method: string;
  date?: string;
  reference?: string;
  status?: string;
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
  lines: (Pick<SaleLine, 'id' | 'catalogItemId' | 'quantity' | 'unitCents' | 'totalCents'> & {
    label?: string;
    description?: string;
  })[];
  totalCents: number;
  receivedCents: number;
  receipts: SourceReceipt[];
};
export const money = (cents: number) =>
  'Afl ' + (cents / 100).toLocaleString('es', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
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
  lineId: string;
  locationId: string;
  recipient: string;
  quantity: number;
  status: 'reserved' | 'released' | 'delivered';
  version: number;
};
export const methodLabel: Record<string, string> = {
  cash: 'Efectivo',
  transfer: 'Transferencia bancaria',
  pos: 'POS',
  suave: 'SUAVE',
};
