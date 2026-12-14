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
  amountCents: number;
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

export function reportGroups(rows: ReportRow[]) {
  const totals: Record<keyof typeof reportKinds, number> = {
    invoice: 0,
    receipt: 0,
    expense: 0,
    inventory_purchase: 0,
  };
  for (const row of rows) {
    if (!Object.hasOwn(reportKinds, row.kind) || !Number.isSafeInteger(row.amountCents))
      throw new Error('El reporte incluye un importe o tipo desconocido.');
    totals[row.kind] += row.amountCents;
    if (!Number.isSafeInteger(totals[row.kind]))
      throw new Error('El importe supera el máximo para una exportación.');
  }
  return { totals };
}

function csvText(value: string | number | undefined | null): string {
  let text = String(value ?? '');
  if (/^\s*[=+@-]|^[\t\r\n]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export type ReportPeriod = { from: string; to: string; asOf: string };

export function accountantCsv(rows: ReportRow[], period: ReportPeriod): string {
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
    'Método de cobro',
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
    ];
    if (!Number.isSafeInteger(row.amountCents)) throw new Error('Importe inválido.');
    return [...fields.map(csvText), decimalCents(row.amountCents)].join(',');
  });
  return '\uFEFF' + [header, ...lines].join('\r\n');
}

export function hierarchyTotals(rows: ReportRow[]) {
  const groups = new Map<
    string,
    { kind: ReportRow['kind']; path: string; code: string; amountCents: number }
  >();
  for (const row of rows) {
    if (row.kind === 'receipt') continue;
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
  const { totals } = reportGroups(rows);
  const header = 'Desde,Hasta,Corte UTC,Nivel,Tipo,Código,Cuenta o categoría,Importe (AWG)';
  const lines = Object.entries(totals).map(
    ([kind, amount]) =>
      [period.from, period.to, period.asOf, 'Total por tipo', reportKinds[kind as ReportRow['kind']], '', '']
        .map(csvText)
        .join(',') +
      ',' +
      decimalCents(amount),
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
