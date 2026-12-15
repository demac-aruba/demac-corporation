'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ChargeIcon } from '../scheduling/appointment-charge-icons';
import { amount, blankBill, blankLine, changeRate, discountForecast, evaluateLine, MAX_LINES, openDraft, percentOf, sellable, summarizeBill } from '../../lib/supplier-bill-draft';
import type { BillDraft, BillLine, ItemUse } from '../../lib/supplier-bill-draft';
import { totalSupplierCostInput } from '../../lib/supplier-cost-input';
import { PriceCalculationSummary } from './price-calculation-summary';
import { PricePurchaseAnalysis } from './price-purchase-analysis';
import s from './price-calculator.module.css';

const uses: Record<ItemUse, string> = { product: 'Producto para venta', material: 'Material para venta', consumable: 'Insumo de uso interno', tool: 'Herramienta' };
const priceFields = [['marketing', 'Marketing'], ['profit', 'Ganancia'], ['operations', 'Operaciones objetivo']] as const;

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
    <input aria-label={label} title="Puedes sumar importes con +. El total se aplica al salir."
      inputMode="text" value={value} maxLength={240} aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}
      onChange={e => { setFailure(null); edit(e.target.value); }}
      onBlur={e => {
        const raw = e.target.value;
        try {
          const total = totalSupplierCostInput(raw);
          setFailure(null);
          if (total !== raw) edit(total);
        } catch (cause) {
          setFailure({ value: raw, message: cause instanceof Error ? cause.message : 'Revisa la suma de importes.' });
        }
      }}
      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }} />
    {error && <small id={errorId} role="alert" className={s.inputError}>{error}</small>}
  </>;
}

export function PriceCalculator({ exampleDraft }: { exampleDraft?: BillDraft }) {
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
  const taxLabel = (summary.salesTaxBps / 100).toLocaleString('es') + '%';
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
  function removeSelected() {
    if (!window.confirm('¿Quitar este artículo del cálculo?')) return;
    const remaining = bill.lines.filter((_, index) => index !== selected);
    select(Math.max(0, selected - 1));
    setBill({ ...bill, lines: remaining.length ? remaining : [blankLine()] });
    setMessage('');
  }
  function download() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(bill, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'DEMAC-calculo-' + (bill.invoiceNumber.replace(/[^\w.-]+/g, '_') || 'precios') + '.json';
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    setMessage('Descarga solicitada. Guarda el archivo para retomarlo con «Abrir cálculo».');
  }
  async function restore(f?: File) {
    if (!f) return;
    try {
      if (f.size > 2000000) throw new Error('El archivo supera 2 MB.');
      const restored = openDraft(await f.text());
      if (hasChanges && !window.confirm('¿Reemplazar el cálculo que estás editando? Descarga primero una copia si deseas conservarlo.')) return;
      select(0);
      setBill(restored);
      setView('items');
      setMessage('Cálculo abierto. Los porcentajes y precios se han recuperado.');
    } catch {
      setMessage('No se pudo abrir el archivo. Elige un cálculo DEMAC válido de hasta 2 MB.');
    }
  }

  function reset(next: BillDraft) {
    if (hasChanges && !window.confirm('¿Reemplazar el cálculo actual? Descarga una copia para conservarlo.')) return;
    setBill(next); select(0); setView('items'); setMessage('');
  }
  function example() {
    if (exampleDraft) {
      reset(exampleDraft);
      return;
    }
    reset({ ...blankBill(), supplier: 'Proveedor de ejemplo', invoiceNumber: 'Ejemplo de cálculo', generalImport: '50', lines: [
      { ...blankLine(), description: 'Mini split · ejemplo', quantity: '4', unitCost: '250', marketing: '5', profit: '15', operations: '22' },
      { ...blankLine(), description: 'Bracket · ejemplo', unitCost: '20', importOverride: '30', marketing: '4', profit: '18', operations: '20',
        market: { price: '100', source: 'Ejemplo de cotización sin instalación', date: '2026-11-20', simulated: true } },
    ] });
  }
  return <section className={s.page}>
    <header className={s.head}><div><span className={s.eyebrow}><ChargeIcon name="money" /> COMPRAS · CÁLCULO DE PRECIOS</span>
      <h1>{view === 'analysis' ? 'Análisis financiero de la compra' : 'Cálculo de precios'}</h1>
      {view === 'analysis' ? <p>{bill.invoiceNumber.trim() || 'Proyección del lote'} · {bill.lines.length} {bill.lines.length === 1 ? 'artículo' : 'artículos'}
        {summary.analysis.productUnits !== null && <> · {summary.analysis.productUnits.toLocaleString('en-US')} {summary.analysis.productUnits === 1n ? 'unidad' : 'unidades'}</>}
      </p> : <p>Del costo del proveedor al precio de venta. Cada artículo tiene sus propios porcentajes.</p>}</div>
      <div className={s.actions}>
        <button onClick={example}>Cargar ejemplo</button>
        <button onClick={() => file.current?.click()}>Abrir cálculo</button>
        <button className={s.primary} onClick={download}><ChargeIcon name="receipt" />Descargar cálculo</button>
        <button onClick={() => reset(blankBill())}>Nuevo cálculo</button>
        <input hidden ref={file} aria-label="Archivo de cálculo" type="file" accept=".json,application/json" onChange={e => { const picked = e.target.files?.[0]; e.target.value = ''; void restore(picked); }} />
      </div>
    </header>
    <nav className={s.viewSwitch} aria-label="Vistas del cálculo">
      <button aria-pressed={view === 'items'} onClick={() => setView('items')}><ChargeIcon name="clipboard" />Artículos y costos</button>
      <button aria-pressed={view === 'analysis'} onClick={() => setView('analysis')}><ChargeIcon name="grid" />Análisis de compra</button>
    </nav>
    {message && <p role="status" className={s.status}>{message}</p>}
    {view === 'analysis' ? <PricePurchaseAnalysis bill={bill} results={results} summary={summary} forecast={forecast} editItem={editItem} updateLine={updateLine} /> : <div className={s.editorFields}>
    <p className={s.notice}><ChargeIcon name="info" /> Calculadora de planificación. Guarda una copia con «Descargar cálculo» antes de salir. Para retomarla, usa «Abrir cálculo». No registra compras ni cambia inventario o QuickBooks.</p>
    <div className={s.panel + ' ' + s.fields}>
      <Field label="Proveedor (opcional)" value={bill.supplier} edit={v => editHeader('supplier', v)} />
      <Field label="Nombre del cálculo (opcional)" value={bill.invoiceNumber} edit={v => editHeader('invoiceNumber', v)} />
      <label className={s.field}>Tipo de compra<select aria-label="Tipo de compra" disabled={bill.lines.some(l => l.unitCost !== '')} title="Selecciona la moneda antes de introducir costos." value={bill.currency} onChange={e => setBill({ ...bill, currency: e.target.value === 'USD' ? 'USD' : 'AWG', lines: bill.lines.map(l => ({ ...l, confirmed: false })) })}>
        <option value="USD">Importación · USD</option><option value="AWG">Local · Afl</option></select></label>
      {imported && <><Field label="Origen" value={bill.origin} edit={v => editHeader('origin', v)} />
        <div className={s.field}>Cambio fijo<strong>1 USD = 1.80 Afl</strong></div>
        <Field numeric label="Banco / wire (%)" value={bill.wire} edit={v => setBill({ ...bill, wire: v, lines: bill.lines.map(l => ({ ...l, confirmed: false })) })} />
        <Field numeric label="Importación + shipping general (%)" value={bill.generalImport} edit={v => setBill(current => changeRate(current, v))} /></>}
      <div className={s.tax}><ChargeIcon name="info" /> Impuesto sobre venta · {taxLabel} global</div>
    </div>

    <section className={s.panel}><header className={s.bar}><div className={s.itemIntro}><h2><ChargeIcon name="clipboard" />Artículos a calcular</h2><p className={s.inputHelp}>Proveedor admite sumas con + al salir de la casilla. Deja el precio con descuento vacío para mantener el precio normal.</p></div><button onClick={addLine} disabled={bill.lines.length >= MAX_LINES}><ChargeIcon name="plus" />Agregar artículo</button></header>
      <div className={s.scroll}><table className={s.table}><thead><tr><th>Artículo</th><th>Cant.</th><th>Proveedor<br/>{imported ? 'USD' : 'Afl'}/u</th>
        {imported && <th>Importación + shipping</th>}<th>Landed<br/>Afl/u</th><th>Marketing %</th><th>Ganancia %</th><th>Oper. objetivo %</th><th>Recomendado<br/>Afl</th><th>Precio final<br/>Afl</th><th className={s.discount}>Precio con<br/>descuento · Afl</th></tr></thead>
        <tbody ref={rows}>{bill.lines.map((item, index) => {
          const row = results[index];
          const discountError = forecast.errors[index];
          const regular = row.quote?.allocation?.price;
          const promo = forecast.results[index].quote?.allocation?.price;
          const saving = !discountError && item.discountPrice?.trim() && regular != null && promo != null
            ? percentOf(regular - promo, regular) : null;
          const name = (label: string) => label + ' · línea ' + (index + 1);
          const patch = (key: keyof BillLine, value: string) => updateLine(index, { [key]: value });
          return <tr key={index} data-selected={index === selected} onFocus={() => select(index)} onClick={() => select(index)}>
            <td className={s.description}><LineInput numeric={false} label={name('Artículo')} value={item.description} edit={v => patch('description', v)} />
              <select aria-label={name('Tipo de artículo')} value={item.use} onChange={e => patch('use', e.target.value)}>{Object.entries(uses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></td>
            <td><LineInput label={name('Cantidad')} value={item.quantity} edit={v => patch('quantity', v)} /></td>
            <td><SupplierCostInput label={name('Costo del proveedor')} value={item.unitCost} edit={v => patch('unitCost', v)} /></td>
            {imported && <td><LineInput label={name('Importación (%)')} value={item.importOverride ?? bill.generalImport} edit={v => patch('importOverride', v)} />
              {item.importOverride !== null ? <button className={s.override} title="Volver al porcentaje general" aria-label={name('Volver al porcentaje general')} onClick={() => updateLine(index, { importOverride: null })}>Personalizado ↶</button> : <small>General</small>}</td>}
            <td>{row.cost ? amount(row.cost.landed) : '—'}</td>
            {priceFields.map(([key, label]) => <td key={key}>{sellable(item.use) ? <LineInput label={name(label)} value={item[key]} edit={v => patch(key, v)} /> : '—'}</td>)}
            <td className={s.suggested}>{row.quote ? amount(row.quote.recommended) : '—'}</td>
            <td>{sellable(item.use) ? <LineInput label={name('Precio final')} value={item.finalPrice} edit={v => patch('finalPrice', v)} /> : 'Uso interno'}</td>
            <td className={s.discount}>{sellable(item.use) ? <>
              <input aria-label={name('Precio con descuento')} inputMode="decimal" maxLength={16} placeholder="Opcional"
                value={item.discountPrice ?? ''} onChange={e => patch('discountPrice', e.target.value)}
                aria-invalid={!!discountError} aria-describedby={discountError ? 'discount-error-' + index : undefined} />
              {discountError ? <small role="alert" id={'discount-error-' + index} className={s.inputError}>{discountError}</small>
                : saving !== null && <small>{amount(saving)}% de descuento</small>}
            </> : '—'}</td>
          </tr>;
        })}</tbody>
      </table></div>
      <footer className={s.bar}><span>Total proveedor <b>{imported ? 'USD' : 'Afl'} {purchaseAmount('supplier')}</b></span><span>Landed estimado <b>Afl {purchaseAmount('landed')}</b></span></footer>
    </section>

    <PriceCalculationSummary summary={summary} forecast={forecast} bill={bill} />

    <div className={s.details}>
      <section className={s.panel}><header className={s.bar}><h2><ChargeIcon name="money" />Costo por unidad</h2></header>
        <div className={s.body}><b>{line.description || 'Artículo ' + (selected + 1)}</b>
          {result.cost && <dl>{([['Costo en florines', result.cost.converted], ['Banco / wire', result.cost.wire], ['Importación + shipping', result.cost.shipping], ['Landed estimado', result.cost.landed]] as const).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>Afl {amount(value)}</dd></div>)}</dl>}
          {result.error && <p role="status" className={s.hint}>{result.error}</p>}
          <button className={s.back} onClick={removeSelected}>Quitar este artículo</button>
        </div></section>
      <section className={s.panel}><header className={s.bar}><h2><ChargeIcon name="edit" />Precio de venta por unidad</h2></header><div className={s.body}>
        {sellable(line.use) ? <><div className={s.prices}><div>Recomendado<strong>Afl {result.quote ? amount(result.quote.recommended) : '—'}</strong></div>
          <Field numeric label="Tu precio final (Afl)" value={line.finalPrice} edit={v => updateLine(selected, { finalPrice: v })} />
          <Field numeric label="Con descuento (Afl)" value={line.discountPrice ?? ''} edit={v => updateLine(selected, { discountPrice: v })} />
          <button className={s.primary} disabled={!result.quote} onClick={() => updateLine(selected, { finalPrice: suggestedPrice })}><ChargeIcon name="check" />Usar precio sugerido</button></div>
          {forecast.errors[selected] && <p className={s.deficit}>{forecast.errors[selected]}</p>}
          {[allocation, offer].map((funds, index) => funds && <div key={index}>
            <p className={s.allocationLabel}>{index === 1 ? 'Con descuento' : line.finalPrice.trim() ? 'Precio final' : 'Precio sugerido'} · Afl {amount(funds.price)} por unidad</p>
            <div className={s.funds}>{([['Reposición', funds.restock], ['Impuesto · ' + taxLabel, funds.taxes], ['Marketing · ' + line.marketing + '%', funds.marketing], ['Ganancia · ' + line.profit + '%', funds.profit], ['Operaciones', funds.operations]] as const).map(([label, value]) =>
              <div key={label}><small>{label}</small><b data-negative={value < 0n}>Afl {amount(value)}</b></div>)}</div>
            {funds.operations < 0n && <p role="alert">Operaciones queda en negativo después de separar reposición, impuesto, marketing y ganancia.</p>}
          </div>)}</> :
          <p>Costo de compra para {line.use === 'tool' ? 'control de herramientas' : 'despacho de insumos'}.</p>}
      </div></section>
    </div>
    <details className={s.formula}><summary>Cómo se calcula el precio sugerido</summary><p>Proveedor en USD × 1.80 = costo en florines. Banco = costo en florines × % banco. Importación + shipping = (costo en florines + banco) × % de importación del artículo.</p><p>Precio sugerido = landed cost ÷ (1 − {taxLabel} − marketing% − ganancia% − operaciones objetivo%). {bill.version === 2 && 'El sugerido se ajusta al centavo necesario para cubrir la reposición y cada reserva. '}Los porcentajes de distribución se calculan sobre el precio de venta. La ganancia es una reserva prevista; no equivale a la utilidad neta contable.</p><p>El precio con descuento se aplica a toda la cantidad del artículo. Si el precio final está vacío, la comparación usa el sugerido. El descuento mantiene la reposición y recalcula impuesto, marketing y ganancia sobre la nueva venta. El saldo queda para operaciones.</p><p>Importación se escribe manualmente; el origen no asigna porcentajes. Los cargos se redondean por unidad a dos decimales antes de multiplicar por la cantidad. Escribe decimales con punto o coma, sin separadores de miles.</p></details>
    </div>}
  </section>;
}

