'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { commercialRequest } from '@/lib/commercial-workspace';
import { internalDispatches, lastCompletedStockWeek, summarizeReplenishment, type Dispatches, type Entry, type Fund, type Opening, type Transfer, type Warning } from '../../../../functions/commercialReplenishmentSummary.js';
import { money } from './accounting-model';
import { AccountingShell, errorText, useAccountingMutation } from './accounting-shell';
import { OpeningForm, TransferForm, fundName } from './stock-replenishment-forms';
import styles from './accounting.module.css';

type Page = {opening:Opening|null;configuredDate:string;entries:Entry[];warnings:Warning[];transfers:Transfer[];asOf:string;nextCursor:string|null};
type Report = Page & {funds:Fund[]; from:string; to:string; dispatches:Dispatches};
const labels: Record<string,string> = {movement_cost:'Verificar costo y fondo del movimiento',cash_policy:'Verificar la distribución de la factura',unlinked_sku:'Falta el artículo físico correspondiente'};
const display = (value:number|null)=>value===null?'Por conciliar':money(value);

function SupplyDispatches({dispatches}:{dispatches:Dispatches}) {
  const {rows,vanCents,directCents,returnCents,netCents}=dispatches;
  return <>
    <h3>Insumos internos del período</h3>
    <dl className={styles.totals}>
      <div><dt>Despachado a vans</dt><dd>{display(vanCents)}</dd></div>
      <div><dt>Salidas directas del depósito</dt><dd>{display(directCents)}</dd></div>
      <div><dt>Devuelto al depósito</dt><dd>{display(returnCents)}</dd></div>
      <div><dt>Salida neta de insumos</dt><dd>{display(netCents)}</dd></div>
    </dl>
    <p className={styles.hint}>El ácido, el tape y otros insumos internos se recuperan al costo de salida. El consumo en la van no vuelve a sumarse. El fondo de Insumos ya incluye estas salidas.</p>
    {netCents===null&&<p className={styles.notice}>Faltan costos por verificar. El detalle solo incluye movimientos con importe conocido.</p>}
    {rows.length>0&&<details><summary>Detalle de insumos por despacho y devolución</summary>
      <div className={styles.scroll}><table className={styles.table}>
        <thead><tr><th>Fecha</th><th>Artículo</th><th>Origen</th><th>Destino</th><th className={styles.number}>Importe · Afl</th></tr></thead>
        <tbody>{rows.map(e=><tr key={e.key}><td>{e.date}</td><td>{e.itemId||'Por conciliar'}</td>
          <td>{e.sourceLocationId||'—'}</td><td>{e.destinationLocationId||e.workOrderId||'—'}</td>
          <td className={styles.number}>{money(e.amountCents)}</td></tr>)}</tbody>
      </table></div>
    </details>}
  </>;
}

function Workspace({uid,canRead,canEdit}:{uid:string;canRead:boolean;canEdit:boolean}) {
  const [period,setPeriod] = useState(()=>lastCompletedStockWeek());
  const [dates,setDates] = useState(period);
  const [revision,setRevision] = useState(0);
  const [report,setReport] = useState<Report|null>(null);
  const [error,setError] = useState('');
  const [edit,setEdit] = useState<Transfer|null>(null);
  const saved = useCallback(()=>{setEdit(null);setReport(null);setRevision(i=>i+1);},[]);
  const mutation = useAccountingMutation('replenishment',uid,saved);
  useEffect(()=>{
    let active=true;
    setReport(null);setError('');setEdit(null);
    if (!canRead) return;
    const load=async()=>{
      const entries:Entry[]=[], warnings:Warning[]=[], transfers:Transfer[]=[];
      const seen=new Set<string>();
      let cursor:string|null=null, asOf='', page:Page;
      do {
        page=await commercialRequest<Page>('get_stock_replenishment',{...period,cursor,limit:20},undefined,uid);
        if (!active) return;
        if (asOf && asOf!==page.asOf) throw Error('Cambió el corte de lectura. Actualiza el reporte.');
        asOf=page.asOf;
        entries.push(...page.entries);warnings.push(...page.warnings);transfers.push(...page.transfers);
        cursor=page.nextCursor;
        if (cursor && seen.has(cursor)) throw Error('No se pudo completar la lectura del cierre.');
        if(cursor) seen.add(cursor);
      }while(cursor);
      const funds=summarizeReplenishment(page.opening,entries,warnings);
      const dispatches=internalDispatches(entries,warnings,period.from,period.to);
      setReport({...page,...period,entries,warnings,transfers,funds,dispatches});
    };
    void load().catch(e=>{if(active)setError(errorText(e));});
    return ()=>{active=false;};
  },[period,revision,canRead,uid]);
  if (!canRead) return <p role="alert">Necesitas acceso a reportes financieros.</p>;
  return <AccountingShell view="replenishment">
    <section className={styles.panel}><form className={styles.filters} onSubmit={event=>{
      event.preventDefault();setReport(null);setPeriod({...dates});
    }}><label>Desde<input type="date" name="from" value={dates.from} onChange={e=>setDates({...dates,from:e.target.value})} required/></label>
      <label>Hasta<input type="date" name="to" value={dates.to} onChange={e=>setDates({...dates,to:e.target.value})} required/></label>
      <button className={styles.primary}>Consultar cierre</button>
      <button type="button" onClick={()=>{
        const week=lastCompletedStockWeek();setDates(week);setReport(null);setPeriod(week);
      }}>Semana anterior</button></form>
      <p className={styles.hint}>El cierre del lunes cubre de lunes a domingo de la semana anterior, en horario de Aruba.</p>
    </section>
    {mutation.status}
    {error && <p className={styles.error} role="alert">{error}</p>}
    {!report&&!error&&<p role="status">Consultando el cierre…</p>}
    {report&&<>
      <section className={styles.panel}><h2>Cierre del {report.from} al {report.to}</h2>
        <SupplyDispatches dispatches={report.dispatches}/>
        <h3>Movimientos de todos los fondos</h3>
        <div className={styles.scroll}><table className={styles.table}><thead><tr><th>Fondo</th><th>Salidas netas del período</th><th>Cash para reposición</th><th>Transferido para el período</th></tr></thead>
          <tbody>{report.funds.map(f=><tr key={f.bucket}><th>{fundName[f.bucket]}</th><td>{money(f.periodPhysicalCents)}</td><td>{money(f.periodCashCents)}</td><td>{money(f.periodTransferredCents)}</td></tr>)}</tbody></table></div>
        {report.warnings.length>0&&<p className={styles.notice}>Los importes del período incluyen las partidas valorizadas. Hay partidas que requieren conciliación.</p>}
      </section>
      <section className={styles.panel}><h2>Transferencias pendientes al {report.to} · Acumulado</h2>
        {!report.opening&&<p className={styles.notice}>{report.configuredDate?'El período empieza antes de la apertura del '+report.configuredDate+'.':'Confirma la apertura para conocer qué queda por transferir.'}</p>}
        <div className={styles.scroll}><table className={styles.table}><thead><tr><th>Fondo</th><th>Ya transferido desde la apertura</th><th>Del Cash asignado</th><th>Adelanto de operaciones necesario</th><th>Total por transferir</th></tr></thead>
          <tbody>{report.funds.map(f=><tr key={f.bucket}><th>{fundName[f.bucket]}</th><td>{report.opening?money(f.transferredCents):'Por confirmar'}</td><td>{display(f.dueFromCashCents)}</td><td>{display(f.advanceNeededCents)}</td><td><strong>{display(f.netDueCents)}</strong></td></tr>)}</tbody></table></div>
        <p className={styles.hint}>El adelanto requiere saldo disponible en operaciones. Los apartados registrados descuentan el dinero ya transferido al fondo.</p>
        {report.funds.filter(f=>f.excessTransferredCents!==null && f.excessTransferredCents>0).map(f=><p key={f.bucket}>{fundName[f.bucket]} tiene {money(f.excessTransferredCents!)} ya transferidos por encima del objetivo.</p>)}
        <details><summary>Conciliación por artículo</summary>
          <p>La salida a una van cuenta al costo del despacho. Las unidades del mismo artículo dentro de esa van comparten su costo histórico. La entrega vinculada a la línea de factura identifica la parte que ya cubre el Cash. Una devolución reduce la salida al costo documentado.</p>
          <div className={styles.scroll}><table className={styles.table}><thead><tr><th>Fondo</th><th>Salidas acumuladas</th><th>Cash acumulado</th><th>Salidas cubiertas por Cash</th><th>Objetivo acumulado</th></tr></thead>
            <tbody>{report.funds.map(f=><tr key={f.bucket}><th>{fundName[f.bucket]}</th><td>{money(f.physicalCents)}</td><td>{money(f.cashCents)}</td><td>{display(f.coveredByCashCents)}</td><td>{display(f.targetCents)}</td></tr>)}</tbody></table></div>
          <div className={styles.scroll}><table className={styles.table}><thead><tr><th>Artículo</th><th>Origen</th><th>Referencia</th><th>Acumulado · Afl</th></tr></thead>
          <tbody>{report.entries.filter(e=>e.kind!=='bank').map(e=><tr key={e.key}><td>{e.itemId||'Artículo pendiente'}</td><td>{e.kind==='cash'?'Cobro':'Movimiento'}</td>
            <td>{[e.invoiceId,e.lineId,e.movementId,e.saleId,e.transferId,e.workOrderId,e.deliveryId].filter(Boolean).join(' / ')}</td><td>{money(e.amountCents)}</td></tr>)}</tbody></table></div>
        </details>
        {report.funds.map(f=>f.issues.map(msg=><p className={styles.notice} key={f.bucket+msg}>{fundName[f.bucket]} · {msg}</p>))}
        {report.warnings.map(w=><p key={w.id+w.reason+w.bucket} className={styles.notice}>{labels[w.reason]||'Revisar partida'} · {w.id}</p>)}
      </section>
      {canEdit&&(report.opening || !report.configuredDate)&&<OpeningForm opening={report.opening} from={report.from} locked={mutation.locked} save={mutation.save}/>}
      {canEdit&&report.opening&&<TransferForm key={edit?.id || 'new'} transfer={edit} to={report.to} opening={report.opening} locked={mutation.locked} save={mutation.save} cancel={()=>setEdit(null)}/>}
      <section className={styles.panel}><h2>Transferencias registradas para el período</h2>
        {report.transfers.length===0?<p>Sin transferencias registradas para este cierre.</p>:<div className={styles.scroll}><table className={styles.table}>
        <thead><tr><th>Fecha bancaria</th><th>Cierre</th><th>Fondo</th><th>Referencia</th><th>Importe</th><th>Estado</th>{canEdit&&<th>Revisión</th>}</tr></thead>
        <tbody>{report.transfers.map(t=><tr key={t.id}><td>{t.bankDate}</td><td>{t.coverageDate}</td><td>{fundName[t.bucket]}</td><td>{t.reference}</td><td>{money(t.amountCents)}</td>
          <td>{t.status==='void'?'Anulada':'Confirmada'} · v{t.version}</td>{canEdit&&<td>{t.status==='confirmed'&&<button disabled={mutation.locked} onClick={()=>setEdit(t)}>Corregir</button>}</td>}</tr>)}</tbody></table></div>}
      </section>
    </>}
  </AccountingShell>;
}
export function StockReplenishment() {
  const {principal}=useAuth();
  return <Workspace key={principal.userId+':'+principal.role} uid={principal.userId} canRead={['super_admin','finance','auditor'].includes(principal.role)} canEdit={['super_admin','finance'].includes(principal.role)}/>;
}
