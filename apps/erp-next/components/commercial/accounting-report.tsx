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
  reportGroups,
  reportKinds,
  ReportRow,
} from './accounting-model';
import { AccountingShell, errorText } from './accounting-shell';
import styles from './accounting.module.css';

type ReportPage = { rows: ReportRow[]; nextCursor: string | null; asOf: string };
type Report = {
  from: string;
  to: string;
  asOf: string;
  rows: ReportRow[];
  totals: ReturnType<typeof reportGroups>['totals'];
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

function AccountantReport() {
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
        });
        if (generation.current !== id) return;
        if (!Array.isArray(page.rows) || !page.asOf || (asOf && asOf !== page.asOf))
          throw new Error('La fecha de corte cambió. Genera el reporte de nuevo.');
        asOf = page.asOf;
        rows.push(...page.rows);
        cursor = page.nextCursor;
        if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor)))
          throw new Error('La lectura del período quedó incompleta.');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      const { totals } = reportGroups(rows);
      setReport({ from, to, asOf, rows, totals, groups: hierarchyTotals(rows) });
    } catch (e) {
      if (generation.current === id) setError(errorText(e));
    } finally {
      if (generation.current === id) setBusy(false);
    }
  }
  const inventoryText = 'Compra de inventario';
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
        <section className={styles.panel}>
          <header className={styles.head}>
            <div>
              <h2>
                {report.from} al {report.to}
              </h2>
              <p>
                Fecha y hora de consulta en Aruba ·{' '}
                {new Date(report.asOf).toLocaleString('es-AW', { timeZone: 'America/Aruba' })}
              </p>
            </div>
            <div className={styles.actions}>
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
          <dl className={styles.totals}>
            {(
              [
                ['invoice', 'Facturado'],
                ['receipt', 'Cobrado'],
                ['expense', 'Gastos'],
                ['inventory_purchase', inventoryText],
              ] as const
            ).map(([id, label]) => (
              <div key={id}>
                <dt>{label}</dt>
                <dd>{money(report.totals[id])}</dd>
              </div>
            ))}
          </dl>
          {!report.rows.length ? (
            <p>Sin movimientos para el período seleccionado.</p>
          ) : (
            <>
              <h3>Subtotales del plan de cuentas</h3>
              <p className={styles.hint}>
                Cada cuenta superior incluye los movimientos de sus subcuentas. Los cobros se muestran por
                separado para conciliación.
              </p>
              {report.groups.length > 0 && (
                <div className={styles.scroll}>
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
                El detalle contiene {report.rows.length} líneas de documentos y cobros, con las
                clasificaciones registradas al emitirlos.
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
  return <AccountantReport key={principal.userId} />;
}
