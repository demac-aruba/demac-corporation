'use client';

import { useState, type FormEvent } from 'react';
import { arubaDateKey } from '@/lib/aruba-date';
import { decimalCents, parseAmount } from './accounting-model';
import { stockFunds, type Bucket, type Opening, type Transfer, type Balance, type Position } from '../../../../functions/commercialReplenishmentSummary.js';
import styles from './accounting.module.css';

export const fundName = {equipment:'Equipment',materials:'Materials',consumables:'Supplies'};
type Action = {save:(action:string,data:object)=>void; locked:boolean};
const readText = (data:FormData, key:string) => String(data.get(key) ?? '').trim();
function amount(data:FormData, key:string) {
  const str = readText(data,key);
  if (/^0+(?:[.,]0{1,2})?$/.test(str)) return 0;
  const value = parseAmount(str);
  if (value == null) throw Error('Enter the amount in florins with up to two decimal places.');
  return value;
}
function AmountInput({name,value=0,label}:{name:string;value?:number;label:string}) {
  return <input aria-label={label} name={name} required inputMode="decimal" defaultValue={decimalCents(value)} />;
}

export function OpeningForm({opening,from,save,locked}:{opening:Opening|null;from:string}&Action) {
  const [positions,setPositions] = useState(()=>(opening?.positions || []).map((p,i)=>({...p,key:String(i)})));
  const [error,setError] = useState('');
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      const data = new FormData(event.currentTarget);
      const buckets = {} as Record<Bucket,Balance>;
      for(const k of stockFunds) buckets[k] = {physicalCents:amount(data,k+'-physical'),cashCents:amount(data,k+'-cash'),
        transferredCents:amount(data,k+'-transferred'), transferredFromCashCents:readText(data,k+'-source')?amount(data,k+'-source'):null};
      const details:Position[] = positions.map(({key})=>({bucket:readText(data,key+'-bucket') as Bucket,
        itemKind:readText(data,key+'-kind') as Position['itemKind'],itemId:readText(data,key+'-id'),
        physicalCents:amount(data,key+'-physical'),cashCents:amount(data,key+'-cash'),
        invoiceId:readText(data,key+'-invoice'),lineId:readText(data,key+'-line'),deliveryId:readText(data,key+'-delivery')}));
      setError('');
      save('save_replenishment_opening',{date:opening?.date || readText(data,'date'),expectedVersion:opening?.version || 0,
        reason:readText(data,'reason'),buckets,positions:details});
    } catch(e) { setError((e as Error).message); }
  }
  return <details className={styles.panel} open={opening ? undefined : true}>
    <summary><strong>{opening?'Review Opening Fund Balances':'Set Opening Fund Balances'}</strong></summary>
    <p>Enter cumulative balances through the day before tracking begins. Include previous transfers to cover stock issued and payments collected. If all balances start at zero, confirm the zero amounts.</p>
    <form onSubmit={submit}><fieldset disabled={locked}>
      <label>First day of tracking<input type="date" name="date" required max={arubaDateKey()} readOnly={!!opening} defaultValue={opening?.date || from}/></label>
      <div className={styles.scroll}><table className={styles.table}><thead><tr><th>Fund</th><th>Previous stock issued · Afl</th><th>Allocated cash · Afl</th><th>Transferred · Afl</th><th>From allocated cash · Afl</th></tr></thead>
      <tbody>{stockFunds.map(k=><tr key={k}><th>{fundName[k]}</th><td><AmountInput name={k+'-physical'} label={'Stock issued for '+fundName[k]} value={opening?.buckets[k].physicalCents}/></td>
        <td><AmountInput name={k+'-cash'} label={'Cash for '+fundName[k]} value={opening?.buckets[k].cashCents}/></td>
        <td><AmountInput name={k+'-transferred'} label={'Transferred to '+fundName[k]} value={opening?.buckets[k].transferredCents}/></td><td><input name={k+'-source'} aria-label={'From payments for '+fundName[k]} inputMode="decimal"
          defaultValue={opening?.buckets[k].transferredFromCashCents!=null?decimalCents(opening.buckets[k].transferredFromCashCents):''} placeholder="Pending"/></td></tr>)}</tbody></table></div>
      <h3>Balances by item</h3>
      <p className={styles.hint}>Specify the inventory item for each opening stock and cash amount so the fund can be reconciled. For items already delivered, include the invoice, invoice line and delivery transaction from before the opening date.</p>
      {positions.map(p=><div key={p.key} className={styles.fields}>
        <label>Fund<select defaultValue={p.bucket} name={p.key+'-bucket'}>{stockFunds.map(k=><option key={k} value={k}>{fundName[k]}</option>)}</select></label>
        <label>Source<select defaultValue={p.itemKind} name={p.key+'-kind'}><option value="product">Sales catalog</option><option value="material">Internal material</option></select></label>
        <label>Inventory ID<input required name={p.key+'-id'} defaultValue={p.itemId}/></label>
        <label>Stock issued · Afl<AmountInput name={p.key+'-physical'} label="Stock issued for item" value={p.physicalCents}/></label>
        <label>Cash · Afl<AmountInput name={p.key+'-cash'} label="Cash for item" value={p.cashCents}/></label>
        <label>Invoice for initial delivery<input name={p.key+'-invoice'} defaultValue={p.invoiceId}/></label>
        <label>Invoice line<input name={p.key+'-line'} defaultValue={p.lineId}/></label>
        <label>Delivery transaction<input name={p.key+'-delivery'} defaultValue={p.deliveryId}/></label>
        <button type="button" onClick={()=>setPositions(prev=>prev.filter(x=>x.key!==p.key))}>Remove</button>
      </div>)}
      <button type="button" onClick={()=>setPositions(prev=>[...prev,{key:crypto.randomUUID(),bucket:'equipment',itemKind:'product',itemId:'',physicalCents:0,cashCents:0}])}>Add Opening Item</button>
      <label>Reason and supporting details for balances<input name="reason" required maxLength={500}/></label>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <button className={styles.primary}>Save Opening Balances</button>
    </fieldset></form>
  </details>;
}

export function TransferForm({transfer,to,opening,locked,save,cancel}:{transfer:Transfer|null;to:string;opening:Opening;cancel:()=>void}&Action) {
  const [error,setError]=useState('');
  const today=arubaDateKey();
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data=new FormData(event.currentTarget);
    const payload={bucket:transfer?.bucket || readText(data,'bucket'),reference:transfer?.reference || readText(data,'reference'),
      expectedVersion:transfer?.version || 0,reason:readText(data,'reason')};
    if (transfer && (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value')==='void') {
      save('void_replenishment_transfer',payload);
      return;
    }
    try {
      const value=amount(data,'amount');
      if (!value) throw Error('The amount must be greater than zero.');
      setError('');
      save('save_replenishment_transfer',{...payload,bankDate:readText(data,'bankDate'),coverageDate:readText(data,'coverageDate'),amountCents:value,fromCashCents:readText(data,'source')?amount(data,'source'):null});
    } catch(e) {setError((e as Error).message);}
  }
  return <section className={styles.panel}><h2>{transfer?'Correct Transfer':'Record Completed Transfer'}</h2>
    <p className={styles.hint}>Copy the bank reference. Select the closing date for the period covered, even if the bank processes the transfer the following Monday. Enter the amount funded by allocated payments. The rest is an advance from Operations.</p>
    <form onSubmit={submit}><fieldset disabled={locked}><div className={styles.fields}>
      <label>Fund<select name="bucket" defaultValue={transfer?.bucket || 'equipment'} disabled={!!transfer}>{stockFunds.map(k=><option key={k} value={k}>{fundName[k]}</option>)}</select></label>
      <label>Bank date<input type="date" name="bankDate" required min={opening.date} max={today} defaultValue={transfer?.bankDate || today}/></label>
      <label>Closing date covered<input type="date" name="coverageDate" required min={opening.date} max={today} defaultValue={transfer?.coverageDate || (to<today?to:today)}/></label>
      <label>Amount · Afl<input name="amount" required inputMode="decimal" defaultValue={transfer?decimalCents(transfer.amountCents):''}/></label>
      <label>From payments · Afl<input name="source" inputMode="decimal" defaultValue={transfer?.fromCashCents!=null?decimalCents(transfer.fromCashCents):''} placeholder="Pending"/></label>
      <label>Bank reference<input name="reference" required maxLength={140} readOnly={!!transfer} defaultValue={transfer?.reference}/></label>
      <label>{transfer?'Reason for correction':'Description or supporting details'}<input name="reason" required maxLength={500}/></label>
    </div>{error&&<p role="alert" className={styles.error}>{error}</p>}
    <div className={styles.actions}><button className={styles.primary}>{transfer?'Save Correction':'Record Transfer'}</button>
    {transfer&&<><button className={styles.danger} type="submit" value="void">Void with This Reason</button><button type="button" onClick={cancel}>Cancel</button></>}</div>
    </fieldset></form>
  </section>;
}
