export const destinations = {
  tax: 'Impuestos sobre ventas (BBO y relacionados)',
  marketing: 'Marketing',
  profit: 'Reserva de ganancia',
  equipment: 'Reposición de inventario (equipos y productos)',
  materials: 'Reposición de materiales',
  consumables: 'Reposición de insumos',
  operations: 'Operaciones',
} as const;

export type Destination = keyof typeof destinations;
export const destinationKeys = Object.keys(destinations) as Destination[];
export const allocationColumns = [
  'plannedCents',
  'beforeCents',
  'periodCents',
  'throughCents',
  'pendingCents',
] as const;
export type Amounts = Record<(typeof allocationColumns)[number], number>;
export type Distribution = Record<Destination, Amounts & { accrualInPeriodCents?: number }>;
export type OperationsBreakdown = {
  target: Amounts;
  variance: Amounts;
  targetLineCount: number;
  legacyLineCount: number;
};
export type InvoiceLineRule = {
  lineId: string;
  discountCents?: number;
  adjusted?: Record<'tax' | 'marketing' | 'profit' | 'operations', number>;
  label: string;
  sku?: string;
  saleCents: number;
  taxBps: number;
  profitBps: number;
  marketingBps: number;
  operationsBps?: number | null;
  equipmentCostCents: number;
  materialsCostCents: number;
  consumablesCostCents: number;
};

type Receipt = { id: string; number?: string; date: string; amountCents: number; method: string; status: string };
export type InvoiceDistribution = {
  id: string;
  number: string;
  date: string;
  customerName: string;
  receipts: Receipt[];
  reconciliationWarnings: string[];
  grossCents: number;
  accrualInPeriodCents: number;
  cashBeforeCents: number;
  cashInPeriodCents: number;
  cashThroughCents: number;
  outstandingCents: number;
  overpaymentCents: number;
  allocatedCashInPeriodCents: number;
  status: 'complete' | 'missing_policy';
  policyIssue?: 'missing' | 'unsupported_version' | 'total_mismatch' | 'invalid' | null;
  buckets: Distribution | null;
  operationsBreakdown?: OperationsBreakdown | null;
  lineRules?: InvoiceLineRule[];
};
export type Unapplied = { id: string; number?: string; date: string; amountCents: number; reason: string };
export type DistributionPage = {
  asOf: string;
  nextCursor: string | null;
  rows: InvoiceDistribution[];
  unapplied: Unapplied[];
};
export function sumCents(a: number, b: number) {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || !Number.isSafeInteger(a + b))
    throw Error('Los importes del período requieren conciliación.');
  return a + b;
}
export function summarizeDistribution(rows: InvoiceDistribution[], unapplied: Unapplied[]) {
  const buckets = Object.fromEntries(
    destinationKeys.map((destination) => [
      destination,
      { plannedCents: 0, beforeCents: 0, periodCents: 0, throughCents: 0, pendingCents: 0 },
    ]),
  ) as Distribution;
  let invoiced = 0,
    cash = 0,
    outstanding = 0,
    allocated = 0,
    missing = 0,
    unclassifiedAccrual = 0,
    unappliedCash = 0;
  const accruedByDestination = Object.fromEntries(destinationKeys.map((key) => [key, 0])) as Record<Destination, number>;
  const priorAdvances = { total: 0, byDestination: { ...accruedByDestination } };
  const target = { plannedCents: 0, beforeCents: 0, periodCents: 0, throughCents: 0, pendingCents: 0 };
  let hasTargets = false,
    includesResidualRules = false;
  const invoiceIds = new Set<string>(),
    receiptIds = new Set<string>();
  for (const row of rows) {
    if (
      !row.id ||
      invoiceIds.has(row.id) ||
      !Array.isArray(row.receipts) ||
      (row.status !== 'complete' && row.status !== 'missing_policy') ||
      (row.status === 'complete') !== Boolean(row.buckets)
    )
      throw Error('El reporte contiene facturas inconsistentes.');
    invoiceIds.add(row.id);
    for (const receipt of row.receipts) {
      if (!receipt.id || receiptIds.has(receipt.id))
        throw Error('Un cobro aparece más de una vez en el reporte.');
      receiptIds.add(receipt.id);
    }
    invoiced = sumCents(invoiced, row.accrualInPeriodCents);
    cash = sumCents(cash, row.cashInPeriodCents);
    outstanding = sumCents(outstanding, row.outstandingCents);
    allocated = sumCents(allocated, row.allocatedCashInPeriodCents);
    if (!row.buckets) {
      missing++;
      unclassifiedAccrual = sumCents(unclassifiedAccrual, row.accrualInPeriodCents);
      continue;
    }
    const breakdown = row.operationsBreakdown;
    if (breakdown) {
      if (
        !Number.isSafeInteger(breakdown.targetLineCount) ||
        breakdown.targetLineCount < 1 ||
        !Number.isSafeInteger(breakdown.legacyLineCount) ||
        breakdown.legacyLineCount < 0
      )
        throw Error('Los objetivos de operaciones requieren conciliación.');
      hasTargets = true;
      if (breakdown.legacyLineCount > 0) includesResidualRules = true;
      for (const col of allocationColumns) {
        if (sumCents(breakdown.target[col], breakdown.variance[col]) !== row.buckets.operations[col])
          throw Error('El objetivo y la diferencia deben conciliar con operaciones.');
        target[col] = sumCents(target[col], breakdown.target[col]);
      }
    } else {
      includesResidualRules = true;
    }
    let invoiceAccrual = 0;
    for (const destination of destinationKeys) {
      const bucket = row.buckets[destination];
      if (!bucket) throw Error('La distribución por destinos está incompleta.');
      // Older report servers supplied the invoice's in-period gross and its complete plan.
      const accrual = bucket.accrualInPeriodCents ?? (row.accrualInPeriodCents > 0 ? bucket.plannedCents : 0);
      invoiceAccrual = sumCents(invoiceAccrual, accrual);
      accruedByDestination[destination] = sumCents(accruedByDestination[destination], accrual);
      // When a new invoice absorbs previous-period advances, show the original
      // allocation separately. Never report the same cash a second time.
      if (row.accrualInPeriodCents > 0 && row.cashBeforeCents > 0) {
        priorAdvances.byDestination[destination] = sumCents(priorAdvances.byDestination[destination], bucket.beforeCents);
        priorAdvances.total = sumCents(priorAdvances.total, bucket.beforeCents);
      }
      for (const col of allocationColumns)
        buckets[destination][col] = sumCents(buckets[destination][col], bucket[col]);
    }
    if (invoiceAccrual !== row.accrualInPeriodCents)
      throw Error('La distribución de una factura no concilia con lo facturado en el período.');
  }
  for (const receipt of unapplied) {
    if (!receipt.id || receiptIds.has(receipt.id))
      throw Error('Un cobro aparece más de una vez en el reporte.');
    receiptIds.add(receipt.id);
    unappliedCash = sumCents(unappliedCash, receipt.amountCents);
  }
  cash = sumCents(cash, unappliedCash);
  if (destinationKeys.reduce((a, k) => sumCents(a, buckets[k].periodCents), 0) !== allocated)
    throw Error('La distribución por destinos no concilia con el efectivo asignado.');
  const reserved = sumCents(allocated, -buckets.operations.periodCents);
  return {
    buckets,
    accruedByDestination,
    priorAdvances,
    unclassifiedAccrual,
    accruedReserves: sumCents(sumCents(invoiced, -unclassifiedAccrual), -accruedByDestination.operations),
    invoiced,
    cash,
    outstanding,
    allocated,
    reserved,
    operationsBreakdown: hasTargets
      ? {
          target,
          variance: Object.fromEntries(
            allocationColumns.map((col) => [col, sumCents(buckets.operations[col], -target[col])]),
          ) as Amounts,
          includesResidualRules,
        }
      : null,
    missing,
    unappliedCash,
    unallocated: sumCents(cash, -allocated),
  };
}

export type DistributionReport = {
  asOf: string;
  from: string;
  to: string;
  rows: InvoiceDistribution[];
  unapplied: Unapplied[];
  totals: ReturnType<typeof summarizeDistribution>;
};
