'use client';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { arubaDateKey } from '@/lib/aruba-date';
import { commercialRequest } from '@/lib/commercial-workspace';
import {
  accountantCsv,
  accountantSummaryCsv,
  hierarchyTotals,
  money,
  operatingStatementCsv,
  reportGroups,
  reportKinds,
  ReportRow,
} from './accounting-model';
import { AccountingShell, errorText } from './accounting-shell';
import styles from './accounting.module.css';
import print from './operating-statement.module.css';

type ReportPage = { schemaVersion: number; rows: ReportRow[]; nextCursor: string | null; asOf: string };
type Report = {
  from: string;
  to: string;
  asOf: string;
  rows: ReportRow[];
  summary: ReturnType<typeof reportGroups>;
  groups: ReturnType<typeof hierarchyTotals>;
};

function download(name: string, csv: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function AccountantReport({ uid }: { uid: string }) {
  const [from, setFrom] = useState(() => arubaDateKey().slice(0, 8) + '01');
  const [to, setTo] = useState(() => arubaDateKey());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<Report | null>(null);
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  async function generate(e: FormEvent) {
    e.preventDefault();
    const id = ++generation.current;
    setReport(null);
    setError('');
    if (!from || !to || from > to || Date.parse(to) - Date.parse(from) > 365 * 86400000) {
      setError('Choose a period of up to 366 consecutive days.');
      return;
    }
    setBusy(true);
    try {
      let cursor: string | null = null;
      let asOf = '';
      const rows: ReportRow[] = [];
      const cursors = new Set<string>();
      do {
        const page: ReportPage = await commercialRequest<ReportPage>('get_report', {
          from,
          to,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        }, undefined, uid);
        if (generation.current !== id) return;
        if (page.schemaVersion !== 2)
          throw new Error('This report version does not include all inventory movements.');
        if (!Array.isArray(page.rows) || !page.asOf || (asOf && asOf !== page.asOf))
          throw new Error('The cutoff changed. Generate the report again.');
        asOf = page.asOf;
        rows.push(...page.rows);
        cursor = page.nextCursor;
        if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor)))
          throw new Error('Could not load the entire reporting period.');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      setReport({ from, to, asOf, rows, summary: reportGroups(rows), groups: hierarchyTotals(rows) });
    } catch (e) {
      if (generation.current === id) setError(errorText(e));
    } finally {
      if (generation.current === id) setBusy(false);
    }
  }
  return (
    <AccountingShell view="report">
      <form className={styles.panel} onSubmit={generate}>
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
                  setFrom(e.target.value);
                  setReport(null);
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
                  setTo(e.target.value);
                  setReport(null);
                }}
              />
            </label>
            <button className={styles.primary}>Generate Report</button>
          </div>
        </fieldset>
      </form>
      {busy && (
        <p role="status" className={styles.notice}>
          Preparing the full reporting period…
        </p>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {report && (
        <section className={styles.panel + ' ' + print.statement}>
          <header className={styles.head}>
            <div>
              <h2>
                DEMAC · {report.from} to {report.to}
              </h2>
              <p>
                Report as of (Aruba time) ·{' '}
                {new Date(report.asOf).toLocaleString('en-US', { timeZone: 'America/Aruba' })}
              </p>
            </div>
            <div className={styles.actions}>
              <button onClick={() => window.print()}>Print / PDF</button>
              <button onClick={() => download(
                'DEMAC_income_statement_' + report.from + '_' + report.to + '.csv',
                operatingStatementCsv(report.rows, report),
              )}>Income Statement CSV</button>
              <button
                onClick={() =>
                  download(
                    'DEMAC_summary_' + report.from + '_' + report.to + '.csv',
                    accountantSummaryCsv(report.rows, report),
                  )
                }
              >
                Download Summary CSV
              </button>
              <button
                className={styles.primary}
                onClick={() =>
                  download(
                    'DEMAC_details_' + report.from + '_' + report.to + '.csv',
                    accountantCsv(report.rows, report),
                  )
                }
              >
                Download Details CSV
              </button>
            </div>
          </header>
          {!report.rows.length ? (
            <p>No transactions for the selected period.</p>
          ) : (
            <>
              <h3>Operating Income Statement</h3>
              <p className={styles.hint}>
                Sales use the invoice date. Costs use the delivery or consumption date in Aruba. Only recorded taxes and expenses are deducted.
              </p>
              {report.summary.pending.size > 0 && (
                <div className={styles.notice}>
                  <strong>Income pending · {report.summary.pending.size === 1
                    ? '1 item to reconcile' : report.summary.pending.size + ' items to reconcile'}</strong>
                  <ul>
                    {[...report.summary.pending].slice(0, 8).map(([row, reason], index) => (
                      <li key={index}>{row.number} · {row.description || row.catalogItemId} · {reason}</li>
                    ))}
                  </ul>
                  {report.summary.pending.size > 8 && <p>Download the details CSV for the full list.</p>}
                </div>
              )}
              <div className={styles.scroll}>
                <table className={styles.table + ' ' + styles.periodComparison} aria-label="Income Statement">
                  <thead>
                    <tr><th>Description</th><th className={styles.number}>Amount (Afl)</th></tr>
                  </thead>
                  <tbody>
                    {report.summary.statement.map((row) => (
                      <tr key={row.label} data-total={row.total || undefined}>
                        <th scope="row">{row.label}</th>
                        <td className={styles.number}>{row.value === null ? 'Pending' : money(row.value)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className={styles.hint}>
                Costs reflect the value of each stock issue. Transfers between the warehouse and vans, replenishment funds and cash reserves are excluded from operating income.
              </p>
              {report.summary.workOrderCosts.size > 0 && (
                <details className={print.accounts}>
                  <summary>Matched Work Order Costs ({report.summary.workOrderCosts.size})</summary>
                  <p className={styles.hint}>Each cost is recorded once on the stock issue date. Prior-period costs are shown here for reference.</p>
                  <div className={styles.scroll}>
                    <table className={styles.table} aria-label="Matched work order costs">
                      <thead>
                        <tr><th>Invoice / Product</th><th>Work Order / Issue Date / Qty.</th>
                          <th className={styles.number}>In Period</th><th className={styles.number}>Prior Period</th></tr>
                      </thead>
                      <tbody>
                        {[...report.summary.workOrderCosts].map(([row, item]) => (
                          <tr key={JSON.stringify([row.documentId, row.lineId])}>
                            <th scope="row">{row.number}<br />{row.description || row.catalogItemId}</th>
                            <td>{row.workOrderIssues?.map(issue => (
                              <div key={issue.movementId}>{issue.workOrderId} · {issue.date} · {issue.quantity} {row.unit}</div>
                            ))}</td>
                            <td className={styles.number}>{money(item.costCents - item.priorCents)}</td>
                            <td className={styles.number}>{money(item.priorCents)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              )}
              <h3>Payments and Purchases for Reconciliation</h3>
              <dl className={styles.totals}>
                {([
                  ['Payments', report.summary.totals.receipt],
                  ['Refunds', report.summary.additional.refund],
                  ['Net Payments', report.summary.netCash],
                  ['Inventory Purchases', report.summary.totals.inventory_purchase],
                ] as const).map(([label, amount]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{money(amount)}</dd>
                  </div>
                ))}
              </dl>
              {report.groups.length > 0 && (
                <div className={styles.scroll + ' ' + print.accounts}>
                  <h3>Account Subtotals</h3>
                  <p className={styles.hint}>
                    Each parent account includes transactions from its subaccounts.
                  </p>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th>Transaction</th>
                        <th>Code</th>
                        <th>Account</th>
                        <th className={styles.number}>Subtotal</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.groups.map((group) => (
                        <tr key={JSON.stringify([group.kind, group.code, group.path])}>
                          <td>{reportKinds[group.kind]}</td>
                          <td>{group.code}</td>
                          <td>{group.path}</td>
                          <td className={styles.number}>{money(group.amountCents)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <p className={styles.hint}>
                The detailed report includes {report.rows.length} lines covering documents, payments and stock issues. Sales and expenses retain their original accounts.
              </p>
            </>
          )}
        </section>
      )}
    </AccountingShell>
  );
}
export function CommercialAccountantReport() {
  const { principal } = useAuth();
  if (!['super_admin', 'finance', 'auditor'].includes(principal.role))
    return <p role="alert">You need access to financial reports.</p>;
  return <AccountantReport key={principal.userId + ':' + principal.role} uid={principal.userId} />;
}
