export type AccountType = 'income' | 'expense' | 'inventory_asset';

export const accountTypes: Record<AccountType, string> = {
  income: 'Ingresos',
  expense: 'Gastos',
  inventory_asset: 'Inventario',
};

export type Account = {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  parentId: string | null;
  active: boolean;
  version: number;
};

export type Expense = {
  id: string;
  date: string;
  supplier: string;
  reference: string;
  currency: 'AWG';
  status: 'active' | 'void';
  type?: string;
  supplierCurrency?: 'AWG' | 'USD';
  supplierTotalMinor?: number;
  landedTotalCents?: number;
  receiptStatus?: 'pending' | 'partial' | 'received';
  stockReceipts?: {
    lineId: string;
    itemId: string;
    itemKind: string;
    quantity: number;
    locationId: string;
    movementId: string;
    receivedAt: string;
  }[];
  lines: {
    lineId: string;
    purchase?: { itemId: string; itemKind: 'product' | 'material'; quantity: number; unit: string;
      packCount?: number; packSize?: number; packLandedCostCents?: number; presentationOf?: number;
      rollCount?: number; rollLength?: number; rollLandedCostCents?: number;
      unitLandedCostCents: number; use: 'equipment' | 'material' | 'consumable' | 'internal' };
    accountId: string;
    description: string;
    amountCents: number;
    account: Account & { path: { id: string; code: string; name: string }[] };
  }[];
  totalCents: number;
  expenseCents: number;
  inventoryCents: number;
  version: number;
};

export const reportKinds = {
  invoice: 'Venta facturada',
  receipt: 'Cobro',
  expense: 'Gasto',
  inventory_purchase: 'Compra de inventario',
  credit_note: 'Nota de crédito',
  refund: 'Reembolso',
  delivery: 'Costo de mercancía entregada',
  work_order: 'Materiales de orden de trabajo',
  return: 'Costo de mercancía devuelta',
  loss: 'Daño, pérdida o desperdicio',
  internal_use: 'Consumo interno',
  review: 'Revisión de inventario',
} as const;

export type ReportRow = {
  kind: keyof typeof reportKinds;
  date: string;
  documentId: string;
  number: string;
  lineId: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  description: string;
  amountCents: number | null;
  invoiceId?: string;
  discountCents?: number;
  appointmentId?: string;
  movementId?: string;
  returnMovementId?: string;
  movementType?: string;
  locationId?: string;
  rollId?: string;
  unit?: string;
  sourceExpenseId?: string;
  sourceLineId?: string;
  reviewReason?: string;
  party: string;
  itemKind?: string;
  catalogItemId?: string;
  accountPath?: string;
  accountHierarchy?: { id: string; code: string; name: string }[];
  reference?: string;
  method?: string;
  quantity?: number | string;
  sku?: string;
};

export function decimalCents(cents: number) {
  if (!Number.isSafeInteger(cents)) throw new Error('Importe fuera de rango.');
  const value = BigInt(Math.abs(cents));
  return (cents < 0 ? '-' : '') + String(value / 100n) + '.' + String(value % 100n).padStart(2, '0');
}
export const money = (cents: number) => {
  const [integer, fraction] = decimalCents(cents).split('.');
  return (
    'Afl ' +
    (cents < 0 ? '-' : '') +
    BigInt(integer.replace('-', '')).toLocaleString('es-AW') +
    ',' +
    fraction
  );
};
export function parseAmount(value: string): number | null {
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(value.trim())) return null;
  const [units, fraction = ''] = value.trim().split(/[.,]/);
  if (units.length > 16) return null;
  const cents = BigInt(units) * 100n + BigInt(fraction.padEnd(2, '0'));
  return cents > 0n && cents <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cents) : null;
}

export function orderedAccounts(accounts: Account[]): { account: Account; depth: number }[] {
  const children = new Map<string | null, Account[]>();
  for (const account of accounts) {
    const siblings = children.get(account.parentId) ?? [];
    siblings.push(account);
    children.set(account.parentId, siblings);
  }
  const result: { account: Account; depth: number }[] = [];
  function visit(parent: string | null, depth: number) {
    const siblings = children.get(parent) ?? [];
    siblings.sort((a, b) => a.code.localeCompare(b.code, 'es', { numeric: true }));
    for (const account of siblings) {
      result.push({ account, depth });
      visit(account.id, depth + 1);
    }
  }
  visit(null, 0);
  return result;
}

export function isDescendant(account: Account, ancestorId: string, accounts: Account[]): boolean {
  const visited = new Set<string>();
  let parent = account.parentId;
  while (parent && !visited.has(parent)) {
    if (parent === ancestorId) return true;
    visited.add(parent);
    parent = accounts.find((a) => a.id === parent)?.parentId ?? null;
  }
  return false;
}

function checkedSum(...amounts: number[]) {
  const cents = Number(amounts.reduce((sum, amount) => sum + BigInt(amount), 0n));
  if (!Number.isSafeInteger(cents)) throw new Error('El importe supera el máximo para una exportación.');
  return cents;
}

export function reportGroups(rows: ReportRow[]) {
  const totals = { invoice: 0, receipt: 0, expense: 0, inventory_purchase: 0 };
  const additional = { credit_note: 0, refund: 0, delivery: 0, work_order: 0, return: 0, loss: 0, internal_use: 0 };
  const pending = new Map<ReportRow, string>();
  let discountCents = 0;
  const credits = new Map<string, number>();
  const movements = new Set<string>();
  const deliveries = new Set<string>();
  for (const row of rows) {
    if (row.movementId) {
      if (movements.has(row.movementId)) throw new Error('El reporte repite una salida de inventario.');
      movements.add(row.movementId);
    }
    const link = JSON.stringify([row.invoiceId, row.lineId]);
    if (row.kind === 'delivery' || (row.kind === 'review' && row.movementType === 'commercial_reservation_committed' &&
        row.lineId !== row.movementId && row.invoiceId)) {
      if (!row.invoiceId || !row.movementId || deliveries.has(link))
        throw new Error('La entrega no corresponde a una única línea de venta.');
      deliveries.add(link);
    }
    if (row.kind === 'review') {
      if (row.amountCents !== null || !row.reviewReason) throw new Error('La incidencia requiere conciliación.');
      pending.set(row, row.reviewReason);
      continue;
    }
    const amount = row.amountCents;
    const negative = ['credit_note', 'refund', 'return'].includes(row.kind);
    if (!Object.hasOwn(reportKinds, row.kind) || amount === null || !Number.isSafeInteger(amount) ||
        (negative ? amount > 0 : amount < 0)) throw new Error('El reporte incluye un importe o tipo desconocido.');
    if (row.kind === 'invoice' && row.discountCents !== undefined) {
      if (!Number.isSafeInteger(row.discountCents) || row.discountCents < 0)
        throw new Error('El descuento requiere conciliación.');
      discountCents = checkedSum(discountCents, row.discountCents);
    }
    if (row.kind === 'credit_note') {
      if (!row.invoiceId) throw new Error('La nota de crédito requiere una factura.');
      credits.set(link, checkedSum(credits.get(link) || 0, -amount));
    }
    if (row.kind === 'invoice' || row.kind === 'receipt' || row.kind === 'expense' || row.kind === 'inventory_purchase')
      totals[row.kind] = checkedSum(totals[row.kind], amount);
    else additional[row.kind] = checkedSum(additional[row.kind], amount);
  }
  for (const row of rows) {
    if (row.kind !== 'invoice' || row.itemKind !== 'product') continue;
    const key = JSON.stringify([row.documentId, row.lineId]);
    if (deliveries.has(key) || (credits.has(key) && credits.get(key) === row.amountCents)) continue;
    pending.set(row, row.appointmentId ? 'Concilia la salida con la orden de la cita ' + row.appointmentId + '.'
      : 'Falta la entrega de esta línea al cierre del período.');
  }
  const netSales = checkedSum(totals.invoice, additional.credit_note);
  const netCash = checkedSum(totals.receipt, additional.refund);
  const costs = checkedSum(additional.delivery, additional.work_order, additional.return);
  const gross = pending.size ? null : checkedSum(netSales, -costs);
  const operating = gross === null ? null : checkedSum(gross, -totals.expense, -additional.loss, -additional.internal_use);
  const statement = [
    { label: 'Importe antes de descuentos', value: checkedSum(totals.invoice, discountCents) },
    { label: 'Descuentos en factura', value: -discountCents },
    { label: 'Ventas facturadas', value: totals.invoice, total: true },
    { label: 'Notas de crédito', value: additional.credit_note },
    { label: 'Ventas netas', value: netSales, total: true },
    { label: 'Productos y materiales entregados', value: -additional.delivery },
    { label: 'Materiales consumidos en órdenes de trabajo', value: -additional.work_order },
    { label: 'Costo recuperado por devoluciones físicas', value: -additional.return },
    { label: 'Costo de ventas documentado (COGS)', value: -costs, total: true },
    { label: 'Utilidad bruta', value: gross, total: true },
    { label: 'Gastos registrados', value: -totals.expense },
    { label: 'Daños, pérdidas y desperdicios', value: -additional.loss },
    { label: 'Consumo interno', value: -additional.internal_use },
    { label: 'Resultado operativo', value: operating, total: true },
  ];
  return { totals, additional, netSales, netCash, costs, gross, operating, statement, pending };
}

function csvText(value: string | number | undefined | null): string {
  let text = String(value ?? '');
  if (/^\s*[=+@-]|^[\t\r\n]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export type ReportPeriod = { from: string; to: string; asOf: string };

export function accountantCsv(rows: ReportRow[], period: ReportPeriod): string {
  const { pending } = reportGroups(rows);
  const header = [
    'Desde',
    'Hasta',
    'Corte UTC',
    'Tipo',
    'Fecha Aruba',
    'Documento',
    'ID documento',
    'ID línea',
    'Cliente o proveedor',
    'Código de cuenta',
    'Cuenta',
    'Jerarquía de cuenta',
    'Concepto',
    'Tipo de artículo',
    'ID catálogo',
    'SKU',
    'Cantidad',
    'Referencia',
    'Método de pago',
    'Unidad',
    'Factura vinculada',
    'Cita',
    'Movimiento de inventario',
    'Devolución vinculada a crédito',
    'Operación física',
    'Ubicación',
    'Rollo',
    'Compra de origen',
    'Línea de compra',
    'Observaciones',
    'Descuento ya aplicado (AWG)',
    'Importe (AWG)',
  ].join(',');
  const lines = rows.map((row) => {
    const fields = [
      period.from,
      period.to,
      period.asOf,
      reportKinds[row.kind],
      row.date,
      row.number,
      row.documentId,
      row.lineId,
      row.party,
      row.accountCode,
      row.accountName,
      row.accountPath,
      row.description,
      row.itemKind,
      row.catalogItemId,
      row.sku,
      row.quantity,
      row.reference,
      row.method,
      row.unit,
      row.invoiceId,
      row.appointmentId,
      row.movementId,
      row.returnMovementId,
      row.movementType,
      row.locationId,
      row.rollId,
      row.sourceExpenseId,
      row.sourceLineId,
      pending.get(row),
    ];
    return [...fields.map(csvText), row.discountCents === undefined ? '' : decimalCents(row.discountCents), row.amountCents === null ? '' : decimalCents(row.amountCents)].join(',');
  });
  return '\uFEFF' + [header, ...lines].join('\r\n');
}

export function hierarchyTotals(rows: ReportRow[]) {
  const groups = new Map<
    string,
    { kind: ReportRow['kind']; path: string; code: string; amountCents: number }
  >();
  for (const row of rows) {
    if (!['invoice', 'credit_note', 'expense', 'inventory_purchase'].includes(row.kind)) continue;
    if (row.amountCents === null) throw new Error('Falta el importe de una línea contable.');
    const ancestors = row.accountHierarchy;
    if (!Array.isArray(ancestors) || !ancestors.length || ancestors.at(-1)?.id !== row.accountId)
      throw new Error('La jerarquía histórica de una línea requiere revisión.');
    const prefix: { id: string; code: string; name: string }[] = [];
    for (const node of ancestors) {
      prefix.push(node);
      const key = JSON.stringify([row.kind, ...prefix]);
      const group = groups.get(key) ?? {
        kind: row.kind,
        path: prefix.map((p) => p.name).join(' / '),
        code: node.code,
        amountCents: 0,
      };
      group.amountCents += row.amountCents;
      if (!Number.isSafeInteger(group.amountCents))
        throw new Error('El subtotal supera el límite de precisión.');
      groups.set(key, group);
    }
  }
  return [...groups.values()].sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path, 'es'),
  );
}

export function accountantSummaryCsv(rows: ReportRow[], period: ReportPeriod) {
  const { totals, additional, pending } = reportGroups(rows);
  const header = 'Desde,Hasta,Corte UTC,Nivel,Tipo,Código,Cuenta o categoría,Importe (AWG)';
  const lines = Object.entries({ ...totals, ...additional }).map(
    ([kind, amount]) =>
      [period.from, period.to, period.asOf, 'Total por tipo', reportKinds[kind as ReportRow['kind']], '', '']
        .map(csvText)
        .join(',') +
      ',' +
      decimalCents(amount),
  );
  if (pending.size) lines.push(
    [period.from, period.to, period.asOf, 'Pendiente', 'Ver detalle', '', 'Partidas sin conciliar · ' + pending.size]
      .map(csvText).join(',') + ',',
  );
  for (const group of hierarchyTotals(rows)) {
    lines.push(
      [
        period.from,
        period.to,
        period.asOf,
        'Subtotal de cuenta',
        reportKinds[group.kind],
        group.code,
        group.path,
      ]
        .map(csvText)
        .join(',') +
        ',' +
        decimalCents(group.amountCents),
    );
  }
  return '\uFEFF' + [header, ...lines].join('\r\n');
}


export function operatingStatementCsv(rows: ReportRow[], period: ReportPeriod) {
  const { statement, totals, additional, netCash, pending } = reportGroups(rows);
  const lines = ['Desde,Hasta,Corte UTC,Sección,Concepto,Importe (AWG)'];
  const write = (section: string, concept: string, amount: number | null) => lines.push(
    [period.from, period.to, period.asOf, section, concept].map(csvText).join(',') + ',' +
      (amount === null ? '' : decimalCents(amount)),
  );
  write('Base', 'Emisión y salida física. Antes de impuestos y cargos no registrados como gastos.', null);
  if (pending.size) write('Pendiente', 'Revisar partidas antes de cerrar · ' + pending.size, null);
  for (const row of statement) write(row.total ? 'Subtotal o resultado' : 'Componente', row.label, row.value);
  write('Conciliación', 'Cobros', totals.receipt);
  write('Conciliación', 'Reembolsos', additional.refund);
  write('Conciliación', 'Cobros netos', netCash);
  write('Conciliación', 'Compras de inventario', totals.inventory_purchase);
  return '\uFEFF' + lines.join('\r\n');
}
