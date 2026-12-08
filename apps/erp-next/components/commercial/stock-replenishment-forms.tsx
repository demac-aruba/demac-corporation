'use client';

import { useState, type FormEvent } from 'react';
import { arubaDateKey } from '@/lib/aruba-date';
import { decimalCents, parseAmount } from './accounting-model';
import { stockFunds, type Bucket, type Opening, type Transfer, type Balance, type Position } from '../../../../functions/commercialReplenishmentSummary.js';
import styles from './accounting.module.css';

export const fundName = {equipment:'Equipos',materials:'Materiales',consumables:'Insumos'};
type Action = {save:(action:string,data:object)=>void; locked:boolean};
const readText = (data:FormData, key:string) => String(data.get(key) ?? '').trim();
function amount(data:FormData, key:string) {
  const str = readText(data,key);
  if (/^0+(?:[.,]0{1,2})?$/.test(str)) return 0;
  const value = parseAmount(str);
  if (value == null) throw Error('Indica el importe en florines con hasta dos decimales.');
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
    <summary><strong>{opening?'Revisar la apertura de fondos':'Configurar la apertura de fondos'}</strong></summary>
    <p>Indica los acumulados al día anterior al inicio del control. Incluye los apartados ya efectuados para cubrir esas salidas y esos cobros. Si comienzas desde cero, confirma los ceros.</p>
    <form onSubmit={submit}><fieldset disabled={locked}>
      <label>Primer día del control<input type="date" name="date" required max={arubaDateKey()} readOnly={!!opening} defaultValue={opening?.date || from}/></label>
      <div className={styles.scroll}><table className={styles.table}><thead><tr><th>Fondo</th><th>Salidas anteriores · Afl</th><th>Cash asignado · Afl</th><th>Transferido · Afl</th><th>De ese total, desde Cash · Afl</th></tr></thead>
      <tbody>{stockFunds.map(k=><tr key={k}><th>{fundName[k]}</th><td><AmountInput name={k+'-physical'} label={'Salidas de '+fundName[k]} value={opening?.buckets[k].physicalCents}/></td>
        <td><AmountInput name={k+'-cash'} label={'Cash de '+fundName[k]} value={opening?.buckets[k].cashCents}/></td>
        <td><AmountInput name={k+'-transferred'} label={'Transferido a '+fundName[k]} value={opening?.buckets[k].transferredCents}/></td><td><input name={k+'-source'} aria-label={'De cobros para '+fundName[k]} inputMode="decimal"
          defaultValue={opening?.buckets[k].transferredFromCashCents!=null?decimalCents(opening.buckets[k].transferredFromCashCents):''} placeholder="Pendiente"/></td></tr>)}</tbody></table></div>
      <h3>Detalle del saldo por artículo</h3>
      <p className={styles.hint}>Los importes iniciales de salidas y Cash requieren su identidad de inventario para conciliar el fondo. Si el artículo ya se entregó, identifica también la factura, su línea y el movimiento anterior a la apertura.</p>
      {positions.map(p=><div key={p.key} className={styles.fields}>
        <label>Fondo<select defaultValue={p.bucket} name={p.key+'-bucket'}>{stockFunds.map(k=><option key={k} value={k}>{fundName[k]}</option>)}</select></label>
        <label>Registro<select defaultValue={p.itemKind} name={p.key+'-kind'}><option value="product">Catálogo de venta</option><option value="material">Material interno</option></select></label>
        <label>ID de inventario<input required name={p.key+'-id'} defaultValue={p.itemId}/></label>
        <label>Salidas · Afl<AmountInput name={p.key+'-physical'} label="Salidas del artículo" value={p.physicalCents}/></label>
        <label>Cash · Afl<AmountInput name={p.key+'-cash'} label="Cash del artículo" value={p.cashCents}/></label>
        <label>Factura de la entrega inicial<input name={p.key+'-invoice'} defaultValue={p.invoiceId}/></label>
        <label>Línea facturada<input name={p.key+'-line'} defaultValue={p.lineId}/></label>
        <label>Movimiento de entrega<input name={p.key+'-delivery'} defaultValue={p.deliveryId}/></label>
        <button type="button" onClick={()=>setPositions(prev=>prev.filter(x=>x.key!==p.key))}>Quitar</button>
      </div>)}
      <button type="button" onClick={()=>setPositions(prev=>[...prev,{key:crypto.randomUUID(),bucket:'equipment',itemKind:'product',itemId:'',physicalCents:0,cashCents:0}])}>Añadir artículo inicial</button>
      <label>Motivo y respaldo de los saldos<input name="reason" required maxLength={500}/></label>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <button className={styles.primary}>Guardar apertura</button>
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
      if (!value) throw Error('El importe debe ser mayor que cero.');
      setError('');
      save('save_replenishment_transfer',{...payload,bankDate:readText(data,'bankDate'),coverageDate:readText(data,'coverageDate'),amountCents:value,fromCashCents:readText(data,'source')?amount(data,'source'):null});
    } catch(e) {setError((e as Error).message);}
  }
  return <section className={styles.panel}><h2>{transfer?'Corregir transferencia':'Registrar transferencia efectuada'}</h2>
    <p className={styles.hint}>Copia la referencia del banco. El cierre indica a qué período corresponde el apartado, aunque el banco lo procese el lunes siguiente. Indica cuánto salió de cobros asignados. El resto corresponde a un adelanto de operaciones.</p>
    <form onSubmit={submit}><fieldset disabled={locked}><div className={styles.fields}>
      <label>Fondo<select name="bucket" defaultValue={transfer?.bucket || 'equipment'} disabled={!!transfer}>{stockFunds.map(k=><option key={k} value={k}>{fundName[k]}</option>)}</select></label>
      <label>Fecha bancaria<input type="date" name="bankDate" required min={opening.date} max={today} defaultValue={transfer?.bankDate || today}/></label>
      <label>Cierre que cubre<input type="date" name="coverageDate" required min={opening.date} max={today} defaultValue={transfer?.coverageDate || (to<today?to:today)}/></label>
      <label>Importe · Afl<input name="amount" required inputMode="decimal" defaultValue={transfer?decimalCents(transfer.amountCents):''}/></label>
      <label>De ese importe, desde cobros · Afl<input name="source" inputMode="decimal" defaultValue={transfer?.fromCashCents!=null?decimalCents(transfer.fromCashCents):''} placeholder="Pendiente"/></label>
      <label>Referencia bancaria<input name="reference" required maxLength={140} readOnly={!!transfer} defaultValue={transfer?.reference}/></label>
      <label>{transfer?'Motivo de la corrección':'Concepto o respaldo'}<input name="reason" required maxLength={500}/></label>
    </div>{error&&<p role="alert" className={styles.error}>{error}</p>}
    <div className={styles.actions}><button className={styles.primary}>{transfer?'Guardar corrección':'Registrar transferencia'}</button>
    {transfer&&<><button className={styles.danger} type="submit" value="void">Anular con este motivo</button><button type="button" onClick={cancel}>Cancelar</button></>}</div>
    </fieldset></form>
  </section>;
}
