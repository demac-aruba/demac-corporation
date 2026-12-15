import { blankBill, blankLine, evaluateLine, saleQuote } from '../../../../functions/supplierBillCosting.js';
import { evaluateRollPurchase, evaluatePackPurchase } from '../../../../functions/supplierRollCost.js';
import { isPieceUnit, isMeterUnit } from '../../../../functions/inventoryUnits.js';
import type { BillDraft, BillLine } from '../../../../functions/supplierBillCosting.js';
import type { Expense } from './accounting-model';

export const purchaseUses = {
  equipment: 'Equipo o producto para venta',
  material: 'Material para venta',
  consumable: 'Insumo para venta',
  internal: 'Insumo de uso interno',
} as const;
export type PurchaseUse = keyof typeof purchaseUses;
export { isMeterUnit, isPieceUnit };
export type SupplierBillLine = {
  key: string; itemId: string; isNew: boolean; use: PurchaseUse;
  name: string; sku: string; unit: string; quantity: string; unitCost: string;
  rollLength?: string; packSize?: string; baseKey?: string;
  importOverride: string | null; accountId: string;
  marketing: string; profit: string; operations: string; finalPrice: string;
  expectedToken: string | null; expectedPolicyVersion: number; otherReplacementCents?: number;
};
export type SupplierBillHeader = {
  date: string; supplier: string; reference: string; currency: 'AWG' | 'USD';
  wire: string; generalImport: string;
};

export function newPurchaseLine(use: PurchaseUse = 'equipment'): SupplierBillLine {
  const key = crypto.randomUUID();
  return {
    key, itemId: '', isNew: false, use, name: '', sku: '', unit: '', quantity: '1', unitCost: '', rollLength: undefined, packSize: undefined,
    importOverride: null, accountId: use === 'equipment' ? 'inventory-equipment' : 'inventory-materials',
    marketing: '', profit: '', operations: '', finalPrice: '', expectedToken: null, expectedPolicyVersion: 0, otherReplacementCents: 0,
  };
}

// Children carry purchase terms only. Read shared catalog fields from the
// indicated base each time, including after editing the base or reordering rows.
export function purchaseLinesWithSharedTerms(lines: SupplierBillLine[]) {
  return lines.map(line => {
    const base = line.baseKey && lines.find(row => row.key === line.baseKey);
    return base ? { ...base, key:line.key, baseKey:line.baseKey, quantity:line.quantity,
      unitCost:line.unitCost, rollLength:line.rollLength, packSize:line.packSize, importOverride:line.importOverride } : line;
  });
}

export function previewPurchaseLine(header: SupplierBillHeader, line: SupplierBillLine, taxDate: string) {
  const bill: BillDraft = { ...blankBill(taxDate), currency: header.currency, wire: header.wire,
    generalImport: header.generalImport };
  const pricingLine: BillLine = { ...blankLine(), ...line,
    use: line.use === 'internal' ? 'consumable' : line.use === 'equipment' ? 'product' : 'material' };
  const size = (text: string) => /^\d+$/.test(text.trim()) ? Number(text) : 0;
  const purchase = { ...pricingLine, unit: line.unit.trim() };
  const preview = line.rollLength !== undefined
    ? { ...evaluateRollPurchase(bill, purchase, line.use === 'material' ? size(line.rollLength) : 0), pack:null }
    : line.packSize !== undefined
      ? { ...evaluatePackPurchase(bill, purchase, size(line.packSize)), roll:null }
      : { ...evaluateLine(bill, pricingLine, 'projected'), roll:null, pack:null };
  if (!preview.quote || !preview.cost || !line.otherReplacementCents) return preview;
  const totalReplacement = preview.cost.landed + BigInt(line.otherReplacementCents);
  return { ...preview, quote: saleQuote(totalReplacement, pricingLine, 'projected', bill) };
}

export function supplierBillCommand(header: SupplierBillHeader, lines: SupplierBillLine[], taxDate: string) {
  if (!header.supplier.trim() || !header.reference.trim() || !header.date)
    throw Error('Indica el proveedor, su número de factura y la fecha.');
  if (!lines.length || lines.length > 50) throw Error('La factura admite de 1 a 50 artículos.');
  const seen = new Set<string>();
  const presentations = new Set<string>();
  const payloadLines = purchaseLinesWithSharedTerms(lines).map((line, index) => {
    const fail = (message: string): never => { throw Error('Línea ' + (index + 1) + ' · ' + message); };
    if (!line.itemId || !line.name.trim() || !line.unit.trim() || !line.accountId)
      fail('Completa el artículo, la unidad y la cuenta de inventario.');
    if (line.isNew && !line.sku.trim()) fail('Indica el SKU del nuevo artículo.');
    if (!line.isNew && line.use !== 'internal' && !line.expectedToken)
      fail('Vuelve a seleccionar el artículo para cargar la versión del catálogo.');
    const identity = (line.use === 'internal' ? 'internal/' : 'sale/') + line.itemId;
    const baseIndex = lines.findIndex(row => row.key === line.baseKey && !row.baseKey);
    if (line.baseKey && (baseIndex < 0 || baseIndex >= index)) fail('Selecciona la presentación base del artículo.');
    if (seen.has(identity) && !line.baseKey) fail('El artículo ya está en la factura. Usa otra presentación o actualiza la cantidad.');
    if (line.rollLength !== undefined && line.packSize !== undefined) fail('Elige solo una presentación de compra.');
    const presentation = [identity, Number(line.rollLength || 0), Number(line.packSize || 0)].join('/');
    if (presentations.has(presentation)) fail('Esta presentación ya está en la factura. Actualiza su cantidad.');
    presentations.add(presentation);
    seen.add(identity);
    const preview = previewPurchaseLine(header, line, taxDate);
    if (preview.error || !preview.cost || preview.cost.supplierTotal <= 0n || preview.cost.landed <= 0n || preview.cost.landedTotal <= 0n)
      fail(preview.error || 'Revisa la cantidad y el costo puesto en Aruba.');
    if (isPieceUnit(line.unit.trim()) && !Number.isSafeInteger(Number(line.quantity.replace(',', '.'))))
      fail('Los artículos por pieza se compran en unidades enteras.');
    const { key: _key, otherReplacementCents: _otherCosts, rollLength, packSize, baseKey, ...data } = line;
    return { ...data, ...(baseKey && { presentationOf: baseIndex + 1 }),
      ...(preview.roll && { rollLength: Number(rollLength) }), ...(preview.pack && { packSize:Number(packSize) }),
      name: data.name.trim(), sku: data.sku.trim(), unit: data.unit.trim() };
  });
  return { ...header, supplier: header.supplier.trim(), reference: header.reference.trim(), lines: payloadLines };
}

export function receivedUnits(expense: Expense, lineId: string) {
  const millis = (expense.stockReceipts || []).filter(receipt => receipt.lineId === lineId)
    .reduce((total, receipt) => total + Math.round(receipt.quantity * 1000), 0);
  return millis / 1000;
}

export function pendingUnits(expense: Expense, line: Expense['lines'][number]) {
  if (!line.purchase) return 0;
  return (Math.round(line.purchase.quantity * 1000) - Math.round(receivedUnits(expense, line.lineId) * 1000)) / 1000;
}

export function supplierReceiptUnits(purchase: NonNullable<Expense['lines'][number]['purchase']>, pending: number, quantity: string) {
  const raw = quantity.trim().replace(',', '.');
  const count = Number(raw);
  const roll = purchase.rollLength;
  const pack = purchase.packSize;
  const units = count * (roll ?? pack ?? 1);
  if (pack !== undefined && (roll !== undefined || !isPieceUnit(purchase.unit) ||
      !Number.isSafeInteger(pack) || pack < 2 || pack > 100000 ||
      !Number.isSafeInteger(count) || !Number.isSafeInteger(units) || pending % pack !== 0))
    throw Error('Revisa el saldo y recibe empaques completos.');
  if (roll !== undefined && (!isMeterUnit(purchase.unit) || purchase.use !== 'material' ||
      !Number.isSafeInteger(roll) || roll < 1 || roll > 100000 ||
      !Number.isSafeInteger(count) || count > 1000 || pending % roll !== 0))
    throw Error('Revisa el saldo y recibe hasta 1.000 rollos completos por registro.');
  if (!/^\d+(?:\.\d{1,3})?$/.test(raw) || units <= 0 || units > pending ||
      ((purchase.use === 'equipment' || isPieceUnit(purchase.unit)) && !Number.isSafeInteger(units)))
    throw Error('Indica una cantidad dentro del saldo pendiente. Los equipos y las piezas se reciben en unidades enteras.');
  return units;
}
