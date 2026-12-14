'use client';

import { useState } from 'react';
import Link from 'next/link';
import { commercialRequest } from '@/lib/commercial-workspace';
import { summarizeReplenishment, type Entry, type Opening, type Warning, type Fund } from '../../../../functions/commercialReplenishmentSummary.js';
import { money, parseAmount } from './accounting-model';
import { cashCoverage, destinations, reserveKeys, type DistributionReport } from './cash-distribution-model';
import styles from './accounting.module.css';

type Page = { asOf:string; nextCursor:string|null; opening:Opening|null; entries:Entry[]; warnings:Warning[] };
type Coverage = ReturnType<typeof cashCoverage>;

async function loadFunds(report:DistributionReport, uid:string) {
  let cursor = report.replenishmentCursor;
  if (!cursor) throw Error('Vuelve a generar el reporte para obtener el corte de reposición.');
  const entries:Entry[] = [], warnings:Warning[] = [];
  const seen = new Set<string>();
  while (cursor) {
    if (seen.has(cursor)) throw Error('Hay una página repetida en el cierre de reposición.');
    seen.add(cursor);
    const page:Page = await commercialRequest('get_stock_replenishment',
      {from:report.from,to:report.to,cursor,limit:20},undefined,uid);
    if (!page.asOf || page.asOf !== report.asOf) throw Error('Cambió el corte. Vuelve a generar el reporte.');
    if (!page.opening) throw Error('Confirma la apertura de los fondos en Reposición.');
    entries.push(...page.entries);
    warnings.push(...page.warnings);
    if (page.nextCursor === null) return summarizeReplenishment(page.opening,entries,warnings);
    if (typeof page.nextCursor !== 'string') throw Error('Página de reposición incompleta. Vuelve a generar el reporte.');
    cursor = page.nextCursor;
  }
  throw Error('Faltan movimientos para completar el cierre.');
}

function statementAmount(text:string) {
  if (/^0(?:[.,]0{1,2})?$/.test(text.trim())) return 0;
  const result = parseAmount(text);
  if (result === null) throw Error('Indica el saldo disponible y los tres importes ya transferidos. Usa 0 si corresponde.');
  return result;
}

function Result({plan, funds}:{plan:Coverage;funds:Fund[]}) {
  return <section className={styles.distributionBody} aria-live="polite">
    <h3>Disponibilidad para el cierre</h3>
    <dl className={styles.totals}>
      <div><dt>Saldo libre confirmado</dt><dd>{money(plan.available)}</dd></div>
      <div><dt>Impuestos y reposición pendientes</dt><dd>{money(plan.required)}</dd></div>
      <div><dt>Total pendiente</dt><dd>{money(plan.total)}</dd></div>
      <div><dt>{plan.gap ? 'Faltante' : 'Queda disponible'}</dt><dd>{money(plan.gap || plan.remainder)}</dd></div>
    </dl>
    {plan.protectedGap > 0
      ? <p className={styles.error} role="alert">Faltan {money(plan.protectedGap)} para cubrir impuestos y reposición. Revisa el financiamiento antes de apartar marketing o ganancia.</p>
      : plan.gap > 0
        ? <p className={styles.notice}>Alcanza para impuestos y reposición. Quedan {money(plan.available-plan.required)} para marketing y ganancia. Faltan {money(plan.gap)} para cubrir ambos.</p>
        : <p className={styles.ok}>El saldo indicado cubre los importes pendientes de este cálculo.</p>}
    <div className={styles.scroll}><table className={styles.table}>
      <thead><tr><th>Destino</th><th className={styles.number}>Objetivo</th><th className={styles.number}>Transferido</th><th className={styles.number}>Pendiente</th></tr></thead>
      <tbody>
        {plan.rows.map(r=><tr key={r.key}><th scope="row">{destinations[r.key]} · período</th>
          <td className={styles.number}>{money(r.target)}</td><td className={styles.number}>{money(r.paid)}</td><td className={styles.number}>{money(r.due)}</td></tr>)}
        {funds.map(f=><tr key={f.bucket}><th scope="row">{destinations[f.bucket]} · acumulado</th>
          <td className={styles.number}>{money(f.targetCents!)}</td><td className={styles.number}>{money(f.transferredCents)}</td><td className={styles.number}>{money(f.netDueCents!)}</td></tr>)}
      </tbody>
    </table></div>
    {plan.advance > 0 && <p className={styles.notice}>La reposición ya incluye {money(plan.advance)} que requieren un adelanto autorizado de Operaciones.</p>}
    {plan.rows.filter(r=>r.excess>0).map(r=><p key={r.key}>{destinations[r.key]} · saldo de {money(r.excess)} por conciliar con los apartados anteriores.</p>)}
    {funds.filter(f=>f.excessTransferredCents).map(f=><p key={f.bucket}>{destinations[f.bucket]} · revisa {money(f.excessTransferredCents!)} por encima del objetivo.</p>)}
    <p className={styles.hint}>Simulación con el saldo y los apartados declarados. Incluye anticipos aplicados al emitir la factura. La reposición se cuenta una vez desde la apertura. Los excedentes quedan en su fondo.</p>
  </section>;
}

export function CashCoverage({report,uid}:{report:DistributionReport;uid:string}) {
  const [inputs,setInputs] = useState({available:'',tax:'',marketing:'',profit:''});
  const [result,setResult] = useState<{plan:Coverage;funds:Fund[]} | null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const totals=report.totals;
  async function simulate() {
    setResult(null);setError('');setBusy(true);
    try {
      const available=statementAmount(inputs.available);
      const paid={tax:statementAmount(inputs.tax),marketing:statementAmount(inputs.marketing),profit:statementAmount(inputs.profit)};
      const funds=await loadFunds(report,uid);
      setResult({plan:cashCoverage(totals,funds,available,paid),funds});
    } catch(e) {
      setError(e instanceof Error ? e.message : 'Revisa el cierre de reposición.');
    } finally {setBusy(false);}
  }
  return <>
    <form data-interactive="" onSubmit={event=>{event.preventDefault();void simulate();}}>
      <fieldset disabled={busy}>
        <h3>Comprobar efectivo disponible</h3>
        <p className={styles.hint}>Usa el saldo bancario libre después de compromisos y devoluciones. Indica lo ya transferido para este período, incluidos anticipos aplicados. La reposición se consulta automáticamente al mismo corte.</p>
        {totals.missing || totals.unappliedCash
          ? <p className={styles.notice}>Hay movimientos sin clasificar o sin factura. Concilia el detalle antes de calcular los fondos.</p>
          : <>
            <div className={styles.fields}>
              {(['available',...reserveKeys] as const).map(k=><label key={k}>
                {{available:'Saldo libre',tax:'Impuestos transferidos',marketing:'Marketing transferido',profit:'Ganancia transferida'}[k]} · Afl
                <input inputMode="decimal" required placeholder="0,00" value={inputs[k]} onChange={e=>{
                  setInputs({...inputs,[k]:e.target.value});setResult(null);setError('');
                }}/>
              </label>)}
            </div>
            <div className={styles.actions}>
              <Link href="/expenses/bank-reconciliation/">Conciliar banco</Link>
              <button className={styles.primary}>{busy?'Consultando reposición…':'Comprobar cobertura'}</button>
            </div>
          </>}
      </fieldset>
      {error && <p role="alert" className={styles.error}>{error} <Link href="/expenses/stock-replenishment/">Revisar reposición</Link></p>}
    </form>
    {result && <Result {...result}/>}
  </>;
}
