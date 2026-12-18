'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { ARUBA_TIME_ZONE, lastCompletedArubaWorkweek } from '@/lib/aruba-date';
import { commercialRequest } from '@/lib/commercial-workspace';
import { money } from './accounting-model';
import { AccountingShell, errorText, useAccountingMutation } from './accounting-shell';
import { methodLabel } from './documents-types';
import {
  destinationKeys,
  destinations,
  summarizeDistribution,
  type Amounts,
  type InvoiceLineRule,
  type Distribution,
  type DistributionPage,
  type DistributionReport,
  type InvoiceDistribution,
} from './cash-distribution-model';
import { lastCompletedStockWeek } from '../../../../functions/commercialReplenishmentSummary.js';
import { CashCoverage } from './cash-coverage';
import { DistributionPolicyEditor } from './cash-distribution-policy';
import styles from './accounting.module.css';

const periodDate = new Intl.DateTimeFormat('en-US', {
  timeZone: ARUBA_TIME_ZONE, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
});

function reportDate(dateKey: string) {
  const date = new Date(dateKey + 'T12:00:00Z');
  return Number.isNaN(date.getTime()) ? dateKey : periodDate.format(date);
}

function PeriodComparison({ totals }: { totals: DistributionReport['totals'] }) {
  const row = (label: string, cash: number, accrued: number, emphasis = false) => (
    <tr key={label} data-total={emphasis || undefined}>
      <th scope="row">{label}</th>
      <td className={styles.number}>{money(cash)}</td>
      <td className={styles.number}>{money(accrued)}</td>
    </tr>
  );
  return (
    <table className={`${styles.table} ${styles.periodComparison}`}>
      <thead>
        <tr>
          <th scope="col">Description</th>
          <th scope="col" className={styles.number}>Cash</th>
          <th scope="col" className={styles.number}>Accrued</th>
        </tr>
      </thead>
      <tbody>
        {row('Period total', totals.cash, totals.invoiced, true)}
        {(totals.credits > 0 || totals.refunds > 0) &&
          row('Already deducted · refunds / credit notes', totals.refunds, totals.credits)}
      </tbody>
      <tbody>
        <tr><th colSpan={3} scope="rowgroup">Allocation by destination</th></tr>
        {destinationKeys.filter((key) => key !== 'operations').map((key) =>
          row(destinations[key], totals.buckets[key].periodCents, totals.accruedByDestination[key]),
        )}
        {row('Total reserves', totals.reserved, totals.accruedReserves, true)}
        {row('Remaining for operations', totals.buckets.operations.periodCents, totals.accruedByDestination.operations, true)}
        {(totals.unallocated !== 0 || totals.unclassifiedAccrual !== 0) &&
          row('To reconcile', totals.unallocated, totals.unclassifiedAccrual)}
      </tbody>
    </table>
  );
}

function DestinationTable({ buckets, allocated }: { buckets: Distribution; allocated: number }) {
  const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 2 });
  return (
    <div className={styles.scroll}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th scope="col">Destination</th>
            {[
              'Planned total',
              'Before period',
              'This period',
              '% of allocated payments',
              'Total through closing',
              'When balance is paid',
            ].map((label) => (
              <th scope="col" key={label} className={styles.number}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {destinationKeys.map((key) => (
            <tr key={key}>
              <th scope="row">{destinations[key]}</th>
              <td className={styles.number}>{money(buckets[key].plannedCents)}</td>
              <td className={styles.number}>{money(buckets[key].beforeCents)}</td>
              <td className={styles.number}>
                <strong>{money(buckets[key].periodCents)}</strong>
              </td>
              <td className={styles.number}>
                {allocated > 0 ? percent.format(buckets[key].periodCents / allocated) : '—'}
              </td>
              <td className={styles.number}>{money(buckets[key].throughCents)}</td>
              <td className={styles.number}>{money(buckets[key].pendingCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OperationsDetail({
  target,
  variance,
  includesResidualRules,
}: {
  target: Amounts;
  variance: Amounts;
  includesResidualRules: boolean;
}) {
  return (
    <div>
      <h4>Operations breakdown</h4>
      <p className={styles.hint}>
        Operations already includes the target and variance.
        {includesResidualRules &&
          ' The variance includes the remainder for items without an operations target.'}
      </p>
      <div className={styles.scroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Description</th>
              <th className={styles.number}>Planned total</th>
              <th className={styles.number}>This period</th>
              <th className={styles.number}>When balance is paid</th>
            </tr>
          </thead>
          <tbody>
            {(
              [
                ['Target by item', target],
                ['Variance at invoiced price', variance],
              ] as const
            ).map(([label, values]) => {
              return (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  <td className={styles.number}>{money(values.plannedCents)}</td>
                  <td className={styles.number}>{money(values.periodCents)}</td>
                  <td className={styles.number}>{money(values.pendingCents)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {variance.periodCents < 0 && (
        <p className={styles.notice}>
          The net allocation for this period is {money(-variance.periodCents)} below the operations target. Check corrections and amounts by invoice.
        </p>
      )}
    </div>
  );
}

const rateFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, style: 'percent' });
const replacementKinds = [
  ['Equipment', 'equipmentCostCents'],
  ['Materials', 'materialsCostCents'],
  ['Supplies', 'consumablesCostCents'],
] as const;

function LineRules({ lines }: { lines: InvoiceLineRule[] }) {
  return (
    <div>
      <h4>Original terms by item</h4>
      <p className={styles.hint}>
        Marketing, profit and operations rates apply to each item. Tax uses the rate recorded when the invoice was issued. Replenishment covers the cost of the quantity sold.
      </p>
      {lines.some(line => line.discountCents) && <p className={styles.hint}>
        Discounted lines show the final split in florins and the original item percentages for reference. The discount preserves replenishment costs. Tax is based on net sales.
      </p>}
      <div className={styles.scroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Item</th>
              <th className={styles.number}>Sale</th>
              <th className={styles.number}>Replenishment</th>
              <th className={styles.number}>Taxes</th>
              <th className={styles.number}>Marketing</th>
              <th className={styles.number}>Profit</th>
              <th className={styles.number}>Operations</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => {
              const costs = replacementKinds.filter(([, field]) => line[field] > 0);
              return (
                <tr key={line.lineId}>
                  <th scope="row">
                    {line.label}
                    {line.sku && <small>{line.sku}</small>}
                  </th>
                  <td className={styles.number}>
                    {money(line.saleCents)}
                    {!!line.discountCents && <small>Discount of {money(line.discountCents)}</small>}
                  </td>
                  <td className={styles.number}>
                    {costs.length
                      ? costs.map(([label, field]) => (
                          <small key={field}>
                            {label} · {money(line[field])}
                          </small>
                        ))
                      : money(0)}
                  </td>
                  {(['tax', 'marketing', 'profit', 'operations'] as const).map(key => {
                    const weight = line[`${key}Bps` as const];
                    const label = weight == null ? 'Remainder' : rateFormat.format(weight / 10000);
                    return <td key={key} className={styles.number}>
                      {line.adjusted ? <>{money(line.adjusted[key])}
                        <small>{key === 'tax' ? label : 'Base · ' + label}</small></> : label}
                    </td>;
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function printReport(source: HTMLElement, report: DistributionReport) {
  const view = window.open('', '_blank');
  if (!view) throw Error('Allow pop-ups to save the report as a PDF.');
  try {
    view.opener = null;
    const doc = view.document;
    doc.title = 'DEMAC · Cash Allocation ' + report.from + ' to ' + report.to;
    doc.documentElement.lang = 'en';
    const style = doc.createElement('style');
    style.textContent =
      '@page{size:letter portrait;margin:18mm}body{color:#133047;font:11pt/1.45 Arial,sans-serif}h1{font-size:20pt;margin:0 0 6pt}h2{font-size:13pt;margin:0}p{margin:5pt 0}table{border-collapse:collapse;width:100%;margin:16pt 0}th,td{border-bottom:1px solid #cbd7dc;padding:7pt 4pt;text-align:left}thead th{border-bottom:2px solid #164c73}th[scope=col]:not(:first-child),td{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}th[scope=row]{font-weight:400}th[scope=rowgroup]{color:#164c73;padding-top:14pt}tr[data-total]>*{font-weight:700}tr{break-inside:avoid}';
    doc.head.append(style);
    const heading = doc.createElement('h1');
    heading.textContent = 'DEMAC · Cash Allocation';
    doc.body.append(heading);
    const copy = source.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('[data-interactive]').forEach(node => node.remove());
    doc.body.append(copy);
    view.focus();
    view.print();
  } catch (error) {
    view.close();
    throw error;
  }
}

function InvoiceDetails({
  row,
  canEdit,
  onEdit,
}: {
  row: InvoiceDistribution;
  canEdit: boolean;
  onEdit: () => void;
}) {
  const policyMismatch = Boolean(row.policyIssue && row.policyIssue !== 'missing');
  return (
    <details className={styles.distributionInvoice}>
      <summary>
        <strong>{row.number}</strong> · {row.customerName} · {row.date} · Payments this period{' '}
        {money(row.cashInPeriodCents)}
      </summary>
      <div className={styles.distributionBody}>
        <dl className={styles.totals}>
          {[
            ['Gross invoice amount', row.grossCents],
            ...(row.netSaleCents == null ? [] : [['Net sales at close', row.netSaleCents] as const]),
            ['Previously collected', row.cashBeforeCents],
            ['Cash this period', row.cashInPeriodCents],
            ['Collected through closing', row.cashThroughCents],
            ['Outstanding balance', row.outstandingCents],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{money(Number(value))}</dd>
            </div>
          ))}
        </dl>
        {row.adjustments?.map(event => <p key={event.number}>
          {event.date} · {event.type === 'credit_note' ? 'Credit Note' : 'Refund'} · {event.number} · {money(event.amountCents)}
        </p>)}
        {row.overpaymentCents > 0 && (
          <p className={styles.notice}>
            Overpayment at close · {money(row.overpaymentCents)}. Reconciliation required.
          </p>
        )}
        {row.reconciliationWarnings?.length > 0 && (
          <div className={styles.notice} role="note">
            <strong>Transactions to reconcile</strong>
            <ul>
              {row.reconciliationWarnings.map((warning, i) => (
                <li key={i}>{warning}</li>
              ))}
            </ul>
          </div>
        )}
        {row.buckets ? (
          <DestinationTable buckets={row.buckets} allocated={row.allocatedCashInPeriodCents} />
        ) : row.policyIssue === 'credit_margin' ? (
          <p className={styles.error}>After this credit, sales cannot cover taxes and replenishment. Finance must reconcile the shortfall before allocating funds.</p>
        ) : policyMismatch ? (
          <p className={styles.error}>
            Reconcile the saved classification version or amounts before calculating the allocation.
          </p>
        ) : (
          <p className={styles.notice}>
            Classification pending. Confirm historical costs and percentages to allocate payments.
          </p>
        )}
        {row.buckets && row.operationsBreakdown && (
          <OperationsDetail
            target={row.operationsBreakdown.target}
            variance={row.operationsBreakdown.variance}
            includesResidualRules={row.operationsBreakdown.legacyLineCount > 0}
          />
        )}
        {row.buckets && row.lineRules && row.lineRules.length > 0 && <>
          {row.netSaleCents !== undefined && <p className={styles.hint}>These rules apply to the original invoice. Totals by destination already include closing adjustments.</p>}
          <LineRules lines={row.lineRules} />
        </>}
        {row.receipts.length > 0 && (
          <div className={styles.scroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Payment date</th>
                  <th>Receipt</th>
                  <th>Method</th>
                  <th>Status</th>
                  <th className={styles.number}>Amount</th>
                </tr>
              </thead>
              <tbody>
                {row.receipts.map((receipt) => (
                  <tr key={receipt.id}>
                    <td>{receipt.date}</td>
                    <td>{receipt.number || receipt.id}</td>
                    <td>{methodLabel[receipt.method] || receipt.method}</td>
                    <td>
                      {receipt.status === 'voided'
                        ? 'Voided'
                        : receipt.status === 'recorded'
                          ? 'Recorded'
                          : receipt.status}
                    </td>
                    <td className={styles.number}>{money(receipt.amountCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {canEdit && !policyMismatch && (
          <div>
            <button type="button" onClick={onEdit}>
              {row.buckets ? 'View Rules and Edit Catalog' : 'Complete Invoice Rules'}
            </button>
          </div>
        )}
      </div>
    </details>
  );
}

function DistributionWorkspace() {
  const { principal } = useAuth();
  const canEdit = ['super_admin', 'finance'].includes(principal.role);
  const [{ from, to }, setPeriod] = useState(() => lastCompletedArubaWorkweek());
  const [report, setReport] = useState<DistributionReport | null>(null);
  const [showAudit, setShowAudit] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [editId, setEditId] = useState(''),
    [revision, setRevision] = useState(0);
  const content = useRef<HTMLDivElement>(null),
    generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const generate = useCallback(async () => {
    const id = ++generation.current;
    setReport(null);
    setShowAudit(false);
    setError('');
    if (!from || !to || from > to || Date.parse(to) - Date.parse(from) > 365 * 86400000) {
      setError('Select up to 366 consecutive days.');
      return;
    }
    setBusy(true);
    try {
      let cursor: string | null = null,
        asOf = '', replenishmentCursor: string | undefined;
      const rows: InvoiceDistribution[] = [],
        unapplied: DistributionPage['unapplied'] = [];
      const cursors = new Set<string>();
      do {
        const page: DistributionPage = await commercialRequest(
          'get_cash_distribution',
          {
            from,
            to,
            limit: 50,
            ...(cursor ? { cursor } : {}),
          },
          undefined,
          principal.userId,
        );
        if (generation.current !== id) return;
        if (
          !Array.isArray(page.rows) ||
          !Array.isArray(page.unapplied) ||
          !page.asOf ||
          (asOf && asOf !== page.asOf)
        )
          throw Error('The period data is incomplete. Generate the report again.');
        asOf = page.asOf;
        rows.push(...page.rows);
        unapplied.push(...page.unapplied);
        cursor = page.nextCursor;
        if (!cursor) replenishmentCursor = page.replenishmentCursor;
        if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor)))
          throw Error('Could not verify the next page of the report.');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      const totals = summarizeDistribution(rows, unapplied);
      rows.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
      setReport({ from, to, rows, unapplied, asOf, totals, replenishmentCursor });
    } catch (e) {
      if (generation.current === id) setError(errorText(e));
    } finally {
      if (generation.current === id) setBusy(false);
    }
  }, [from, to, principal.userId]);
  const onSaved = useCallback(() => {
    setRevision((v) => v + 1);
    void generate();
  }, [generate]);
  const mutation = useAccountingMutation('distribution', principal.userId, onSaved);
  const editorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (editId) editorRef.current?.scrollIntoView({ block: 'start' });
  }, [editId]);
  return (
    <AccountingShell view="distribution">
      <form
        className={styles.panel}
        onSubmit={(event) => {
          event.preventDefault();
          setEditId('');
          void generate();
        }}
      >
        <fieldset disabled={busy}>
          <div className={styles.filters}>
            <label>
              From
              <input
                type="date"
                required
                value={from}
                max={to}
                onChange={(e) => {
                  setPeriod({ from: e.target.value, to });
                  setReport(null);
                  setEditId('');
                }}
              />
            </label>
            <label>
              To
              <input
                type="date"
                required
                value={to}
                min={from}
                onChange={(e) => {
                  setPeriod({ from, to: e.target.value });
                  setReport(null);
                  setEditId('');
                }}
              />
            </label>
            <button className={styles.primary}>Generate Report</button>
            <button type="button" onClick={() => {
              setPeriod(lastCompletedStockWeek());
              setReport(null);
              setEditId('');
            }}>Previous Week Through Sunday</button>
          </div>
        </fieldset>
      </form>
      {busy && (
        <p className={styles.notice} role="status">
          Loading invoices and payments for this period…
        </p>
      )}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {canEdit && mutation.status}
      {report && (
        <section className={styles.panel}>
          <div className={styles.actions}>
            <button
              type="button"
              onClick={() => {
                try {
                  if (content.current) printReport(content.current, report);
                } catch (e) {
                  setError(errorText(e));
                }
              }}
            >
              Print or Save PDF
            </button>
          </div>
          <div ref={content} className={styles.distributionBody}>
            <header className={styles.head}>
              <div>
                <h2>
                  {reportDate(report.from)} to {reportDate(report.to)}
                </h2>
                <p>Cash shows payments less refunds. Accrued shows sales less credit notes. Each transaction appears on its own date.</p>
              </div>
            </header>
            <PeriodComparison totals={report.totals} />
            {report.totals.dueToCustomers > 0 && (
              <p className={styles.notice}>Customer credit at close · {money(report.totals.dueToCustomers)}. Exclude this amount from available funds.</p>
            )}
            <p className={styles.hint}>
              Before transferring funds, reconcile previous reserves, the bank balance and stock issued.
            </p>
            {(report.totals.unallocated !== 0 || report.totals.unclassifiedAccrual !== 0) && (
              <p className={styles.notice}>Review unallocated amounts and changes in customer credit.</p>
            )}
            {report.rows.some((row) => row.reconciliationWarnings?.length) && (
              <p className={styles.notice}>Some transactions require reconciliation. Review the internal details before transferring funds.</p>
            )}
            {report.totals.buckets.operations.periodCents < 0 && (
              report.totals.credits > 0
                ? <p className={styles.notice}>Net operating cash flow is negative. Review credit notes and reserves from previous periods.</p>
                : <p className={styles.error}>Reserves exceed allocated cash. Operations has a shortfall.</p>
            )}
            <CashCoverage key={report.asOf} report={report} uid={principal.userId}/>
          </div>
          {report.totals.priorAdvances.total > 0 && (
            <details className={styles.distributionInvoice}>
              <summary>Deposits from prior periods to reconcile · {money(report.totals.priorAdvances.total)}</summary>
              <div className={styles.distributionBody}>
                <p>These invoices were issued during this period. Cash already included their deposits when received. Review the allocation and subtract amounts already set aside, including replenishment for stock dispatched.</p>
                <table className={styles.table}>
                  <thead><tr><th>Destination</th><th className={styles.number}>Deposit applied</th></tr></thead>
                  <tbody>{destinationKeys.map(key => (
                    <tr key={key}><th scope="row">{destinations[key]}</th>
                      <td className={styles.number}>{money(report.totals.priorAdvances.byDestination[key])}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </details>
          )}
          <details className={styles.distributionInvoice} onToggle={(e) => setShowAudit(e.currentTarget.open)}>
            <summary>Internal details and reconciliation</summary>
            {showAudit && <div className={styles.distributionBody}>
              {report.totals.operationsBreakdown && <OperationsDetail {...report.totals.operationsBreakdown} />}
              {report.unapplied.length > 0 && (
                <>
                  <h3>Payments without an applicable invoice at close</h3>
                  <p className={styles.hint}>Link payments to their invoices to allocate them by destination.</p>
                  <div className={styles.scroll}>
                    <table className={styles.table}>
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Receipt</th>
                          <th>Reason</th>
                          <th className={styles.number}>Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.unapplied.map((r) => (
                          <tr key={r.id}>
                            <td>{r.date}</td>
                            <td>{r.number || r.id}</td>
                            <td>{r.reason}</td>
                            <td className={styles.number}>{money(r.amountCents)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
              <h3>Details by invoice</h3>
              {report.rows.length === 0 && <p>No invoices for this period.</p>}
              {report.rows.map((row) => (
                <InvoiceDetails
                  key={row.id}
                  row={row}
                  canEdit={canEdit}
                  onEdit={() => {
                    setEditId(row.id);
                  }}
                />
              ))}
            </div>}
          </details>
        </section>
      )}
      {canEdit && editId && (
        <div ref={editorRef}>
          <DistributionPolicyEditor
            key={editId + ':' + revision}
            invoiceId={editId}
            userId={principal.userId}
            locked={mutation.locked}
            save={mutation.save}
            close={() => setEditId('')}
          />
        </div>
      )}
    </AccountingShell>
  );
}
export function CommercialCashDistribution() {
  const { principal } = useAuth();
  return <DistributionWorkspace key={principal.userId + ':' + principal.role} />;
}
