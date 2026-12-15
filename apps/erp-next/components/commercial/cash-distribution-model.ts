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
  netSaleCents?: number;
  creditedInPeriodCents?: number;
  refundedInPeriodCents?: number;
  adjustments?: {number:string; date:string; type:'credit_note'|'refund'; amountCents:number}[];
  accrualInPeriodCents: number;
  cashBeforeCents: number;
  cashInPeriodCents: number;
  cashThroughCents: number;
  outstandingCents: number;
  overpaymentCents: number;
  allocatedCashInPeriodCents: number;
  status: 'complete' | 'missing_policy';
  policyIssue?: 'missing' | 'unsupported_version' | 'total_mismatch' | 'invalid' | 'credit_margin' | null;
  buckets: Distribution | null;
  operationsBreakdown?: OperationsBreakdown | null;
  lineRules?: InvoiceLineRule[];
};
export type Unapplied = { id: string; number?: string; date: string; amountCents: number; reason: string };
export type DistributionPage = {
  asOf: string;
  replenishmentCursor?: string;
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
  let credits = 0, refunds = 0, dueToCustomers = 0;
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
    credits = sumCents(credits, row.creditedInPeriodCents ?? 0);
    refunds = sumCents(refunds, row.refundedInPeriodCents ?? 0);
    dueToCustomers = sumCents(dueToCustomers, row.overpaymentCents ?? 0);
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
    const issuedHere = sumCents(row.accrualInPeriodCents, row.creditedInPeriodCents ?? 0) > 0;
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
      if (issuedHere && row.cashBeforeCents > 0) {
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
    credits, refunds, dueToCustomers,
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
  replenishmentCursor?: string;
  from: string;
  to: string;
  rows: InvoiceDistribution[];
  unapplied: Unapplied[];
  totals: ReturnType<typeof summarizeDistribution>;
};

export type StockNeed = {
  bucket: 'equipment' | 'materials' | 'consumables';
  netDueCents: number | null;
  advanceNeededCents: number | null;
};
export const reserveKeys = ['tax','marketing','profit'] as const;
export type PaidReserves = Record<(typeof reserveKeys)[number],number>;

// Stock includes both current-period receipts and physical need, already net
// of documented transfers. Never add the Cash stock column to that amount.
export function cashCoverage(totals: DistributionReport['totals'], funds: StockNeed[],
  available: number, transferred: PaidReserves) {
  const nonnegative = (v: number | null) => {
    if (v === null || !Number.isSafeInteger(v) || v < 0)
      throw Error('Confirma los saldos y el origen de las transferencias de reposición.');
    return v;
  };
  if (totals.missing || totals.unappliedCash || funds.length !== 3 ||
      !['equipment','materials','consumables'].every(k => funds.some(f => f.bucket === k)))
    throw Error('Completa la clasificación de cobros y la conciliación de reposición.');
  const stock = funds.reduce((n,f) => sumCents(n,nonnegative(f.netDueCents)),0);
  const advance = funds.reduce((n,f) => {
    if (nonnegative(f.advanceNeededCents) > nonnegative(f.netDueCents)) throw Error('Revisa el adelanto de operaciones.');
    return sumCents(n,nonnegative(f.advanceNeededCents));
  },0);
  const rows = reserveKeys.map(key => {
    const target = sumCents(totals.buckets[key].periodCents,totals.priorAdvances.byDestination[key]);
    const paid = nonnegative(transferred[key]);
    const delta = sumCents(target,-paid);
    return {key,target,paid,due:Math.max(0,delta),excess:Math.max(0,-delta)};
  });
  const required = sumCents(stock,rows[0].due);
  const total = sumCents(required,sumCents(rows[1].due,rows[2].due));
  // Excess in a different fund cannot make up a deficit without an actual transfer.
  const free = sumCents(nonnegative(available),-total);
  return { rows, stock, advance, required, total, available, protectedGap:Math.max(0,required-available),
    gap:Math.max(0,-free), remainder:Math.max(0,free) };
}
