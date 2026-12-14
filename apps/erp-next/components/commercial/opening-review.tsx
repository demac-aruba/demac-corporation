'use client';

import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { commercialRequest } from '@/lib/commercial-workspace';
import { AccountingShell, errorText } from './accounting-shell';
import { money } from './accounting-model';
import { csvFields } from './bank-reconciliation-model';
import {
  compareOpening, header, openingCsv, openingValue, parseOpening,
  type OpeningPage, type Position, type Scope,
} from './opening-review-model';
import styles from './accounting.module.css';

type Review = ReturnType<typeof compareOpening> & { asOf: string; warnings: string[]; filename: string };
function download(name: string, csv: string) {
  const url = URL.createObjectURL(new Blob([csv], {type:'text/csv;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function ReviewForm({uid}: {uid:string}) {
  const [scope, setScope] = useState<Scope>('invoices');
  const [report, setReport] = useState<Review | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [size, setSize] = useState(100);
  const [onlyDifferences, setOnlyDifferences] = useState(true);
  const generation = useRef(0);
  const file = useRef<HTMLInputElement>(null);
  const invoices = scope === 'invoices';
  useEffect(() => () => { generation.current++; }, []);

  async function generate() {
    const operation = ++generation.current;
    setReport(null);
    setError('');
    setBusy(true);
    try {
      const source = file.current?.files?.[0];
      if (!source || source.size > 4_000_000) throw Error('Selecciona el archivo de apertura de hasta 4 MB.');
      const external = parseOpening(await source.text(), scope, csvFields);
      const seen = new Set<string>();
      const rows: Position[] = [], warnings: string[] = [];
      let cursor: string | null = null, asOf = '';
      do {
        if (generation.current !== operation) return;
        const page: OpeningPage = await commercialRequest('get_opening_review', { scope, cursor }, undefined, uid);
        if (generation.current !== operation) return;
        if (scope !== page.scope || !Number.isFinite(Date.parse(page.asOf)) || (asOf && page.asOf !== asOf) ||
            !Array.isArray(page.rows) || !Array.isArray(page.warnings)) throw Error('La lectura cambió. Repite el corte.');
        asOf = page.asOf;
        rows.push(...page.rows);
        warnings.push(...page.warnings);
        cursor = page.nextCursor;
        if (cursor !== null && (!cursor || typeof cursor !== 'string' || seen.has(cursor)))
          throw Error('No se pudo verificar la siguiente página del corte.');
        if (cursor) seen.add(cursor);
      } while (cursor);
      const result = compareOpening(scope, rows, external);
      setSize(100);
      setOnlyDifferences(result.differences > 0);
      setReport({ ...result, asOf, warnings, filename:source.name });
    } catch (e) {
      if (generation.current === operation) setError(errorText(e));
    } finally {
      if (generation.current === operation) setBusy(false);
    }
  }
  const visible = report?.rows.filter(r => !onlyDifferences || r.status !== 'Coincide') || [];
  return <AccountingShell view="opening">
    <section className={styles.panel}>
      <h2>Verificación previa a la apertura</h2>
      <p>Elige un archivo que corresponda a las existencias o saldos actuales. La comparación se hace en este navegador. El archivo permanece en tu equipo y el ERP conserva los registros originales.</p>
      <form className={styles.filters} onSubmit={e => { e.preventDefault(); void generate(); }}>
        <label>Revisión
          <select value={scope} disabled={busy} onChange={e => {
            setScope(e.target.value as Scope); setReport(null); setError('');
          }}>
            <option value="invoices">Cuentas por cobrar</option>
            <option value="stock">Inventario por ubicación</option>
          </select>
        </label>
        <label>Archivo CSV
          <input key={scope} ref={file} type="file" accept=".csv,text/csv" required disabled={busy}
            onChange={() => { setReport(null); setError(''); }}/>
        </label>
        <button type="button" onClick={() => download('DEMAC-apertura-' + scope + '.csv', '\ufeff' + header + '\r\n')}>Plantilla CSV</button>
        <button className={styles.primary} disabled={busy}>{busy ? 'Comparando…' : 'Comparar con ERP'}</button>
      </form>
      <p className={styles.hint}>{invoices
        ? 'Incluye las facturas emitidas con saldo abierto. Usa el ID del cliente, AWG y dos decimales. Los saldos a favor del cliente se indican en negativo. Los anticipos pendientes de facturación se revisan en Distribución de cobros.'
        : 'Usa el ID del catálogo, la ubicación y la unidad registrada. Incluye las unidades reservadas dentro del conteo físico. Los rollos se incluyen una vez por sus metros restantes. Se admiten tres decimales.'}</p>
      <p className={styles.hint}>Ejemplo de fila · <code>{invoices ? 'factura,DEMAC-INV-2026-000001,CLI-01,AWG,125.00' :
        'producto,CAB-01,VAN-1,m,40.500'}</code>{!invoices && ' · Para materiales de uso interno escribe insumo en la primera columna.'}</p>
      <p className={styles.hint}>Omite las filas en cero. Para consultar solo el ERP puedes seleccionar la plantilla vacía.</p>
      {error && <p role="alert" className={styles.error}>{error}</p>}
    </section>
    {report && <section className={styles.panel}>
      <div className={styles.head}>
        <div><h2>{report.differences} {report.differences === 1 ? 'diferencia' : 'diferencias'} en {report.rows.length} {report.rows.length === 1 ? 'saldo' : 'saldos'}</h2>
          <p style={{overflowWrap:'anywhere'}}>{report.filename} · Corte en Aruba · {new Date(report.asOf).toLocaleString('es-AW', {timeZone:'America/Aruba'})}</p>
        </div>
        <button onClick={() => download('DEMAC-revision-' + scope + '.csv', openingCsv(report, report.asOf, report.warnings))}>Exportar revisión completa</button>
      </div>
      {invoices && <dl className={styles.totals}>
        <div><dt>Por cobrar en ERP</dt><dd>{money(report.actual.due)}</dd></div>
        <div><dt>Por cobrar en archivo</dt><dd>{money(report.expected.due)}</dd></div>
        <div><dt>A favor del cliente en ERP</dt><dd>{money(report.actual.credit)}</dd></div>
        <div><dt>A favor del cliente en archivo</dt><dd>{money(report.expected.credit)}</dd></div>
      </dl>}
      {!!report.warnings.length && <details className={styles.notice} open>
        <summary>{report.warnings.length} {report.warnings.length === 1 ? 'caso pendiente' : 'casos pendientes'} de confirmar antes del corte</summary>
        <ul>{report.warnings.map((warning,i) => <li key={i}>{warning}</li>)}</ul>
      </details>}
      {!report.rows.length ? <p>Ambos orígenes están vacíos. Confirma el alcance del corte.</p> :
        !report.differences && !report.warnings.length && <p className={styles.ok}>Los saldos del archivo coinciden con el ERP en este corte.</p>}
      <div className={styles.filters}>
        <button aria-pressed={onlyDifferences} onClick={() => {setOnlyDifferences(!onlyDifferences); setSize(100);}}>
          {onlyDifferences ? 'Ver todos los saldos' : 'Ver solo diferencias'}
        </button>
      </div>
      <div className={styles.scroll}><table className={styles.table}>
        <thead><tr><th>{invoices ? 'Factura' : 'Artículo'}</th><th>{invoices ? 'Cliente' : 'Ubicación'}</th>
          <th className={styles.number}>ERP</th><th className={styles.number}>Archivo</th>
          <th className={styles.number}>ERP menos archivo</th><th>Estado</th></tr></thead>
        <tbody>{visible.slice(0,size).map(({key,ref,erp,file:external,status,diff}) =>
          <tr key={key}><th scope="row">{ref.id}{!invoices && <small>{ref.kind}</small>}</th>
            <td>{ref.owner}{external && external.owner !== ref.owner && <small>Archivo · {external.owner}</small>}</td>
            {[erp,external].map((item,i) => <td key={i} className={styles.number}>{item ? openingValue(item.kind,item.amount) + ' ' + item.unit : '—'}</td>)}
            <td className={styles.number}>{openingValue(ref.kind,diff) || '—'}</td><td>{status}</td>
          </tr>)}</tbody>
      </table></div>
      {visible.length > size && <button onClick={() => setSize(n => n + 100)}>Ver 100 filas más</button>}
    </section>}
  </AccountingShell>;
}

export function OpeningReview() {
  const {principal} = useAuth();
  return ['super_admin','finance','auditor'].includes(principal.role)
    ? <ReviewForm key={principal.userId} uid={principal.userId}/> : <p role="alert">Necesitas acceso a reportes financieros.</p>;
}
