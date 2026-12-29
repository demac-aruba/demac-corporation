'use client';

import { useErpDecision } from '../use-erp-decision';
import { useRef, useState, type FormEvent } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { commercialRequest } from '@/lib/commercial-workspace';
import { lastCompletedStockWeek } from '../../../../functions/commercialReplenishmentSummary.js';
import { money } from './accounting-model';
import { AccountingShell, errorText } from './accounting-shell';
import {
  combineCustomerPayments, exportReconciliation, importStatement, reconciliation, signedCents, verifyBankPage,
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
const label: Record<Candidate['kind'],string> = { receipt: 'Payment', refund: 'Refund', transfer: 'Stock Replenishment', expense: 'Supplier Bill' };
const funds: Record<string,string> = { equipment: 'Equipment', materials: 'Materials', consumables: 'Supplies' };
const methods: Record<string,string> = { transfer:'Bank transfer', pos:'POS', cash:'Cash', suave:'SUAVE' };
function itemName(item: Candidate) {
  return [label[item.kind], Object.hasOwn(methods, item.method) ? methods[item.method] : item.method,
    item.kind === 'transfer' ? funds[item.number] : item.number].filter(Boolean).join(' · ');
}

async function readEntries(period: Period, uid: string, active: () => boolean) {
  const erp: Candidate[] = [], seen = new Set<string>();
  let cursor: string | null = null, asOf = '';
  do {
    const page: BankPage = await commercialRequest<BankPage>('get_bank_reconciliation', { ...period, cursor, limit: 100 }, undefined, uid);
    if (!active()) throw Error('The request was canceled.');
    verifyBankPage(page, asOf, seen);
    asOf = page.asOf;
    erp.push(...page.entries);
    if (erp.length > 5000) throw Error('Split the date range into periods of up to 5,000 ERP transactions each.');
    cursor = page.nextCursor;
    if (cursor) seen.add(cursor);
  } while (cursor);
  const combined = combineCustomerPayments(erp);
  combined.sort((a,b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  return {erp:combined, asOf};
}

function usePage<T>(rows: T[], scope: string) {
  const [index, setIndex] = useState(0);
  const count = Math.ceil(rows.length / 40);
  const current = Math.max(0, Math.min(index, count - 1));
  const controls = count > 1 ? <nav className={styles.actions} aria-label={scope}>
    <button disabled={!current} onClick={() => setIndex(current - 1)}>Previous</button>
    <span>{current + 1} of {count}</span>
    <button disabled={current + 1 >= count} onClick={() => setIndex(current + 1)}>Next</button>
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
  const page = usePage(visible, 'Matching options');
  return <div className={view.manual}>
    <strong>Row {row.id} · {row.date} · {row.reference || 'No reference'} · {money(row.amountCents)}</strong>
    <p>Select one or more entries with the same sign. Check the receipt before matching an expense.</p>
    <label>Search pending entries<input value={filter} onChange={e => { page.reset(); setFilter(e.target.value); }} /></label>
    {page.controls}
    <div className={view.choices}>
      {!visible.length && <p>No matching entries.</p>}
      {page.rows.map(item => <label key={item.id}>
        <input type="checkbox" checked={selected.has(item.id)} onChange={e =>
          setIds(e.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))}/>
        <span>{item.date} · {itemName(item)} · {item.reference || 'No reference'} · {money(item.amountCents)}
          <small>{item.id}</small></span>
      </label>)}
    </div>
    <strong>Selected · {Number.isSafeInteger(Number(total)) ? money(Number(total)) : 'Out of range'}</strong>
    <label>Supporting details for manual match<input maxLength={220} value={reason} onChange={e => setReason(e.target.value)} /></label>
    <div className={styles.actions}>
      <button onClick={cancel}>Cancel</button>
      <button className={styles.primary} disabled={!reason.trim() || total !== BigInt(row.amountCents)}
        onClick={() => confirm(ids, reason.trim())}>Confirm Match</button>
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
  const bankPage = usePage(bankRows, 'Statement pages');
  const visible = new Set(bankPage.rows.map(row => row.id));
  const exact = new Map(summary.exactPairs.filter(([id]) => visible.has(id)));
  const unmatched = report.erp.filter(r => !summary.matched.has(r.id) && (!pendingOnly || !excluded.has(r.id)) &&
    [itemName(r),r.id,r.reference,r.date].join(' ').toLowerCase().includes(filter.toLowerCase()));
  const erpPage = usePage(unmatched, 'ERP transaction pages');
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
      <div className={styles.head}><h2>Main account · <span className={view.period}>{report.from} to {report.to}</span></h2>
        <div className={styles.actions}>
          <button onClick={restart}>Back to Opening Balances</button>
          <button className={styles.primary} onClick={() =>
            download('Reconciliation-' + report.from + '-' + report.to + '.csv', exportReconciliation(report, decisions))}>
            Export Reconciliation
          </button>
        </div>
      </div>
      <p className={styles.hint}>ERP data as of {new Date(report.asOf).toLocaleString('en-US', {timeZone:'America/Aruba'})} Aruba time · {report.source}</p>
      <dl className={styles.totals}>
        <div><dt>Opening bank balance</dt><dd>{money(report.bankOpening)}</dd></div>
        <div><dt>Opening book balance</dt><dd>{money(report.booksOpening)}</dd></div>
        <div><dt>Closing bank balance</dt><dd>{money(report.bankClosing)}</dd></div>
        <div><dt>Book balance after matches</dt><dd>{money(summary.accounted)}</dd></div>
        <div><dt>Closing difference</dt><dd>{money(summary.closingGap)}</dd></div>
      </dl>
      {!!summary.openingGap && <p className={styles.notice}>The opening bank balance differs by {money(summary.openingGap)} from the opening book balance.</p>}
      {!!summary.statementGap && <p className={styles.error} role="alert">The CSV gives a closing balance of {money(summary.bankCalculated)}. This differs by {money(summary.statementGap)} from the statement. Check the balances, date range and rows.</p>}
      <p role="status" className={summary.complete ? styles.ok : styles.notice}>
        {summary.complete ? 'Balances and transactions match in this worksheet.' :
          'Review required. Unmatched bank entries · ' + summary.pendingBank.length + ' (' + money(summary.pendingBankCents) +
          ' net). ERP entries to review · ' + summary.pendingErp.length + '.'}
      </p>
      <p className={styles.hint}>The adjusted book balance includes only confirmed matches. Export this worksheet before leaving or changing the opening balances. Leaving clears the worksheet.</p>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <label className={view.toggle}><input type="checkbox" checked={pendingOnly}
        onChange={e => { setPendingOnly(e.target.checked); setEditing(''); bankPage.reset(); erpPage.reset(); }}/>Pending only</label>
    </section>

    <section className={styles.panel}>
      <div className={styles.head}>
        <h2>Bank statement · {links.size} of {report.bank.length}</h2>
        {!!exact.size && <button onClick={() => {
          const next = new Map(links);
          for (const [id, item] of exact) next.set(id,{ids:[item.id], reason:''});
          commit({links:next, excluded});
        }}>Confirm {countLabel(exact.size, 'exact match', 'exact matches')}{bankPage.controls && ' on this page'}</button>}
      </div>
      <p className={styles.hint}>Suggestions require a unique combination of date, reference and amount on both sides. Match cash, grouped deposits and supplier payments manually.</p>
      {bankPage.controls}
      {!bankRows.length ? <p>No rows in this view.</p> : <div className={styles.scroll}>
        <table className={[styles.table, view.rows].join(' ')}>
          <thead><tr><th>Row and date</th><th>Reference</th><th>Amount</th><th>ERP entry</th><th>Action</th></tr></thead>
          {bankPage.rows.map(row => {
            const match = links.get(row.id), suggestion = exact.get(row.id);
            const compared = match ? match.ids.map(id => items.get(id)!) : suggestion ? [suggestion] : [];
            return <tbody key={row.id}>
              <tr><td data-heading="Row and date">#{row.id} · {row.date}</td>
                <td data-heading="Reference">{row.reference || '—'}</td>
                <td data-heading="Amount" className={styles.number}>{money(row.amountCents)}</td>
                <td data-heading="ERP entry">{match ? 'Matched' : suggestion ? 'Suggested' : 'Unmatched'}
                  {compared.map(r => <small key={r.id}>{itemName(r)} · {r.reference || r.id} · {money(r.amountCents)}</small>)}
                  {match?.reason && <small>{match.reason}</small>}
                </td>
                <td>{match ? <button onClick={() => pair(row.id, [])}>Undo</button> :
                  <div className={styles.actions}>
                    {suggestion && <button onClick={() => pair(row.id, [suggestion.id])}>Confirm</button>}
                    <button onClick={() => setEditing(row.id)}>Match Manually</button>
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
      <h2>Unmatched ERP entries · {countLabel(summary.pendingErp.length, 'pending', 'pending')}</h2>
      <p className={styles.hint}>A supplier bill alone does not prove payment. Leave discrepancies pending. Explain any entries that belong to another account or represent undeposited cash.</p>
      <label>Search by document, date or reference<input value={filter} onChange={e => { erpPage.reset(); setFilter(e.target.value); }}/></label>
      {erpPage.controls}
      {!unmatched.length ? <p>No entries in this view.</p> : <div className={styles.scroll}><table className={[styles.table, view.rows].join(' ')}>
        <thead><tr><th>Date</th><th>ERP entry</th><th>Reference</th><th>Amount</th><th>Review</th></tr></thead>
        <tbody>{erpPage.rows.map(r => <tr key={r.id}><td data-heading="Date">{r.date}</td>
          <td data-heading="ERP entry">{itemName(r)}<small>{r.id}</small></td>
          <td data-heading="Reference">{r.reference || '—'}</td>
          <td data-heading="Amount" className={styles.number}>{money(r.amountCents)}</td>
          <td>{excluded.has(r.id) ? <>{excluded.get(r.id)} <button onClick={() => exclude(r.id, '')}>Restore</button></> :
            <form className={view.exclusion} onSubmit={e => {
              e.preventDefault();
              const reason = String(new FormData(e.currentTarget).get('reason')).trim();
              if (reason) exclude(r.id, reason);
            }}>
              <input required pattern=".*\S.*" maxLength={220} aria-label={'Reason for excluding ' + r.id} name="reason" placeholder="Reason"/>
              <button>Exclude from account</button>
            </form>}
          </td></tr>)}</tbody>
      </table></div>}
    </section>
  </>;
}

function Workspace({uid}: {uid: string}) {
  const ask = useErpDecision(uid);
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
      if (!source || period.to < period.from) throw Error('Check the opening balance reference and dates.');
      const file = data.get('statement');
      if (!(file instanceof File) || file.size === 0 || file.size > 2_000_000) throw Error('Choose a CSV statement up to 2 MB.');
      const opening = {bankOpening:signedCents(field('bankOpening')), booksOpening:signedCents(field('booksOpening')),
        bankClosing:signedCents(field('bankClosing'))};
      const bank = importStatement(await file.text(), period);
      if (!bank.length && !await ask('The file contains only column headers. Confirm that the account had no transactions during this period.')) return;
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
        <h2>Main account · Afl</h2>
        <p>Compare the statement with payments, refunds, supplier bills and transfers to replenishment funds.</p>
        <fieldset disabled={busy}>
          <div className={styles.fields}>
            <label>From<input type="date" name="from" required defaultValue={from}/></label>
            <label>To<input type="date" name="to" required defaultValue={to}/></label>
            <label>Opening bank balance<input name="bankOpening" required placeholder="0.00"/></label>
            <label>Opening book balance<input name="booksOpening" required placeholder="0.00"/></label>
            <label>Closing bank balance<input name="bankClosing" required placeholder="0.00"/></label>
          </div>
          <label>Opening book balance reference<input name="source" required maxLength={150}
            placeholder="Previous closing statement or receipt, without login details"/></label>
          <label>CSV statement in florins<input name="statement" required type="file" accept=".csv,text/csv"/></label>
          <p className={styles.hint}>Use YYYY-MM-DD dates, a reference and a signed amount. Enter debits as negative amounts. You can also use separate positive debit and credit columns. Separate fields with commas or semicolons and omit thousands separators.</p>
          <div className={styles.actions}>
            <button type="button" onClick={() => download('Statement-template-AWG.csv','\ufeffFecha,Referencia,Importe,Moneda\r\n')}>Download Template</button>
            <button className={styles.primary}>{busy ? 'Loading transactions…' : 'Compare with ERP'}</button>
          </div>
        </fieldset>
        <p className={styles.notice}>This tab processes your balances and file locally. The ERP retrieves transactions for the selected period. This review creates no journal entries or transfers.</p>
        {error && <p className={styles.error} role="alert">{error}</p>}
      </form>
    </div>
    {report && <Results report={report} restart={async () => {
      if (await ask('Return to Opening Balances and clear all matches in this worksheet?')) setReport(null);
    }}/>}
  </AccountingShell>;
}

export function BankReconciliation() {
  const {principal} = useAuth();
  if (!['super_admin','finance','auditor'].includes(principal.role)) return <p role="alert">You need access to financial reports.</p>;
  return <Workspace key={principal.userId + ':' + principal.role} uid={principal.userId}/>;
}
