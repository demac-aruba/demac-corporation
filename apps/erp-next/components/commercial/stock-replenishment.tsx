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
const labels: Record<string,string> = {movement_cost:'Check the transaction cost and fund',cash_policy:'Check the invoice allocation',unlinked_sku:'No corresponding physical item found'};
const display = (value:number|null)=>value===null?'To reconcile':money(value);

function SupplyDispatches({dispatches}:{dispatches:Dispatches}) {
  const {rows,vanCents,directCents,returnCents,netCents}=dispatches;
  return <>
    <h3>Internal supplies for the period</h3>
    <dl className={styles.totals}>
      <div><dt>Dispatched to vans</dt><dd>{display(vanCents)}</dd></div>
      <div><dt>Issued directly from warehouse</dt><dd>{display(directCents)}</dd></div>
      <div><dt>Returned to warehouse</dt><dd>{display(returnCents)}</dd></div>
      <div><dt>Net supplies issued</dt><dd>{display(netCents)}</dd></div>
    </dl>
    <p className={styles.hint}>Acid, tape and other internal supplies are valued at the cost recorded when issued. The Supplies fund already includes these amounts. Using supplies in a van does not count them again.</p>
    {netCents===null&&<p className={styles.notice}>Some costs need verification. The details include only transactions with known amounts.</p>}
    {rows.length>0&&<details><summary>Supply dispatches and returns</summary>
      <div className={styles.scroll}><table className={styles.table}>
        <thead><tr><th>Date</th><th>Item</th><th>Source</th><th>Destination</th><th className={styles.number}>Amount · Afl</th></tr></thead>
        <tbody>{rows.map(e=><tr key={e.key}><td>{e.date}</td><td>{e.itemId||'To reconcile'}</td>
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
        if (asOf && asOf!==page.asOf) throw Error('The cutoff changed. Refresh the report.');
        asOf=page.asOf;
        entries.push(...page.entries);warnings.push(...page.warnings);transfers.push(...page.transfers);
        cursor=page.nextCursor;
        if (cursor && seen.has(cursor)) throw Error('Could not load all closing data.');
        if(cursor) seen.add(cursor);
      }while(cursor);
      const funds=summarizeReplenishment(page.opening,entries,warnings);
      const dispatches=internalDispatches(entries,warnings,period.from,period.to);
      setReport({...page,...period,entries,warnings,transfers,funds,dispatches});
    };
    void load().catch(e=>{if(active)setError(errorText(e));});
    return ()=>{active=false;};
  },[period,revision,canRead,uid]);
  if (!canRead) return <p role="alert">You need access to financial reports.</p>;
  return <AccountingShell view="replenishment">
    <section className={styles.panel}><form className={styles.filters} onSubmit={event=>{
      event.preventDefault();setReport(null);setPeriod({...dates});
    }}><label>From<input type="date" name="from" value={dates.from} onChange={e=>setDates({...dates,from:e.target.value})} required/></label>
      <label>To<input type="date" name="to" value={dates.to} onChange={e=>setDates({...dates,to:e.target.value})} required/></label>
      <button className={styles.primary}>View Closing Report</button>
      <button type="button" onClick={()=>{
        const week=lastCompletedStockWeek();setDates(week);setReport(null);setPeriod(week);
      }}>Previous Week</button></form>
      <p className={styles.hint}>The Monday closing report covers the previous Monday through Sunday in Aruba time.</p>
    </section>
    {mutation.status}
    {error && <p className={styles.error} role="alert">{error}</p>}
    {!report&&!error&&<p role="status">Loading closing report…</p>}
    {report&&<>
      <section className={styles.panel}><h2>Closing report for {report.from} to {report.to}</h2>
        <SupplyDispatches dispatches={report.dispatches}/>
        <h3>Activity across all funds</h3>
        <div className={styles.scroll}><table className={styles.table}><thead><tr><th>Fund</th><th>Net stock issued this period</th><th>Cash for replenishment</th><th>Transferred for this period</th></tr></thead>
          <tbody>{report.funds.map(f=><tr key={f.bucket}><th>{fundName[f.bucket]}</th><td>{money(f.periodPhysicalCents)}</td><td>{money(f.periodCashCents)}</td><td>{money(f.periodTransferredCents)}</td></tr>)}</tbody></table></div>
        {report.warnings.length>0&&<p className={styles.notice}>Period totals include items with known values. Some items require reconciliation.</p>}
      </section>
      <section className={styles.panel}><h2>Transfers due as of {report.to} · Cumulative</h2>
        {!report.opening&&<p className={styles.notice}>{report.configuredDate?'The period starts before the opening date of '+report.configuredDate+'.':'Confirm opening balances to see how much remains to transfer.'}</p>}
        <div className={styles.scroll}><table className={styles.table}><thead><tr><th>Fund</th><th>Transferred since opening</th><th>From allocated cash</th><th>Advance needed from Operations</th><th>Total to transfer</th></tr></thead>
          <tbody>{report.funds.map(f=><tr key={f.bucket}><th>{fundName[f.bucket]}</th><td>{report.opening?money(f.transferredCents):'Pending confirmation'}</td><td>{display(f.dueFromCashCents)}</td><td>{display(f.advanceNeededCents)}</td><td><strong>{display(f.netDueCents)}</strong></td></tr>)}</tbody></table></div>
        <p className={styles.hint}>Operations must have sufficient funds for the advance. The amount due accounts for transfers already recorded.</p>
        {report.funds.filter(f=>f.excessTransferredCents!==null && f.excessTransferredCents>0).map(f=><p key={f.bucket}>{fundName[f.bucket]} has {money(f.excessTransferredCents!)} in transfers above target.</p>)}
        <details><summary>Reconciliation by item</summary>
          <p>A van dispatch uses the cost at the time of dispatch. Units of the same item in that van share their historical cost. The delivery linked to the invoice line identifies the amount already covered by cash. Returns reduce stock issued at the documented cost.</p>
          <div className={styles.scroll}><table className={styles.table}><thead><tr><th>Fund</th><th>Total stock issued</th><th>Cumulative cash</th><th>Stock covered by cash</th><th>Cumulative target</th></tr></thead>
            <tbody>{report.funds.map(f=><tr key={f.bucket}><th>{fundName[f.bucket]}</th><td>{money(f.physicalCents)}</td><td>{money(f.cashCents)}</td><td>{display(f.coveredByCashCents)}</td><td>{display(f.targetCents)}</td></tr>)}</tbody></table></div>
          <div className={styles.scroll}><table className={styles.table}><thead><tr><th>Item</th><th>Source</th><th>Reference</th><th>Cumulative · Afl</th></tr></thead>
          <tbody>{report.entries.filter(e=>e.kind!=='bank').map(e=><tr key={e.key}><td>{e.itemId||'Pending item'}</td><td>{e.kind==='cash'?'Payment':'Transaction'}</td>
            <td>{[e.invoiceId,e.lineId,e.movementId,e.saleId,e.transferId,e.workOrderId,e.deliveryId].filter(Boolean).join(' / ')}</td><td>{money(e.amountCents)}</td></tr>)}</tbody></table></div>
        </details>
        {report.funds.map(f=>f.issues.map(msg=><p className={styles.notice} key={f.bucket+msg}>{fundName[f.bucket]} · {msg}</p>))}
        {report.warnings.map(w=><p key={w.id+w.reason+w.bucket} className={styles.notice}>{labels[w.reason]||'Review entry'} · {w.id}</p>)}
      </section>
      {canEdit&&(report.opening || !report.configuredDate)&&<OpeningForm opening={report.opening} from={report.from} locked={mutation.locked} save={mutation.save}/>}
      {canEdit&&report.opening&&<TransferForm key={edit?.id || 'new'} transfer={edit} to={report.to} opening={report.opening} locked={mutation.locked} save={mutation.save} cancel={()=>setEdit(null)}/>}
      <section className={styles.panel}><h2>Transfers recorded for this period</h2>
        {report.transfers.length===0?<p>No transfers recorded for this closing period.</p>:<div className={styles.scroll}><table className={styles.table}>
        <thead><tr><th>Bank date</th><th>Closing date</th><th>Fund</th><th>Reference</th><th>Amount</th><th>Status</th>{canEdit&&<th>Review</th>}</tr></thead>
        <tbody>{report.transfers.map(t=><tr key={t.id}><td>{t.bankDate}</td><td>{t.coverageDate}</td><td>{fundName[t.bucket]}</td><td>{t.reference}</td><td>{money(t.amountCents)}</td>
          <td>{t.status==='void'?'Voided':'Confirmed'} · v{t.version}</td>{canEdit&&<td>{t.status==='confirmed'&&<button disabled={mutation.locked} onClick={()=>setEdit(t)}>Correct</button>}</td>}</tr>)}</tbody></table></div>}
      </section>
    </>}
  </AccountingShell>;
}
export function StockReplenishment() {
  const {principal}=useAuth();
  return <Workspace key={principal.userId+':'+principal.role} uid={principal.userId} canRead={['super_admin','finance','auditor'].includes(principal.role)} canEdit={['super_admin','finance'].includes(principal.role)}/>;
}
