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
      setError('Selecciona un período de hasta 366 días consecutivos.');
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
          throw new Error('La versión del reporte aún no incluye todos los movimientos de inventario.');
        if (!Array.isArray(page.rows) || !page.asOf || (asOf && asOf !== page.asOf))
          throw new Error('La fecha de corte cambió. Genera el reporte de nuevo.');
        asOf = page.asOf;
        rows.push(...page.rows);
        cursor = page.nextCursor;
        if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor)))
          throw new Error('La lectura del período quedó incompleta.');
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
              Desde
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
              Hasta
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
            <button className={styles.primary}>Generar reporte</button>
          </div>
        </fieldset>
      </form>
      {busy && (
        <p role="status" className={styles.notice}>
          Preparando el período completo…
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
                DEMAC · {report.from} al {report.to}
              </h2>
              <p>
                Fecha y hora de consulta en Aruba ·{' '}
                {new Date(report.asOf).toLocaleString('es-AW', { timeZone: 'America/Aruba' })}
              </p>
            </div>
            <div className={styles.actions}>
              <button onClick={() => window.print()}>Imprimir / PDF</button>
              <button onClick={() => download(
                'DEMAC_resultados_' + report.from + '_' + report.to + '.csv',
                operatingStatementCsv(report.rows, report),
              )}>Resultados CSV</button>
              <button
                onClick={() =>
                  download(
                    'DEMAC_resumen_' + report.from + '_' + report.to + '.csv',
                    accountantSummaryCsv(report.rows, report),
                  )
                }
              >
                Descargar resumen CSV
              </button>
              <button
                className={styles.primary}
                onClick={() =>
                  download(
                    'DEMAC_detalle_' + report.from + '_' + report.to + '.csv',
                    accountantCsv(report.rows, report),
                  )
                }
              >
                Descargar detalle CSV
              </button>
            </div>
          </header>
          {!report.rows.length ? (
            <p>Sin movimientos para el período seleccionado.</p>
          ) : (
            <>
              <h3>Estado de resultados operativo</h3>
              <p className={styles.hint}>
                Ventas por fecha de emisión y costos por fecha de entrega o consumo en Aruba.
                El resultado solo descuenta los impuestos y gastos registrados.
              </p>
              {report.summary.pending.size > 0 && (
                <div className={styles.notice}>
                  <strong>Resultado pendiente · {report.summary.pending.size === 1
                    ? '1 partida por conciliar' : report.summary.pending.size + ' partidas por conciliar'}</strong>
                  <ul>
                    {[...report.summary.pending].slice(0, 8).map(([row, reason], index) => (
                      <li key={index}>{row.number} · {row.description || row.catalogItemId} · {reason}</li>
                    ))}
                  </ul>
                  {report.summary.pending.size > 8 && <p>Consulta la lista completa en el detalle CSV.</p>}
                </div>
              )}
              <div className={styles.scroll}>
                <table className={styles.table + ' ' + styles.periodComparison} aria-label="Estado de resultados">
                  <thead>
                    <tr><th>Concepto</th><th className={styles.number}>Importe en florines</th></tr>
                  </thead>
                  <tbody>
                    {report.summary.statement.map((row) => (
                      <tr key={row.label} data-total={row.total || undefined}>
                        <th scope="row">{row.label}</th>
                        <td className={styles.number}>{row.value === null ? 'Pendiente' : money(row.value)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className={styles.hint}>
                El costo se toma de cada salida valorada. Las transferencias entre depósito y vans,
                los fondos de reposición y las reservas de dinero se excluyen del resultado.
              </p>
              <h3>Cobros y compras para conciliación</h3>
              <dl className={styles.totals}>
                {([
                  ['Cobros', report.summary.totals.receipt],
                  ['Reembolsos', report.summary.additional.refund],
                  ['Cobros netos', report.summary.netCash],
                  ['Compras de inventario', report.summary.totals.inventory_purchase],
                ] as const).map(([label, amount]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{money(amount)}</dd>
                  </div>
                ))}
              </dl>
              {report.groups.length > 0 && (
                <div className={styles.scroll + ' ' + print.accounts}>
                  <h3>Subtotales del plan de cuentas</h3>
                  <p className={styles.hint}>
                    Cada cuenta superior incluye los movimientos de sus subcuentas.
                  </p>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th>Movimiento</th>
                        <th>Código</th>
                        <th>Cuenta</th>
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
                El detalle contiene {report.rows.length} líneas de documentos, cobros y salidas de inventario.
                Las ventas y los gastos conservan sus cuentas originales.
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
    return <p role="alert">Necesitas acceso a reportes financieros.</p>;
  return <AccountantReport key={principal.userId + ':' + principal.role} uid={principal.userId} />;
}
