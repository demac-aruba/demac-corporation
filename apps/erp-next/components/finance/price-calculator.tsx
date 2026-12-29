'use client';

import { useErpDecision } from '../use-erp-decision';
import { useEffect, useId, useRef, useState } from 'react';
import { ChargeIcon } from '../scheduling/appointment-charge-icons';
import { amount, blankBill, blankLine, changeRate, discountForecast, evaluateLine, MAX_LINES, openDraft, percentOf, sellable, summarizeBill } from '../../lib/supplier-bill-draft';
import type { BillDraft, BillLine, ItemUse } from '../../lib/supplier-bill-draft';
import { totalSupplierCostInput } from '../../lib/supplier-cost-input';
import { PriceCalculationSummary } from './price-calculation-summary';
import { PricePurchaseAnalysis } from './price-purchase-analysis';
import s from './price-calculator.module.css';

const uses: Record<ItemUse, string> = { product: 'Product for sale', material: 'Material for sale', consumable: 'Internal supply', tool: 'Tool' };
const priceFields = [['marketing', 'Marketing'], ['profit', 'Profit'], ['operations', 'Operations target']] as const;

function Field({ label, value, edit, numeric = false }: { label: string; value: string; edit: (v: string) => void; numeric?: boolean }) {
  return <label className={s.field}>{label}<input value={value} inputMode={numeric ? 'decimal' : 'text'} maxLength={240} onChange={e => edit(e.target.value)} /></label>;
}

function LineInput({ label, value, edit, numeric = true }: { label: string; value: string; edit: (v: string) => void; numeric?: boolean }) {
  return <input aria-label={label} title={label} inputMode={numeric ? 'decimal' : 'text'} value={value} maxLength={numeric ? 16 : 240} onChange={e => edit(e.target.value)} />;
}

function SupplierCostInput({ label, value, edit }: { label: string; value: string; edit: (v: string) => void }) {
  const errorId = useId();
  const [failure, setFailure] = useState<{ value: string; message: string } | null>(null);
  const error = failure?.value === value ? failure.message : '';
  return <>
    <input aria-label={label} title="Enter amounts separated by +. The total is applied when you leave the field."
      inputMode="text" value={value} maxLength={240} aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}
      onChange={e => { setFailure(null); edit(e.target.value); }}
      onBlur={e => {
        const raw = e.target.value;
        try {
          const total = totalSupplierCostInput(raw);
          setFailure(null);
          if (total !== raw) edit(total);
        } catch (cause) {
          setFailure({ value: raw, message: cause instanceof Error ? cause.message : 'Check the sum of the amounts.' });
        }
      }}
      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }} />
    {error && <small id={errorId} role="alert" className={s.inputError}>{error}</small>}
  </>;
}

export function PriceCalculator({ exampleDraft }: { exampleDraft?: BillDraft }) {
  const ask = useErpDecision();
  const [bill, setBill] = useState<BillDraft>(() => exampleDraft ?? blankBill());
  const [view, setView] = useState<'items' | 'analysis'>('items');
  const [selected, select] = useState(0);
  const [message, setMessage] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const rows = useRef<HTMLTableSectionElement>(null);
  const focusRow = useRef<number | null>(null);
  const imported = bill.currency === 'USD';
  const hasChanges = bill !== exampleDraft && JSON.stringify(bill) !== JSON.stringify(blankBill(bill.salesTaxAsOf));
  const results = bill.lines.map(line => evaluateLine(bill, line, 'projected'));
  const summary = summarizeBill(bill, results);
  const taxLabel = (summary.salesTaxBps / 100).toLocaleString('en-US') + '%';
  const forecast = discountForecast(bill, results);
  const line = bill.lines[selected];
  const result = results[selected];
  const suggestedPrice = result.quote ? amount(result.quote.recommended).replace(/,/g, '') : '';
  const allocation = result.quote?.allocation;
  const offer = forecast.summary && line.discountPrice?.trim() ? forecast.results[selected].quote?.allocation : null;
  useEffect(() => {
    if (view === 'items' && focusRow.current !== null) {
      rows.current?.rows[focusRow.current]?.querySelector('input')?.focus();
      focusRow.current = null;
    }
  }, [view]);
  function editItem(index: number) {
    select(index);
    focusRow.current = index;
    setView('items');
  }
  useEffect(() => {
    if (!hasChanges) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasChanges]);
  const purchaseAmount = (key: 'supplier' | 'landed') => summary.analysis.purchasePendingLines.length
    ? '—' : amount(summary.analysis.purchase[key]);

  function updateLine(index: number, patch: Partial<BillLine>) {
    setBill(current => ({ ...current, lines: current.lines.map((entry, n) => n === index ? { ...entry, confirmed: false, ...patch } : entry) }));
    setMessage('');
  }
  function editHeader(key: 'supplier' | 'invoiceNumber' | 'origin', value: string) {
    setBill(current => ({ ...current, [key]: value }));
    setMessage('');
  }
  function addLine() {
    if (bill.lines.length >= MAX_LINES) return;
    select(bill.lines.length);
    setBill(current => ({ ...current, lines: [...current.lines, blankLine()] }));
    setMessage('');
  }
  async function removeSelected() {
    if (!await ask('Remove this item from the calculation?')) return;
    const remaining = bill.lines.filter((_, index) => index !== selected);
    select(Math.max(0, selected - 1));
    setBill({ ...bill, lines: remaining.length ? remaining : [blankLine()] });
    setMessage('');
  }
  function download() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(bill, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'DEMAC-calculation-' + (bill.invoiceNumber.replace(/[^\w.-]+/g, '_') || 'precios') + '.json';
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    setMessage('Download requested. Save the file and use “Open calculation” to resume later.');
  }
  async function restore(f?: File) {
    if (!f) return;
    try {
      if (f.size > 2000000) throw new Error('The file exceeds 2 MB.');
      const restored = openDraft(await f.text());
      if (hasChanges && !await ask('Replace the calculation you are editing? Download a copy first to keep it.')) return;
      select(0);
      setBill(restored);
      setView('items');
      setMessage('Calculation opened. Percentages and prices have been restored.');
    } catch {
      setMessage('Could not open the file. Select a valid DEMAC calculation up to 2 MB.');
    }
  }

  async function reset(next: BillDraft) {
    if (hasChanges && !await ask('Replace the current calculation? Download a copy first to keep it.')) return;
    setBill(next); select(0); setView('items'); setMessage('');
  }
  function example() {
    if (exampleDraft) {
      reset(exampleDraft);
      return;
    }
    reset({ ...blankBill(), supplier: 'Sample supplier', invoiceNumber: 'Sample calculation', generalImport: '50', lines: [
      { ...blankLine(), description: 'Mini split · sample', quantity: '4', unitCost: '250', marketing: '5', profit: '15', operations: '22' },
      { ...blankLine(), description: 'Bracket · sample', unitCost: '20', importOverride: '30', marketing: '4', profit: '18', operations: '20',
        market: { price: '100', source: 'Sample estimate excluding installation', date: '2026-11-20', simulated: true } },
    ] });
  }
  return <section className={s.page}>
    <header className={s.head}><div><span className={s.eyebrow}><ChargeIcon name="money" /> PURCHASING · PRICE CALCULATOR</span>
      <h1>{view === 'analysis' ? 'Purchase Financial Analysis' : 'Price Calculator'}</h1>
      {view === 'analysis' ? <p>{bill.invoiceNumber.trim() || 'Batch forecast'} · {bill.lines.length} {bill.lines.length === 1 ? 'item' : 'items'}
        {summary.analysis.productUnits !== null && <> · {summary.analysis.productUnits.toLocaleString('en-US')} {summary.analysis.productUnits === 1n ? 'unit' : 'units'}</>}
      </p> : <p>Calculate selling prices from supplier costs with separate percentages for each item.</p>}</div>
      <div className={s.actions}>
        <button onClick={example}>Load example</button>
        <button onClick={() => file.current?.click()}>Open calculation</button>
        <button className={s.primary} onClick={download}><ChargeIcon name="receipt" />Download calculation</button>
        <button onClick={() => reset(blankBill())}>New calculation</button>
        <input hidden ref={file} aria-label="Calculation file" type="file" accept=".json,application/json" onChange={e => { const picked = e.target.files?.[0]; e.target.value = ''; void restore(picked); }} />
      </div>
    </header>
    <nav className={s.viewSwitch} aria-label="Calculation views">
      <button aria-pressed={view === 'items'} onClick={() => setView('items')}><ChargeIcon name="clipboard" />Items and costs</button>
      <button aria-pressed={view === 'analysis'} onClick={() => setView('analysis')}><ChargeIcon name="grid" />Purchase analysis</button>
    </nav>
    {message && <p role="status" className={s.status}>{message}</p>}
    {view === 'analysis' ? <PricePurchaseAnalysis bill={bill} results={results} summary={summary} forecast={forecast} editItem={editItem} updateLine={updateLine} /> : <div className={s.editorFields}>
    <p className={s.notice}><ChargeIcon name="info" /> Use “Download calculation” before leaving and “Open calculation” to resume. This planning tool does not record purchases or update inventory or QuickBooks.</p>
    <div className={s.panel + ' ' + s.fields}>
      <Field label="Supplier (optional)" value={bill.supplier} edit={v => editHeader('supplier', v)} />
      <Field label="Calculation name (optional)" value={bill.invoiceNumber} edit={v => editHeader('invoiceNumber', v)} />
      <label className={s.field}>Purchase type<select aria-label="Purchase type" disabled={bill.lines.some(l => l.unitCost !== '')} title="Select a currency before entering costs." value={bill.currency} onChange={e => setBill({ ...bill, currency: e.target.value === 'USD' ? 'USD' : 'AWG', lines: bill.lines.map(l => ({ ...l, confirmed: false })) })}>
        <option value="USD">Import · USD</option><option value="AWG">Local · Afl</option></select></label>
      {imported && <><Field label="Origin" value={bill.origin} edit={v => editHeader('origin', v)} />
        <div className={s.field}>Fixed exchange rate<strong>1 USD = 1.80 Afl</strong></div>
        <Field numeric label="Bank fee (%)" value={bill.wire} edit={v => setBill({ ...bill, wire: v, lines: bill.lines.map(l => ({ ...l, confirmed: false })) })} />
        <Field numeric label="Default import and shipping (%)" value={bill.generalImport} edit={v => setBill(current => changeRate(current, v))} /></>}
      <div className={s.tax}><ChargeIcon name="info" /> Sales tax · {taxLabel} global</div>
    </div>

    <section className={s.panel}><header className={s.bar}><div className={s.itemIntro}><h2><ChargeIcon name="clipboard" />Items to price</h2><p className={s.inputHelp}>Use + to add supplier costs. The total appears when you leave the field. Leave the discounted price blank to keep the regular price.</p></div><button onClick={addLine} disabled={bill.lines.length >= MAX_LINES}><ChargeIcon name="plus" />Add item</button></header>
      <div className={s.scroll}><table className={s.table}><thead><tr><th>Item</th><th>Qty.</th><th>Supplier<br/>{imported ? 'USD' : 'Afl'}/u</th>
        {imported && <th>Import and shipping</th>}<th>Landed<br/>Afl/u</th><th>Marketing %</th><th>Profit %</th><th>Ops target %</th><th>Suggested<br/>Afl</th><th>Final price<br/>Afl</th><th className={s.discount}>Discounted<br/>price · Afl</th></tr></thead>
        <tbody ref={rows}>{bill.lines.map((item, index) => {
          const row = results[index];
          const discountError = forecast.errors[index];
          const regular = row.quote?.allocation?.price;
          const promo = forecast.results[index].quote?.allocation?.price;
          const saving = !discountError && item.discountPrice?.trim() && regular != null && promo != null
            ? percentOf(regular - promo, regular) : null;
          const name = (label: string) => label + ' · line ' + (index + 1);
          const patch = (key: keyof BillLine, value: string) => updateLine(index, { [key]: value });
          return <tr key={index} data-selected={index === selected} onFocus={() => select(index)} onClick={() => select(index)}>
            <td className={s.description}><LineInput numeric={false} label={name('Item')} value={item.description} edit={v => patch('description', v)} />
              <select aria-label={name('Item type')} value={item.use} onChange={e => patch('use', e.target.value)}>{Object.entries(uses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></td>
            <td><LineInput label={name('Quantity')} value={item.quantity} edit={v => patch('quantity', v)} /></td>
            <td><SupplierCostInput label={name('Supplier cost')} value={item.unitCost} edit={v => patch('unitCost', v)} /></td>
            {imported && <td><LineInput label={name('Import (%)')} value={item.importOverride ?? bill.generalImport} edit={v => patch('importOverride', v)} />
              {item.importOverride !== null ? <button className={s.override} title="Use the default rate" aria-label={name('Use the default rate')} onClick={() => updateLine(index, { importOverride: null })}>Custom ↶</button> : <small>General</small>}</td>}
            <td>{row.cost ? amount(row.cost.landed) : '—'}</td>
            {priceFields.map(([key, label]) => <td key={key}>{sellable(item.use) ? <LineInput label={name(label)} value={item[key]} edit={v => patch(key, v)} /> : '—'}</td>)}
            <td className={s.suggested}>{row.quote ? amount(row.quote.recommended) : '—'}</td>
            <td>{sellable(item.use) ? <LineInput label={name('Final price')} value={item.finalPrice} edit={v => patch('finalPrice', v)} /> : 'Internal use'}</td>
            <td className={s.discount}>{sellable(item.use) ? <>
              <input aria-label={name('Discounted price')} inputMode="decimal" maxLength={16} placeholder="Optional"
                value={item.discountPrice ?? ''} onChange={e => patch('discountPrice', e.target.value)}
                aria-invalid={!!discountError} aria-describedby={discountError ? 'discount-error-' + index : undefined} />
              {discountError ? <small role="alert" id={'discount-error-' + index} className={s.inputError}>{discountError}</small>
                : saving !== null && <small>{amount(saving)}% off</small>}
            </> : '—'}</td>
          </tr>;
        })}</tbody>
      </table></div>
      <footer className={s.bar}><span>Supplier total <b>{imported ? 'USD' : 'Afl'} {purchaseAmount('supplier')}</b></span><span>Estimated landed cost <b>Afl {purchaseAmount('landed')}</b></span></footer>
    </section>

    <PriceCalculationSummary summary={summary} forecast={forecast} bill={bill} />

    <div className={s.details}>
      <section className={s.panel}><header className={s.bar}><h2><ChargeIcon name="money" />Unit cost</h2></header>
        <div className={s.body}><b>{line.description || 'Item ' + (selected + 1)}</b>
          {result.cost && <dl>{([['Cost in florins', result.cost.converted], ['Bank fee', result.cost.wire], ['Import and shipping', result.cost.shipping], ['Estimated landed cost', result.cost.landed]] as const).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>Afl {amount(value)}</dd></div>)}</dl>}
          {result.error && <p role="status" className={s.hint}>{result.error}</p>}
          <button className={s.back} onClick={removeSelected}>Remove this item</button>
        </div></section>
      <section className={s.panel}><header className={s.bar}><h2><ChargeIcon name="edit" />Selling price per unit</h2></header><div className={s.body}>
        {sellable(line.use) ? <><div className={s.prices}><div>Suggested<strong>Afl {result.quote ? amount(result.quote.recommended) : '—'}</strong></div>
          <Field numeric label="Your final price (Afl)" value={line.finalPrice} edit={v => updateLine(selected, { finalPrice: v })} />
          <Field numeric label="Discounted (Afl)" value={line.discountPrice ?? ''} edit={v => updateLine(selected, { discountPrice: v })} />
          <button className={s.primary} disabled={!result.quote} onClick={() => updateLine(selected, { finalPrice: suggestedPrice })}><ChargeIcon name="check" />Use suggested price</button></div>
          {forecast.errors[selected] && <p className={s.deficit}>{forecast.errors[selected]}</p>}
          {[allocation, offer].map((funds, index) => funds && <div key={index}>
            <p className={s.allocationLabel}>{index === 1 ? 'Discounted' : line.finalPrice.trim() ? 'Final price' : 'Suggested price'} · Afl {amount(funds.price)} per unit</p>
            <div className={s.funds}>{([['Replacement', funds.restock], ['Tax · ' + taxLabel, funds.taxes], ['Marketing · ' + line.marketing + '%', funds.marketing], ['Profit · ' + line.profit + '%', funds.profit], ['Operations', funds.operations]] as const).map(([label, value]) =>
              <div key={label}><small>{label}</small><b data-negative={value < 0n}>Afl {amount(value)}</b></div>)}</div>
            {funds.operations < 0n && <p role="alert">The operations balance is negative after allowing for replacement, tax, marketing and profit.</p>}
          </div>)}</> :
          <p>Purchase cost for {line.use === 'tool' ? 'tool tracking' : 'issuing supplies'}.</p>}
      </div></section>
    </div>
    <details className={s.formula}><summary>How the suggested price is calculated</summary><p>Supplier cost in USD × 1.80 = cost in florins. Bank fee = cost in florins × bank fee rate. Import and shipping = (cost in florins + bank fee) × item import rate.</p><p>Suggested price = landed cost ÷ (1 − {taxLabel} − marketing % − profit % − operations target %). {bill.version === 2 && 'The suggested price is adjusted to the cent needed to cover replacement and each reserve. '}Allocation percentages apply to the selling price. The profit reserve is a projection and differs from accounting net income.</p><p>The discount applies to the full quantity of the item. If the final price is blank, the comparison uses the suggested price. The replacement amount stays the same. Tax, marketing and profit are recalculated on the discounted sale. The remaining balance goes to operations.</p><p>Enter import percentages manually. They are independent of the origin. Charges are rounded to two decimal places per unit before multiplying by quantity. Use a decimal point or comma and omit thousands separators.</p></details>
    </div>}
  </section>;
}

