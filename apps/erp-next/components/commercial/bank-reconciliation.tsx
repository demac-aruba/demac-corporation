'use client';

import { useRef, useState, type FormEvent } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { commercialRequest } from '@/lib/commercial-workspace';
import { lastCompletedStockWeek } from '../../../../functions/commercialReplenishmentSummary.js';
import { money } from './accounting-model';
import { AccountingShell, errorText } from './accounting-shell';
import {
  exportReconciliation, importStatement, label, reconciliation, signedCents, verifyBankPage,
  type BankLine, type BankPage, type Candidate, type Decisions, type Period, type Statement,
} from './bank-reconciliation-model';
import styles from './accounting.module.css';
import view from './bank-reconciliation.module.css';

function download(name: string, csv: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 2000);
}

const blank = (): Decisions => ({links:new Map(), excluded:new Map()});
const funds: Record<string,string> = { equipment: 'Equipos', materials: 'Materiales', consumables: 'Insumos' };
const methods: Record<string,string> = { transfer:'Transferencia', pos:'POS', cash:'Efectivo', suave:'SUAVE' };
function itemName(item: Candidate) {
  return [label[item.kind], Object.hasOwn(methods, item.method) ? methods[item.method] : item.method,
    item.kind === 'transfer' ? funds[item.number] : item.number].filter(Boolean).join(' · ');
}

async function readEntries(period: Period, uid: string, active: () => boolean) {
  const erp: Candidate[] = [], seen = new Set<string>();
  let cursor: string | null = null, asOf = '';
  do {
    const page: BankPage = await commercialRequest<BankPage>('get_bank_reconciliation', { ...period, cursor, limit: 100 }, undefined, uid);
    if (!active()) throw Error('La consulta se cerró.');
    verifyBankPage(page, asOf, seen);
    asOf = page.asOf;
    erp.push(...page.entries);
    if (erp.length > 5000) throw Error('Divide la consulta en períodos de hasta 5.000 movimientos del ERP.');
    cursor = page.nextCursor;
    if (cursor) seen.add(cursor);
  } while (cursor);
  erp.sort((a,b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  return {erp, asOf};
}

function usePage<T>(rows: T[], scope: string) {
  const [index, setIndex] = useState(0);
  const count = Math.ceil(rows.length / 40);
  const current = Math.max(0, Math.min(index, count - 1));
  const controls = count > 1 ? <nav className={styles.actions} aria-label={scope}>
    <button disabled={!current} onClick={() => setIndex(current - 1)}>Anterior</button>
    <span>{current + 1} de {count}</span>
    <button disabled={current + 1 >= count} onClick={() => setIndex(current + 1)}>Siguiente</button>
  </nav> : null;
  return {rows: rows.slice(current * 40, current * 40 + 40), controls, reset:() => setIndex(0)};
}

function countLabel(n: number, singular: string, plural: string) {
  return n + ' ' + (n === 1 ? singular : plural);
}

function ManualMatch({ row, candidates, cancel, confirm }: {
  row: BankLine; candidates: Candidate[]; cancel: () => void;
  confirm: (ids: string[], reason: string) => void;
}) {
  const [ids, setIds] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [reason, setReason] = useState('');
  const selected = new Set(ids);
  const choices = candidates.filter(r => Math.sign(r.amountCents) === Math.sign(row.amountCents)
    && Math.abs(r.amountCents) <= Math.abs(row.amountCents));
  const total = choices.reduce((n,r) => selected.has(r.id) ? n + BigInt(r.amountCents) : n, 0n);
  const visible = choices.filter(r => selected.has(r.id) ||
    [itemName(r),r.id,r.reference,r.date].join(' ').toLowerCase().includes(filter.toLowerCase()));
  const page = usePage(visible, 'Opciones del cruce');
  return <div className={view.manual}>
    <strong>Fila {row.id} · {row.date} · {row.reference || 'Sin referencia'} · {money(row.amountCents)}</strong>
    <p>Selecciona uno o varios registros con el mismo signo. Verifica el comprobante antes de asociar un gasto.</p>
    <label>Buscar entre los pendientes<input value={filter} onChange={e => { page.reset(); setFilter(e.target.value); }} /></label>
    {page.controls}
    <div className={view.choices}>
      {!visible.length && <p>Sin registros compatibles.</p>}
      {page.rows.map(item => <label key={item.id}>
        <input type="checkbox" checked={selected.has(item.id)} onChange={e =>
          setIds(e.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))}/>
        <span>{item.date} · {itemName(item)} · {item.reference || 'Sin referencia'} · {money(item.amountCents)}
          <small>{item.id}</small></span>
      </label>)}
    </div>
    <strong>Seleccionado · {Number.isSafeInteger(Number(total)) ? money(Number(total)) : 'Fuera de rango'}</strong>
    <label>Evidencia del cruce manual<input maxLength={220} value={reason} onChange={e => setReason(e.target.value)} /></label>
    <div className={styles.actions}>
      <button onClick={cancel}>Cancelar</button>
      <button className={styles.primary} disabled={!reason.trim() || total !== BigInt(row.amountCents)}
        onClick={() => confirm(ids, reason.trim())}>Confirmar cruce</button>
    </div>
  </div>;
}

function Results({ report, restart }: { report: Statement; restart: () => void }) {
  const [decisions, setDecisions] = useState(blank);
  const [editing, setEditing] = useState('');
  const [filter, setFilter] = useState('');
  const [pendingOnly, setPendingOnly] = useState(false);
  const [error, setError] = useState('');
  const {links, excluded} = decisions;
  const summary = reconciliation(report, decisions);
  const items = new Map(report.erp.map(r => [r.id,r]));

  const bankRows = report.bank.filter(r => !pendingOnly || !links.has(r.id));
  const bankPage = usePage(bankRows, 'Páginas del extracto');
  const visible = new Set(bankPage.rows.map(row => row.id));
  const exact = new Map(summary.exactPairs.filter(([id]) => visible.has(id)));
  const unmatched = report.erp.filter(r => !summary.matched.has(r.id) && (!pendingOnly || !excluded.has(r.id)) &&
    [itemName(r),r.id,r.reference,r.date].join(' ').toLowerCase().includes(filter.toLowerCase()));
  const erpPage = usePage(unmatched, 'Páginas de movimientos del ERP');
  function commit(next: Decisions) {
    try {
      reconciliation(report, next);
      setDecisions(next);
      setEditing('');
      setError('');
    } catch (e) { setError(errorText(e)); }
  }
  function pair(id: string, ids: string[], reason = '') {
    const next = new Map(links);
    if (ids.length) next.set(id, {ids, reason});
    else next.delete(id);
    commit({links:next, excluded});
  }
  function exclude(id: string, reason: string) {
    const next = new Map(excluded);
    if (reason) next.set(id, reason);
    else next.delete(id);
    commit({links, excluded:next});
  }
  return <>
    <section className={styles.panel}>
      <div className={styles.head}><h2>Cuenta principal · <span className={view.period}>{report.from} al {report.to}</span></h2>
        <div className={styles.actions}>
          <button onClick={restart}>Volver a la apertura</button>
          <button className={styles.primary} onClick={() =>
            download('Conciliacion-' + report.from + '-' + report.to + '.csv', exportReconciliation(report, decisions))}>
            Exportar conciliación
          </button>
        </div>
      </div>
      <p className={styles.hint}>Corte ERP {new Date(report.asOf).toLocaleString('es-AW', {timeZone:'America/Aruba'})} en Aruba · {report.source}</p>
      <dl className={styles.totals}>
        <div><dt>Apertura del banco</dt><dd>{money(report.bankOpening)}</dd></div>
        <div><dt>Apertura de libros</dt><dd>{money(report.booksOpening)}</dd></div>
        <div><dt>Cierre del banco</dt><dd>{money(report.bankClosing)}</dd></div>
        <div><dt>Libros más cruces</dt><dd>{money(summary.accounted)}</dd></div>
        <div><dt>Diferencia al cierre</dt><dd>{money(summary.closingGap)}</dd></div>
      </dl>
      {!!summary.openingGap && <p className={styles.notice}>El banco abre con una diferencia de {money(summary.openingGap)} frente a los libros.</p>}
      {!!summary.statementGap && <p className={styles.error} role="alert">El CSV da un cierre de {money(summary.bankCalculated)}.
        Hay {money(summary.statementGap)} de diferencia con el extracto. Verifica saldos, período y filas.</p>}
      <p role="status" className={summary.complete ? styles.ok : styles.notice}>
        {summary.complete ? 'Los saldos y los movimientos cuadran en esta hoja.' :
          'Pendiente de revisión. Banco sin cruce · ' + summary.pendingBank.length + ' (' + money(summary.pendingBankCents) +
          ' netos). ERP por revisar · ' + summary.pendingErp.length + '.'}
      </p>
      <p className={styles.hint}>El cierre de trabajo suma a la apertura contable solo los cruces confirmados. Exporta antes de salir o cambiar la apertura. Esta hoja se borra al salir.</p>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <label className={view.toggle}><input type="checkbox" checked={pendingOnly}
        onChange={e => { setPendingOnly(e.target.checked); setEditing(''); bankPage.reset(); erpPage.reset(); }}/>Solo pendientes</label>
    </section>

    <section className={styles.panel}>
      <div className={styles.head}>
        <h2>Extracto bancario · {links.size} de {report.bank.length}</h2>
        {!!exact.size && <button onClick={() => {
          const next = new Map(links);
          for (const [id, item] of exact) next.set(id,{ids:[item.id], reason:''});
          commit({links:next, excluded});
        }}>Confirmar {countLabel(exact.size, 'coincidencia exacta', 'coincidencias exactas')}{bankPage.controls && ' en esta página'}</button>}
      </div>
      <p className={styles.hint}>La sugerencia exige fecha, referencia e importe únicos en ambos lados. Cruza el efectivo, los depósitos agrupados y los pagos a proveedores manualmente.</p>
      {bankPage.controls}
      {!bankRows.length ? <p>Sin filas en esta vista.</p> : <div className={styles.scroll}>
        <table className={[styles.table, view.rows].join(' ')}>
          <thead><tr><th>Fila y fecha</th><th>Referencia</th><th>Importe</th><th>Registro ERP</th><th>Acción</th></tr></thead>
          {bankPage.rows.map(row => {
            const match = links.get(row.id), suggestion = exact.get(row.id);
            const compared = match ? match.ids.map(id => items.get(id)!) : suggestion ? [suggestion] : [];
            return <tbody key={row.id}>
              <tr><td data-heading="Fila y fecha">#{row.id} · {row.date}</td>
                <td data-heading="Referencia">{row.reference || '—'}</td>
                <td data-heading="Importe" className={styles.number}>{money(row.amountCents)}</td>
                <td data-heading="Registro ERP">{match ? 'Cruzado' : suggestion ? 'Sugerido' : 'Sin cruce'}
                  {compared.map(r => <small key={r.id}>{itemName(r)} · {r.reference || r.id} · {money(r.amountCents)}</small>)}
                  {match?.reason && <small>{match.reason}</small>}
                </td>
                <td>{match ? <button onClick={() => pair(row.id, [])}>Deshacer</button> :
                  <div className={styles.actions}>
                    {suggestion && <button onClick={() => pair(row.id, [suggestion.id])}>Confirmar</button>}
                    <button onClick={() => setEditing(row.id)}>Cruce manual</button>
                  </div>}
                </td>
              </tr>
              {editing === row.id && <tr><td colSpan={5}><ManualMatch row={row} candidates={summary.pendingErp}
                cancel={() => setEditing('')} confirm={(ids, reason) => pair(row.id, ids, reason)}/></td></tr>}
            </tbody>;
          })}
        </table>
      </div>}
    </section>

    <section className={styles.panel}>
      <h2>ERP sin cruce · {countLabel(summary.pendingErp.length, 'pendiente', 'pendientes')}</h2>
      <p className={styles.hint}>Un comprobante de proveedor no demuestra un pago. Deja pendientes las diferencias. Identifica con motivo lo que corresponde a otra cuenta o al efectivo sin depositar.</p>
      <label>Buscar por documento, fecha o referencia<input value={filter} onChange={e => { erpPage.reset(); setFilter(e.target.value); }}/></label>
      {erpPage.controls}
      {!unmatched.length ? <p>Sin registros en esta vista.</p> : <div className={styles.scroll}><table className={[styles.table, view.rows].join(' ')}>
        <thead><tr><th>Fecha</th><th>Registro ERP</th><th>Referencia</th><th>Importe</th><th>Revisión</th></tr></thead>
        <tbody>{erpPage.rows.map(r => <tr key={r.id}><td data-heading="Fecha">{r.date}</td>
          <td data-heading="Registro ERP">{itemName(r)}<small>{r.id}</small></td>
          <td data-heading="Referencia">{r.reference || '—'}</td>
          <td data-heading="Importe" className={styles.number}>{money(r.amountCents)}</td>
          <td>{excluded.has(r.id) ? <>{excluded.get(r.id)} <button onClick={() => exclude(r.id, '')}>Reincorporar</button></> :
            <form className={view.exclusion} onSubmit={e => {
              e.preventDefault();
              const reason = String(new FormData(e.currentTarget).get('reason')).trim();
              if (reason) exclude(r.id, reason);
            }}>
              <input required pattern=".*\S.*" maxLength={220} aria-label={'Motivo para excluir ' + r.id} name="reason" placeholder="Motivo"/>
              <button>Fuera de cuenta</button>
            </form>}
          </td></tr>)}</tbody>
      </table></div>}
    </section>
  </>;
}

function Workspace({uid}: {uid: string}) {
  const [report,setReport] = useState<Statement | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const {from,to} = lastCompletedStockWeek();
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const data = new FormData(e.currentTarget);
    const field = (name: string) => String(data.get(name) || '').trim();
    setBusy(true);
    setError('');
    try {
      const period = {from:field('from'), to:field('to')};
      const source = field('source');
      if (!source || period.to < period.from) throw Error('Revisa la evidencia de apertura y las fechas.');
      const file = data.get('statement');
      if (!(file instanceof File) || file.size === 0 || file.size > 2_000_000) throw Error('Selecciona un extracto CSV de hasta 2 MB.');
      const opening = {bankOpening:signedCents(field('bankOpening')), booksOpening:signedCents(field('booksOpening')),
        bankClosing:signedCents(field('bankClosing'))};
      const bank = importStatement(await file.text(), period);
      if (!bank.length && !window.confirm('El archivo solo tiene encabezados. ¿Confirmas que la cuenta no tuvo movimientos en este período?')) return;
      if (!form.current) return;
      const snapshot = await readEntries(period, uid, () => !!form.current);
      const result = { ...period, ...opening, ...snapshot, bank, operator:uid, source };
      reconciliation(result, blank());
      setReport(result);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <AccountingShell view="bank">
    <div hidden={!!report}>
      <form className={styles.panel} ref={form} onSubmit={submit} autoComplete="off">
        <h2>Cuenta principal · Afl</h2>
        <p>Compara el extracto con cobros, reembolsos, comprobantes y transferencias salientes a los fondos de reposición.</p>
        <fieldset disabled={busy}>
          <div className={styles.fields}>
            <label>Desde<input type="date" name="from" required defaultValue={from}/></label>
            <label>Hasta<input type="date" name="to" required defaultValue={to}/></label>
            <label>Apertura del banco<input name="bankOpening" required placeholder="0,00"/></label>
            <label>Apertura según libros<input name="booksOpening" required placeholder="0,00"/></label>
            <label>Cierre del banco<input name="bankClosing" required placeholder="0,00"/></label>
          </div>
          <label>Referencia del saldo inicial según contabilidad<input name="source" required maxLength={150}
            placeholder="Cierre anterior o comprobante, sin datos de acceso"/></label>
          <label>Extracto CSV en florines<input name="statement" required type="file" accept=".csv,text/csv"/></label>
          <p className={styles.hint}>Fecha en formato AAAA-MM-DD, referencia e importe con signo. Los débitos se indican en negativo.
            También se admiten columnas Débito y Crédito por separado, ambas positivas. Usa coma o punto y coma entre campos, sin separador de miles.</p>
          <div className={styles.actions}>
            <button type="button" onClick={() => download('Plantilla-extracto-AWG.csv','\ufeffFecha,Referencia,Importe,Moneda\r\n')}>Descargar plantilla</button>
            <button className={styles.primary}>{busy ? 'Leyendo movimientos…' : 'Comparar con el ERP'}</button>
          </div>
        </fieldset>
        <p className={styles.notice}>Los saldos y el archivo se procesan en esta pestaña. El ERP solo consulta los movimientos del período. Esta revisión no crea asientos ni realiza transferencias.</p>
        {error && <p className={styles.error} role="alert">{error}</p>}
      </form>
    </div>
    {report && <Results report={report} restart={() => {
      if (window.confirm('Se borrarán los cruces de esta hoja. ¿Volver a la apertura?')) setReport(null);
    }}/>}
  </AccountingShell>;
}

export function BankReconciliation() {
  const {principal} = useAuth();
  if (!['super_admin','finance','auditor'].includes(principal.role)) return <p role="alert">Necesitas acceso a reportes financieros.</p>;
  return <Workspace key={principal.userId + ':' + principal.role} uid={principal.userId}/>;
}
