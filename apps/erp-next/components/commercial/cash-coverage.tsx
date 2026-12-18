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
  if (!cursor) throw Error('Generate the report again to load stock replenishment for the same cutoff.');
  const entries:Entry[] = [], warnings:Warning[] = [];
  const seen = new Set<string>();
  while (cursor) {
    if (seen.has(cursor)) throw Error('The stock replenishment report returned a duplicate page.');
    seen.add(cursor);
    const page:Page = await commercialRequest('get_stock_replenishment',
      {from:report.from,to:report.to,cursor,limit:20},undefined,uid);
    if (!page.asOf || page.asOf !== report.asOf) throw Error('The cutoff changed. Generate the report again.');
    if (!page.opening) throw Error('Confirm the opening fund balances in Stock Replenishment.');
    entries.push(...page.entries);
    warnings.push(...page.warnings);
    if (page.nextCursor === null) return summarizeReplenishment(page.opening,entries,warnings);
    if (typeof page.nextCursor !== 'string') throw Error('The stock replenishment data is incomplete. Generate the report again.');
    cursor = page.nextCursor;
  }
  throw Error('Transactions are missing from the closing report.');
}

function statementAmount(text:string) {
  if (/^0(?:[.,]0{1,2})?$/.test(text.trim())) return 0;
  const result = parseAmount(text);
  if (result === null) throw Error('Enter the available balance and all three amounts already transferred. Enter 0 where applicable.');
  return result;
}

function Result({plan, funds}:{plan:Coverage;funds:Fund[]}) {
  return <section className={styles.distributionBody} aria-live="polite">
    <h3>Cash available at close</h3>
    <dl className={styles.totals}>
      <div><dt>Confirmed available balance</dt><dd>{money(plan.available)}</dd></div>
      <div><dt>Taxes and replenishment due</dt><dd>{money(plan.required)}</dd></div>
      <div><dt>Total due</dt><dd>{money(plan.total)}</dd></div>
      <div><dt>{plan.gap ? 'Shortfall' : 'Remaining balance'}</dt><dd>{money(plan.gap || plan.remainder)}</dd></div>
    </dl>
    {plan.protectedGap > 0
      ? <p className={styles.error} role="alert">You need another {money(plan.protectedGap)} to cover taxes and replenishment. Review funding before setting aside money for marketing or profit.</p>
      : plan.gap > 0
        ? <p className={styles.notice}>The balance covers taxes and replenishment, leaving {money(plan.available-plan.required)} for marketing and profit. You need another {money(plan.gap)} to cover both.</p>
        : <p className={styles.ok}>The available balance covers all outstanding amounts in this calculation.</p>}
    <div className={styles.scroll}><table className={styles.table}>
      <thead><tr><th>Destination</th><th className={styles.number}>Target</th><th className={styles.number}>Transferred</th><th className={styles.number}>Pending</th></tr></thead>
      <tbody>
        {plan.rows.map(r=><tr key={r.key}><th scope="row">{destinations[r.key]} · period</th>
          <td className={styles.number}>{money(r.target)}</td><td className={styles.number}>{money(r.paid)}</td><td className={styles.number}>{money(r.due)}</td></tr>)}
        {funds.map(f=><tr key={f.bucket}><th scope="row">{destinations[f.bucket]} · cumulative</th>
          <td className={styles.number}>{money(f.targetCents!)}</td><td className={styles.number}>{money(f.transferredCents)}</td><td className={styles.number}>{money(f.netDueCents!)}</td></tr>)}
      </tbody>
    </table></div>
    {plan.advance > 0 && <p className={styles.notice}>Replenishment already includes {money(plan.advance)} that requires an authorized advance from Operations.</p>}
    {plan.rows.filter(r=>r.excess>0).map(r=><p key={r.key}>{destinations[r.key]} · balance of {money(r.excess)} to reconcile with previous reserves.</p>)}
    {funds.filter(f=>f.excessTransferredCents).map(f=><p key={f.bucket}>{destinations[f.bucket]} · review {money(f.excessTransferredCents!)} above target.</p>)}
    <p className={styles.hint}>This calculation uses the balance and transfers you entered. It includes deposits applied when invoices were issued. Replenishment counts once from the opening date. Excess amounts remain in their respective funds.</p>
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
      setError(e instanceof Error ? e.message : 'Review the stock replenishment report.');
    } finally {setBusy(false);}
  }
  return <>
    <form data-interactive="" onSubmit={event=>{event.preventDefault();void simulate();}}>
      <fieldset disabled={busy}>
        <h3>Check Available Cash</h3>
        <p className={styles.hint}>Use your bank balance after commitments and refunds. Enter amounts already transferred for this period, including applied deposits. The calculation retrieves stock replenishment data for the same cutoff.</p>
        {totals.missing || totals.unappliedCash
          ? <p className={styles.notice}>Some transactions have no classification or invoice. Reconcile them before calculating the funds.</p>
          : <>
            <div className={styles.fields}>
              {(['available',...reserveKeys] as const).map(k=><label key={k}>
                {{available:'Available balance',tax:'Taxes transferred',marketing:'Marketing transferred',profit:'Profit transferred'}[k]} · Afl
                <input inputMode="decimal" required placeholder="0.00" value={inputs[k]} onChange={e=>{
                  setInputs({...inputs,[k]:e.target.value});setResult(null);setError('');
                }}/>
              </label>)}
            </div>
            <div className={styles.actions}>
              <Link href="/expenses/bank-reconciliation/">Bank Reconciliation</Link>
              <button className={styles.primary}>{busy?'Loading stock replenishment…':'Check Coverage'}</button>
            </div>
          </>}
      </fieldset>
      {error && <p role="alert" className={styles.error}>{error} <Link href="/expenses/stock-replenishment/">Review Stock Replenishment</Link></p>}
    </form>
    {result && <Result {...result}/>}
  </>;
}
