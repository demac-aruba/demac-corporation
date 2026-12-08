'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { arubaDateKey } from '@/lib/aruba-date';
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
import { DistributionPolicyEditor } from './cash-distribution-policy';
import styles from './accounting.module.css';

function DestinationTable({ buckets, allocated }: { buckets: Distribution; allocated: number }) {
  const percent = new Intl.NumberFormat('es-AW', { style: 'percent', maximumFractionDigits: 2 });
  return (
    <div className={styles.scroll}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th scope="col">Destino</th>
            {[
              'Previsto total',
              'Antes del período',
              'En este período',
              '% del cobro asignado',
              'Acumulado al cierre',
              'Al cobrar el saldo',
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
      <h4>Composición del importe de operaciones</h4>
      <p className={styles.hint}>
        El objetivo y la diferencia ya están incluidos en operaciones.
        {includesResidualRules &&
          ' La diferencia incluye el remanente de los artículos que se configuraron sin objetivo.'}
      </p>
      <div className={styles.scroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Concepto</th>
              <th className={styles.number}>Previsto total</th>
              <th className={styles.number}>En este período</th>
              <th className={styles.number}>Al cobrar el saldo</th>
            </tr>
          </thead>
          <tbody>
            {(
              [
                ['Objetivo según los artículos', target],
                ['Diferencia al precio facturado', variance],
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
          En los cobros de este período faltan {money(-variance.periodCents)} para cubrir el objetivo de
          operaciones.
        </p>
      )}
    </div>
  );
}

const rateFormat = new Intl.NumberFormat('es-AW', { maximumFractionDigits: 2, style: 'percent' });
const replacementKinds = [
  ['Equipos', 'equipmentCostCents'],
  ['Materiales', 'materialsCostCents'],
  ['Insumos', 'consumablesCostCents'],
] as const;

function LineRules({ lines }: { lines: InvoiceLineRule[] }) {
  return (
    <div>
      <h4>Condiciones originales por artículo</h4>
      <p className={styles.hint}>
        Marketing, ganancia y operaciones corresponden a cada artículo. El impuesto es el que se conservó al
        emitir la factura. La reposición cubre el costo de la cantidad vendida.
      </p>
      <div className={styles.scroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Artículo</th>
              <th className={styles.number}>Venta</th>
              <th className={styles.number}>Reposición</th>
              <th className={styles.number}>Impuestos</th>
              <th className={styles.number}>Marketing</th>
              <th className={styles.number}>Ganancia</th>
              <th className={styles.number}>Operaciones</th>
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
                  <td className={styles.number}>{money(line.saleCents)}</td>
                  <td className={styles.number}>
                    {costs.length
                      ? costs.map(([label, field]) => (
                          <small key={field}>
                            {label} · {money(line[field])}
                          </small>
                        ))
                      : money(0)}
                  </td>
                  <td className={styles.number}>{rateFormat.format(line.taxBps / 10000)}</td>
                  <td className={styles.number}>{rateFormat.format(line.marketingBps / 10000)}</td>
                  <td className={styles.number}>{rateFormat.format(line.profitBps / 10000)}</td>
                  <td className={styles.number}>
                    {line.operationsBps == null ? 'Remanente' : rateFormat.format(line.operationsBps / 10000)}
                  </td>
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
  if (!view) throw Error('Permite abrir una ventana para guardar el reporte en PDF.');
  try {
    view.opener = null;
    const doc = view.document;
    doc.title = 'DEMAC · Distribución de cobros ' + report.from + ' al ' + report.to;
    doc.documentElement.lang = 'es';
    const style = doc.createElement('style');
    style.textContent =
      '@page{size:letter landscape;margin:13mm}body{color:#133047;font:10pt Arial,sans-serif}h1{font-size:18pt}h2,h3,h4,summary{break-after:avoid}summary{font-weight:bold;margin:10pt 0}section,dl{margin-top:12pt}dl{display:flex;gap:12pt;flex-wrap:wrap}dd{margin:4pt 0;font-weight:bold}p{margin:6pt 0}table{border-collapse:collapse;width:100%;font-size:9pt;margin:8pt 0 12pt}th,td{text-align:left;border-bottom:1px solid #cbd7dc;padding:5pt;vertical-align:top}thead{display:table-header-group}th[scope=col]:not(:first-child),td:not(:first-child){font-variant-numeric:tabular-nums}tr{break-inside:avoid}small{display:block}';
    doc.head.append(style);
    const heading = doc.createElement('h1');
    heading.textContent = 'DEMAC · Distribución de cobros';
    doc.body.append(heading);
    const copy = source.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('button,[data-screen-only]').forEach((el) => el.remove());
    copy.querySelectorAll('details').forEach((el) => {
      el.open = true;
    });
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
        <strong>{row.number}</strong> · {row.customerName} · {row.date} · Cobro del período{' '}
        {money(row.cashInPeriodCents)}
      </summary>
      <div className={styles.distributionBody}>
        <dl className={styles.totals}>
          {[
            ['Venta bruta de la factura', row.grossCents],
            ['Cobrado antes', row.cashBeforeCents],
            ['Efectivo del período', row.cashInPeriodCents],
            ['Cobrado hasta el cierre', row.cashThroughCents],
            ['Pendiente de cobro', row.outstandingCents],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{money(Number(value))}</dd>
            </div>
          ))}
        </dl>
        {row.overpaymentCents > 0 && (
          <p className={styles.notice}>
            Excedente cobrado al cierre · {money(row.overpaymentCents)}. Requiere conciliación.
          </p>
        )}
        {row.reconciliationWarnings?.length > 0 && (
          <div className={styles.notice} role="note">
            <strong>Movimientos por conciliar</strong>
            <ul>
              {row.reconciliationWarnings.map((warning, i) => (
                <li key={i}>{warning}</li>
              ))}
            </ul>
          </div>
        )}
        {row.buckets ? (
          <DestinationTable buckets={row.buckets} allocated={row.allocatedCashInPeriodCents} />
        ) : policyMismatch ? (
          <p className={styles.error}>
            La versión o los importes de la clasificación guardada requieren conciliación antes de calcular el
            reparto.
          </p>
        ) : (
          <p className={styles.notice}>
            Pendiente de clasificación. Confirma los costos y porcentajes históricos para distribuir sus
            cobros.
          </p>
        )}
        {row.buckets && row.operationsBreakdown && (
          <OperationsDetail
            target={row.operationsBreakdown.target}
            variance={row.operationsBreakdown.variance}
            includesResidualRules={row.operationsBreakdown.legacyLineCount > 0}
          />
        )}
        {row.buckets && row.lineRules && row.lineRules.length > 0 && <LineRules lines={row.lineRules} />}
        {row.receipts.length > 0 && (
          <div className={styles.scroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Fecha del cobro</th>
                  <th>Recibo</th>
                  <th>Método</th>
                  <th>Estado</th>
                  <th className={styles.number}>Importe</th>
                </tr>
              </thead>
              <tbody>
                {row.receipts.map((receipt) => (
                  <tr key={receipt.id}>
                    <td>{receipt.date}</td>
                    <td>{receipt.id}</td>
                    <td>{methodLabel[receipt.method] || receipt.method}</td>
                    <td>
                      {receipt.status === 'voided'
                        ? 'Anulado'
                        : receipt.status === 'recorded'
                          ? 'Registrado'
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
              {row.buckets ? 'Consultar reglas y editar catálogo' : 'Completar reglas de esta factura'}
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
  const [from, setFrom] = useState(() => arubaDateKey().slice(0, 8) + '01');
  const [to, setTo] = useState(() => arubaDateKey());
  const [report, setReport] = useState<DistributionReport | null>(null);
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
    setError('');
    if (!from || !to || from > to || Date.parse(to) - Date.parse(from) > 365 * 86400000) {
      setError('Selecciona un período de hasta 366 días consecutivos.');
      return;
    }
    setBusy(true);
    try {
      let cursor: string | null = null,
        asOf = '';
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
          throw Error('La lectura del período quedó incompleta. Genera el reporte de nuevo.');
        asOf = page.asOf;
        rows.push(...page.rows);
        unapplied.push(...page.unapplied);
        cursor = page.nextCursor;
        if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor)))
          throw Error('No se pudo verificar la siguiente página del reporte.');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      const totals = summarizeDistribution(rows, unapplied);
      rows.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
      setReport({ from, to, rows, unapplied, asOf, totals });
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
              Desde
              <input
                type="date"
                required
                value={from}
                max={to}
                onChange={(e) => {
                  setFrom(e.target.value);
                  setReport(null);
                  setEditId('');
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
                  setEditId('');
                }}
              />
            </label>
            <button className={styles.primary}>Generar reporte</button>
          </div>
        </fieldset>
      </form>
      {busy && (
        <p className={styles.notice} role="status">
          Reuniendo facturas y cobros del período…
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
              Imprimir o guardar PDF
            </button>
          </div>
          <div ref={content} className={styles.distributionBody}>
            <header className={styles.head}>
              <div>
                <h2>
                  {report.from} al {report.to}
                </h2>
                <p>
                  Consulta en Aruba ·{' '}
                  {new Date(report.asOf).toLocaleString('es-AW', { timeZone: 'America/Aruba' })}
                </p>
              </div>
            </header>
            <dl className={styles.totals}>
              <div>
                <dt>Venta bruta facturada en el período</dt>
                <dd>{money(report.totals.invoiced)}</dd>
              </div>
              <div>
                <dt>Efectivo recibido en el período</dt>
                <dd>{money(report.totals.cash)}</dd>
              </div>
              <div>
                <dt>Cobros asignados por cálculo</dt>
                <dd>{money(report.totals.allocated)}</dd>
              </div>
              <div>
                <dt>Reservas de los cobros del período</dt>
                <dd>{money(report.totals.reserved)}</dd>
              </div>
              <div>
                <dt>Para operaciones en el período</dt>
                <dd>{money(report.totals.buckets.operations.periodCents)}</dd>
              </div>
              <div>
                <dt>Saldo pendiente de cobro al cierre</dt>
                <dd>{money(report.totals.outstanding)}</dd>
              </div>
            </dl>
            {report.totals.missing > 0 && (
              <p className={styles.notice}>
                Facturas pendientes de clasificación · {report.totals.missing}. Los subtotales por destino
                incluyen únicamente facturas con reglas confirmadas.
              </p>
            )}
            {report.totals.unallocated !== 0 && (
              <p className={styles.notice}>
                Efectivo del período pendiente de asignar · {money(report.totals.unallocated)}. Revisa las
                facturas sin reglas, los anticipos y los excedentes.
              </p>
            )}
            {report.rows.some((row) => row.reconciliationWarnings?.length) && (
              <p className={styles.notice}>
                Hay movimientos que requieren conciliación. Revisa su detalle por factura antes de transferir.
              </p>
            )}
            <h3>Distribución por destino</h3>
            <p className={styles.hint}>
              El importe del período corresponde a los abonos recibidos, incluidos los de facturas anteriores.
              Los montos previstos y pendientes corresponden a las facturas incluidas. Concilia el reparto con
              tus transferencias bancarias antes de mover fondos.
            </p>
            <DestinationTable buckets={report.totals.buckets} allocated={report.totals.allocated} />
            {report.totals.operationsBreakdown && <OperationsDetail {...report.totals.operationsBreakdown} />}
            {report.totals.buckets.operations.periodCents < 0 && (
              <p className={styles.error}>
                Los apartados del período superan el efectivo asignado. Operaciones presenta un déficit.
              </p>
            )}
            {report.unapplied.length > 0 && (
              <>
                <h3>Cobros sin factura aplicable al cierre</h3>
                <p className={styles.hint}>Vincula los cobros a su factura para asignarlos por destino.</p>
                <div className={styles.scroll}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th>Fecha</th>
                        <th>Recibo</th>
                        <th>Motivo</th>
                        <th className={styles.number}>Importe</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.unapplied.map((r) => (
                        <tr key={r.id}>
                          <td>{r.date}</td>
                          <td>{r.id}</td>
                          <td>{r.reason}</td>
                          <td className={styles.number}>{money(r.amountCents)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            <h3>Detalle por factura</h3>
            {report.rows.length === 0 && <p>Sin facturas para este período.</p>}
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
          </div>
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
