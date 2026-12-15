'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { formatArubaDateKey, lastCompletedArubaWorkweek } from '@/lib/aruba-date';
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
          <th scope="col">Concepto</th>
          <th scope="col" className={styles.number}>Cash</th>
          <th scope="col" className={styles.number}>Accrued</th>
        </tr>
      </thead>
      <tbody>
        {row('Total del período', totals.cash, totals.invoiced, true)}
        {(totals.credits > 0 || totals.refunds > 0) &&
          row('Ya descontado · reembolsos / notas de crédito', totals.refunds, totals.credits)}
      </tbody>
      <tbody>
        <tr><th colSpan={3} scope="rowgroup">Distribución por destino</th></tr>
        {destinationKeys.filter((key) => key !== 'operations').map((key) =>
          row(destinations[key], totals.buckets[key].periodCents, totals.accruedByDestination[key]),
        )}
        {row('Total para reservas', totals.reserved, totals.accruedReserves, true)}
        {row('Queda para operaciones', totals.buckets.operations.periodCents, totals.accruedByDestination.operations, true)}
        {(totals.unallocated !== 0 || totals.unclassifiedAccrual !== 0) &&
          row('Por conciliar', totals.unallocated, totals.unclassifiedAccrual)}
      </tbody>
    </table>
  );
}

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
          La asignación neta del período está {money(-variance.periodCents)} por debajo del objetivo de operaciones. Revisa las correcciones y los importes por factura.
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
      {lines.some(line => line.discountCents) && <p className={styles.hint}>
        En los renglones con descuento se muestra el reparto final en florines. Los porcentajes de referencia
        son los originales del artículo. El descuento mantiene la reposición y el impuesto se calcula sobre la venta neta.
      </p>}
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
                  <td className={styles.number}>
                    {money(line.saleCents)}
                    {!!line.discountCents && <small>Descuento de {money(line.discountCents)}</small>}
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
                    const label = weight == null ? 'Remanente' : rateFormat.format(weight / 10000);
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
  if (!view) throw Error('Permite abrir una ventana para guardar el reporte en PDF.');
  try {
    view.opener = null;
    const doc = view.document;
    doc.title = 'DEMAC · Distribución de cobros ' + report.from + ' al ' + report.to;
    doc.documentElement.lang = 'es';
    const style = doc.createElement('style');
    style.textContent =
      '@page{size:letter portrait;margin:18mm}body{color:#133047;font:11pt/1.45 Arial,sans-serif}h1{font-size:20pt;margin:0 0 6pt}h2{font-size:13pt;margin:0}p{margin:5pt 0}table{border-collapse:collapse;width:100%;margin:16pt 0}th,td{border-bottom:1px solid #cbd7dc;padding:7pt 4pt;text-align:left}thead th{border-bottom:2px solid #164c73}th[scope=col]:not(:first-child),td{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}th[scope=row]{font-weight:400}th[scope=rowgroup]{color:#164c73;padding-top:14pt}tr[data-total]>*{font-weight:700}tr{break-inside:avoid}';
    doc.head.append(style);
    const heading = doc.createElement('h1');
    heading.textContent = 'DEMAC · Distribución de cobros';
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
        <strong>{row.number}</strong> · {row.customerName} · {row.date} · Cobro del período{' '}
        {money(row.cashInPeriodCents)}
      </summary>
      <div className={styles.distributionBody}>
        <dl className={styles.totals}>
          {[
            ['Venta bruta de la factura', row.grossCents],
            ...(row.netSaleCents == null ? [] : [['Venta neta al cierre', row.netSaleCents] as const]),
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
        {row.adjustments?.map(event => <p key={event.number}>
          {event.date} · {event.type === 'credit_note' ? 'Nota de crédito' : 'Reembolso'} · {event.number} · {money(event.amountCents)}
        </p>)}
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
        ) : row.policyIssue === 'credit_margin' ? (
          <p className={styles.error}>El crédito deja la venta sin cobertura para impuestos y reposición. Finanzas debe conciliar el faltante antes de distribuir.</p>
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
        {row.buckets && row.lineRules && row.lineRules.length > 0 && <>
          {row.netSaleCents !== undefined && <p className={styles.hint}>Estas reglas corresponden a la factura original. Los totales por destino ya incluyen los ajustes al cierre.</p>}
          <LineRules lines={row.lineRules} />
        </>}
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
                    <td>{receipt.number || receipt.id}</td>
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
      setError('Selecciona un período de hasta 366 días consecutivos.');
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
          throw Error('La lectura del período quedó incompleta. Genera el reporte de nuevo.');
        asOf = page.asOf;
        rows.push(...page.rows);
        unapplied.push(...page.unapplied);
        cursor = page.nextCursor;
        if (!cursor) replenishmentCursor = page.replenishmentCursor;
        if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor)))
          throw Error('No se pudo verificar la siguiente página del reporte.');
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
              Desde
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
              Hasta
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
            <button className={styles.primary}>Generar reporte</button>
            <button type="button" onClick={() => {
              setPeriod(lastCompletedStockWeek());
              setReport(null);
              setEditId('');
            }}>Semana anterior con domingo</button>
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
                  {formatArubaDateKey(report.from, { year: 'numeric' })} al {formatArubaDateKey(report.to, { year: 'numeric' })}
                </h2>
                <p>Cash muestra cobros menos reembolsos. Accrued muestra ventas menos notas de crédito. Cada movimiento se incluye en su propia fecha.</p>
              </div>
            </header>
            <PeriodComparison totals={report.totals} />
            {report.totals.dueToCustomers > 0 && (
              <p className={styles.notice}>Saldo a favor de clientes al cierre · {money(report.totals.dueToCustomers)}. Exclúyelo del dinero disponible.</p>
            )}
            <p className={styles.hint}>
              Antes de transferir, concilia los apartados previos, el saldo del banco y las salidas físicas de inventario.
            </p>
            {(report.totals.unallocated !== 0 || report.totals.unclassifiedAccrual !== 0) && (
              <p className={styles.notice}>Revisa los importes sin asignar y los cambios del saldo a favor de clientes.</p>
            )}
            {report.rows.some((row) => row.reconciliationWarnings?.length) && (
              <p className={styles.notice}>Hay movimientos por conciliar. Revisa el detalle interno antes de transferir.</p>
            )}
            {report.totals.buckets.operations.periodCents < 0 && (
              report.totals.credits > 0
                ? <p className={styles.notice}>El movimiento neto de operaciones es negativo. Revisa las notas de crédito y los apartados de períodos anteriores.</p>
                : <p className={styles.error}>Los apartados superan el efectivo asignado. Hay un déficit en operaciones.</p>
            )}
            <CashCoverage key={report.asOf} report={report} uid={principal.userId}/>
          </div>
          {report.totals.priorAdvances.total > 0 && (
            <details className={styles.distributionInvoice}>
              <summary>Anticipos de períodos anteriores por conciliar · {money(report.totals.priorAdvances.total)}</summary>
              <div className={styles.distributionBody}>
                <p>Estas facturas se emitieron en el período. Sus anticipos ya se contaron en Cash al recibirlos.
                  Revisa el reparto y descuenta los importes que ya apartaste, incluida la reposición por despacho.</p>
                <table className={styles.table}>
                  <thead><tr><th>Destino</th><th className={styles.number}>Anticipo aplicado</th></tr></thead>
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
            <summary>Detalle interno y conciliación</summary>
            {showAudit && <div className={styles.distributionBody}>
              {report.totals.operationsBreakdown && <OperationsDetail {...report.totals.operationsBreakdown} />}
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
