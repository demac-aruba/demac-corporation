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
// Keep the CSV template and exported statuses compatible with existing files.
const itemType = { factura: 'Invoice', producto: 'Product', insumo: 'Supply' };
const statusLabel: Record<string,string> = {
  'Coincide': 'Matched', 'Solo en archivo': 'File only', 'Solo en ERP': 'ERP only',
  'Cliente distinto': 'Customer mismatch', 'Unidad distinta': 'Unit mismatch', 'Saldo distinto': 'Balance mismatch',
};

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
      if (!source || source.size > 4_000_000) throw Error('Choose an opening balances file up to 4 MB.');
      const external = parseOpening(await source.text(), scope, csvFields);
      const seen = new Set<string>();
      const rows: Position[] = [], warnings: string[] = [];
      let cursor: string | null = null, asOf = '';
      do {
        if (generation.current !== operation) return;
        const page: OpeningPage = await commercialRequest('get_opening_review', { scope, cursor }, undefined, uid);
        if (generation.current !== operation) return;
        if (scope !== page.scope || !Number.isFinite(Date.parse(page.asOf)) || (asOf && page.asOf !== asOf) ||
            !Array.isArray(page.rows) || !Array.isArray(page.warnings)) throw Error('The report changed. Run the review again.');
        asOf = page.asOf;
        rows.push(...page.rows);
        warnings.push(...page.warnings);
        cursor = page.nextCursor;
        if (cursor !== null && (!cursor || typeof cursor !== 'string' || seen.has(cursor)))
          throw Error('Could not verify the next page of the report.');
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
      <h2>Opening Balance Review</h2>
      <p>Choose a file with current inventory or balances. Your browser compares the data locally. The file stays on your device and the ERP keeps the original records.</p>
      <form className={styles.filters} onSubmit={e => { e.preventDefault(); void generate(); }}>
        <label>Review
          <select value={scope} disabled={busy} onChange={e => {
            setScope(e.target.value as Scope); setReport(null); setError('');
          }}>
            <option value="invoices">Accounts Receivable</option>
            <option value="stock">Inventory by Location</option>
          </select>
        </label>
        <label>CSV file
          <input key={scope} ref={file} type="file" accept=".csv,text/csv" required disabled={busy}
            onChange={() => { setReport(null); setError(''); }}/>
        </label>
        <button type="button" onClick={() => download('DEMAC-opening-' + scope + '.csv', '\ufeff' + header + '\r\n')}>CSV Template</button>
        <button className={styles.primary} disabled={busy}>{busy ? 'Comparing…' : 'Compare with ERP'}</button>
      </form>
      <p className={styles.hint}>{invoices
        ? 'Include issued invoices with outstanding balances. Use the customer ID, AWG and two decimal places. Enter customer credits as negative amounts. Review deposits awaiting invoicing in Cash Allocation.'
        : 'Use the catalog ID, location and registered unit. Include reserved units in the physical count. Count each roll once using its remaining meters. Use up to three decimal places.'}</p>
      <p className={styles.hint}>Sample row · <code>{invoices ? 'factura,DEMAC-INV-2026-000001,CLI-01,AWG,125.00' :
        'producto,CAB-01,VAN-1,m,40.500'}</code>{!invoices && ' · For internal supplies, use the code insumo in the first column.'}</p>
      <p className={styles.hint}>Skip zero balances. To review ERP data alone, select the empty template.</p>
      {error && <p role="alert" className={styles.error}>{error}</p>}
    </section>
    {report && <section className={styles.panel}>
      <div className={styles.head}>
        <div><h2>{report.differences} {report.differences === 1 ? 'difference' : 'differences'} across {report.rows.length} {report.rows.length === 1 ? 'balance' : 'balances'}</h2>
          <p style={{overflowWrap:'anywhere'}}>{report.filename} · As of (Aruba time) · {new Date(report.asOf).toLocaleString('en-US', {timeZone:'America/Aruba'})}</p>
        </div>
        <button onClick={() => download('DEMAC-review-' + scope + '.csv', openingCsv(report, report.asOf, report.warnings))}>Export Full Review</button>
      </div>
      {invoices && <dl className={styles.totals}>
        <div><dt>Receivables in ERP</dt><dd>{money(report.actual.due)}</dd></div>
        <div><dt>Receivables in file</dt><dd>{money(report.expected.due)}</dd></div>
        <div><dt>Customer credit in ERP</dt><dd>{money(report.actual.credit)}</dd></div>
        <div><dt>Customer credit in file</dt><dd>{money(report.expected.credit)}</dd></div>
      </dl>}
      {!!report.warnings.length && <details className={styles.notice} open>
        <summary>{report.warnings.length} {report.warnings.length === 1 ? 'item' : 'items'} to confirm before the cutoff</summary>
        <ul>{report.warnings.map((warning,i) => <li key={i}>{warning}</li>)}</ul>
      </details>}
      {!report.rows.length ? <p>Both sources are empty. Check the scope of the review.</p> :
        !report.differences && !report.warnings.length && <p className={styles.ok}>The file balances match the ERP at this cutoff.</p>}
      <div className={styles.filters}>
        <button aria-pressed={onlyDifferences} onClick={() => {setOnlyDifferences(!onlyDifferences); setSize(100);}}>
          {onlyDifferences ? 'Show All Balances' : 'Show Differences Only'}
        </button>
      </div>
      <div className={styles.scroll}><table className={styles.table}>
        <thead><tr><th>{invoices ? 'Invoice' : 'Item'}</th><th>{invoices ? 'Customer' : 'Location'}</th>
          <th className={styles.number}>ERP</th><th className={styles.number}>File</th>
          <th className={styles.number}>ERP minus file</th><th>Status</th></tr></thead>
        <tbody>{visible.slice(0,size).map(({key,ref,erp,file:external,status,diff}) =>
          <tr key={key}><th scope="row">{ref.id}{!invoices && <small>{itemType[ref.kind]}</small>}</th>
            <td>{ref.owner}{external && external.owner !== ref.owner && <small>File · {external.owner}</small>}</td>
            {[erp,external].map((item,i) => <td key={i} className={styles.number}>{item ? openingValue(item.kind,item.amount) + ' ' + item.unit : '—'}</td>)}
            <td className={styles.number}>{openingValue(ref.kind,diff) || '—'}</td><td>{statusLabel[status] || status}</td>
          </tr>)}</tbody>
      </table></div>
      {visible.length > size && <button onClick={() => setSize(n => n + 100)}>Show 100 More Rows</button>}
    </section>}
  </AccountingShell>;
}

export function OpeningReview() {
  const {principal} = useAuth();
  return ['super_admin','finance','auditor'].includes(principal.role)
    ? <ReviewForm key={principal.userId} uid={principal.userId}/> : <p role="alert">You need access to financial reports.</p>;
}
