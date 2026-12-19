export type AccountType = 'income' | 'expense' | 'inventory_asset';

export const accountTypes: Record<AccountType, string> = {
  income: 'Income',
  expense: 'Expenses',
  inventory_asset: 'Inventory',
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
    stockOrder?: { itemId: string; itemKind: 'product' | 'material'; quantity: number; locationId: string;
      itemName: string; unit: string; sku: string };
    purchase?: { itemId: string; itemKind: 'product' | 'material'; quantity: number; unit: string; sku?: string;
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
  invoice: 'Invoiced Sale',
  receipt: 'Payment',
  expense: 'Expense',
  inventory_purchase: 'Inventory Purchase',
  credit_note: 'Credit Note',
  refund: 'Refund',
  delivery: 'Cost of Goods Delivered',
  work_order: 'Work Order Materials',
  return: 'Cost of Goods Returned',
  loss: 'Damage, Loss or Waste',
  internal_use: 'Internal Use',
  review: 'Inventory Review',
} as const;

// Keep established accountant CSV categories independent of the interface language.
const csvReportKinds: Record<keyof typeof reportKinds, string> = {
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
  workOrderIssues?: { movementId: string; workOrderId: string; date: string; quantity: number;
    costCents: number; priorPeriod: boolean }[];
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
  if (!Number.isSafeInteger(cents)) throw new Error('Amount out of range.');
  const value = BigInt(Math.abs(cents));
  return (cents < 0 ? '-' : '') + String(value / 100n) + '.' + String(value % 100n).padStart(2, '0');
}
export const money = (cents: number) => {
  const [integer, fraction] = decimalCents(cents).split('.');
  return (
    'Afl ' +
    (cents < 0 ? '-' : '') +
    BigInt(integer.replace('-', '')).toLocaleString('en-US') +
    '.' +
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
  if (!Number.isSafeInteger(cents)) throw new Error('The amount exceeds the export limit.');
  return cents;
}

export function reportGroups(rows: ReportRow[]) {
  const totals = { invoice: 0, receipt: 0, expense: 0, inventory_purchase: 0 };
  const additional = { credit_note: 0, refund: 0, delivery: 0, work_order: 0, return: 0, loss: 0, internal_use: 0 };
  const pending = new Map<ReportRow, string>();
  let discountCents = 0;
  const credits = new Map<string, number>();
  const movements = new Map<string, ReportRow>();
  const matchedIssues = new Map<string, ReportRow>();
  const workOrderCosts = new Map<ReportRow, { costCents: number; priorCents: number }>();
  const deliveries = new Set<string>();
  for (const row of rows) {
    if (row.movementId) {
      if (movements.has(row.movementId)) throw new Error('The report includes a duplicate stock issue.');
      movements.set(row.movementId, row);
    }
    const link = JSON.stringify([row.invoiceId, row.lineId]);
    if (row.kind === 'delivery' || (row.kind === 'review' && row.movementType === 'commercial_reservation_committed' &&
        row.lineId !== row.movementId && row.invoiceId)) {
      if (!row.invoiceId || !row.movementId || deliveries.has(link))
        throw new Error('The delivery must match a single sales line.');
      deliveries.add(link);
    }
    if (row.kind === 'review') {
      if (row.amountCents !== null || !row.reviewReason) throw new Error('This issue requires reconciliation.');
      pending.set(row, row.reviewReason);
      continue;
    }
    const amount = row.amountCents;
    const negative = ['credit_note', 'refund', 'return'].includes(row.kind);
    if (!Object.hasOwn(reportKinds, row.kind) || amount === null || !Number.isSafeInteger(amount) ||
        (negative ? amount > 0 : amount < 0)) throw new Error('The report includes an invalid amount or transaction type.');
    if (row.kind === 'invoice' && row.discountCents !== undefined) {
      if (!Number.isSafeInteger(row.discountCents) || row.discountCents < 0)
        throw new Error('The discount requires reconciliation.');
      discountCents = checkedSum(discountCents, row.discountCents);
    }
    if (row.kind === 'credit_note') {
      if (!row.invoiceId) throw new Error('A credit note requires an invoice.');
      credits.set(link, checkedSum(credits.get(link) || 0, -amount));
    }
    if (row.kind === 'invoice' || row.kind === 'receipt' || row.kind === 'expense' || row.kind === 'inventory_purchase')
      totals[row.kind] = checkedSum(totals[row.kind], amount);
    else additional[row.kind] = checkedSum(additional[row.kind], amount);
  }
  for (const row of rows) {
    if (row.kind !== 'invoice' || row.itemKind !== 'product') continue;
    const key = JSON.stringify([row.documentId, row.lineId]);
    if (row.appointmentId) {
      if (deliveries.has(key)) throw new Error('An appointment product has a separate invoice delivery. Check for duplicate stock issues.');
      if (!row.workOrderIssues?.length || row.reviewReason) {
        pending.set(row, row.reviewReason || 'Check the product issues for appointment ' + row.appointmentId + '.');
        continue;
      }
      // Corroborate the links against the complete set of paginated stock rows.
      // Older consumption is displayed for traceability but never deducted again.
      let quantity = 0, costCents = 0, priorCents = 0;
      for (const issue of row.workOrderIssues) {
        const movement = movements.get(issue.movementId);
        const millis = Math.round(issue.quantity * 1000);
        if (!issue.movementId || !issue.workOrderId || matchedIssues.has(issue.movementId) ||
            !Number.isSafeInteger(millis) || millis <= 0 || millis / 1000 !== issue.quantity ||
            !Number.isSafeInteger(issue.costCents) || issue.costCents < 0 ||
            (issue.priorPeriod === true ? !!movement || issue.date >= row.date :
              movement?.kind !== 'work_order' || movement.itemKind !== 'product' || movement.catalogItemId !== row.catalogItemId ||
              movement.reference !== issue.workOrderId || movement.quantity !== issue.quantity ||
              movement.date !== issue.date || movement.amountCents !== issue.costCents))
          throw new Error('The work order cost does not match the stock issue. Review the full period.');
        quantity = checkedSum(quantity, millis);
        costCents = checkedSum(costCents, issue.costCents);
        if (issue.priorPeriod) priorCents = checkedSum(priorCents, issue.costCents);
        matchedIssues.set(issue.movementId, row);
      }
      if (quantity / 1000 !== row.quantity) throw new Error('The billed and issued quantities do not agree.');
      workOrderCosts.set(row, { costCents, priorCents });
    } else if (!deliveries.has(key) && !(credits.has(key) && credits.get(key) === row.amountCents)) {
      pending.set(row, 'This line has no recorded delivery as of the end of the period.');
    }
  }
  const netSales = checkedSum(totals.invoice, additional.credit_note);
  const netCash = checkedSum(totals.receipt, additional.refund);
  const costs = checkedSum(additional.delivery, additional.work_order, additional.return);
  const gross = pending.size ? null : checkedSum(netSales, -costs);
  const operating = gross === null ? null : checkedSum(gross, -totals.expense, -additional.loss, -additional.internal_use);
  const statement = [
    { label: 'Sales Before Discounts', csvLabel: 'Importe antes de descuentos', value: checkedSum(totals.invoice, discountCents) },
    { label: 'Invoice Discounts', csvLabel: 'Descuentos en factura', value: -discountCents },
    { label: 'Invoiced Sales', csvLabel: 'Ventas facturadas', value: totals.invoice, total: true },
    { label: 'Credit Notes', csvLabel: 'Notas de crédito', value: additional.credit_note },
    { label: 'Net Sales', csvLabel: 'Ventas netas', value: netSales, total: true },
    { label: 'Products and Materials Delivered', csvLabel: 'Productos y materiales entregados', value: -additional.delivery },
    { label: 'Materials Used on Work Orders', csvLabel: 'Materiales consumidos en órdenes de trabajo', value: -additional.work_order },
    { label: 'Cost Recovered on Physical Returns', csvLabel: 'Costo recuperado por devoluciones físicas', value: -additional.return },
    { label: 'Documented Cost of Goods Sold (COGS)', csvLabel: 'Costo de ventas documentado (COGS)', value: -costs, total: true },
    { label: 'Gross Profit', csvLabel: 'Utilidad bruta', value: gross, total: true },
    { label: 'Recorded Expenses', csvLabel: 'Gastos registrados', value: -totals.expense },
    { label: 'Damage, Loss and Waste', csvLabel: 'Daños, pérdidas y desperdicios', value: -additional.loss },
    { label: 'Internal Use', csvLabel: 'Consumo interno', value: -additional.internal_use },
    { label: 'Operating Income', csvLabel: 'Resultado operativo', value: operating, total: true },
  ];
  return { totals, additional, netSales, netCash, costs, gross, operating, statement, pending, matchedIssues, workOrderCosts };
}

function csvText(value: string | number | undefined | null): string {
  let text = String(value ?? '');
  if (/^\s*[=+@-]|^[\t\r\n]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export type ReportPeriod = { from: string; to: string; asOf: string };

export function accountantCsv(rows: ReportRow[], period: ReportPeriod): string {
  const { pending, matchedIssues } = reportGroups(rows);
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
    'Salidas por orden (orden / movimiento / fecha / cantidad / costo AWG)',
    'Observaciones',
    'Descuento ya aplicado (AWG)',
    'Importe (AWG)',
  ].join(',');
  const lines = rows.map((row) => {
    const sale = row.movementId ? matchedIssues.get(row.movementId) : undefined;
    const fields = [
      period.from,
      period.to,
      period.asOf,
      csvReportKinds[row.kind],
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
      sale?.documentId || row.invoiceId,
      sale?.appointmentId || row.appointmentId,
      row.movementId,
      row.returnMovementId,
      row.movementType,
      row.locationId,
      row.rollId,
      row.sourceExpenseId,
      row.sourceLineId,
      row.workOrderIssues?.map(i => [i.workOrderId, i.movementId, i.date, i.quantity, decimalCents(i.costCents)].join(' / ')).join(' | '),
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
    if (row.amountCents === null) throw new Error('An accounting entry is missing its amount.');
    const ancestors = row.accountHierarchy;
    if (!Array.isArray(ancestors) || !ancestors.length || ancestors.at(-1)?.id !== row.accountId)
      throw new Error('Review the account hierarchy recorded for this line.');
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
        throw new Error('The subtotal exceeds the precision limit.');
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
      [period.from, period.to, period.asOf, 'Total por tipo', csvReportKinds[kind as ReportRow['kind']], '', '']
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
        csvReportKinds[group.kind],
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
  for (const row of statement) write(row.total ? 'Subtotal o resultado' : 'Componente', row.csvLabel, row.value);
  write('Conciliación', 'Cobros', totals.receipt);
  write('Conciliación', 'Reembolsos', additional.refund);
  write('Conciliación', 'Cobros netos', netCash);
  write('Conciliación', 'Compras de inventario', totals.inventory_purchase);
  return '\uFEFF' + lines.join('\r\n');
}
