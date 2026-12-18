'use client';

import { useState, type ReactNode } from 'react';
import {
  amount, compareMarket, percentOf, sellable, type BillDraft, type BillLine,
  type discountForecast, type evaluateLine, type MarketReference, type summarizeBill,
} from '../../lib/supplier-bill-draft';
import { InventoryIcon } from '../inventory/inventory-visuals';
import { ChargeIcon } from '../scheduling/appointment-charge-icons';
import s from './price-purchase-analysis.module.css';

type Props = {
  bill: BillDraft;
  results: ReturnType<typeof evaluateLine>[];
  summary: ReturnType<typeof summarizeBill>;
  forecast: ReturnType<typeof discountForecast>;
  editItem: (index: number) => void;
  updateLine: (index: number, patch: Partial<BillLine>) => void;
};

const funds = [
  ['restock', 'Replacement', '#2674cc'],
  ['taxes', 'Tax', '#e4a43b'],
  ['marketing', 'Marketing', '#896ada'],
  ['profit', 'Projected profit', '#25936e'],
  ['operations', 'Operations', '#48a3b3'],
] as const;

const analysisIcons = {
  sales: 'M3 18h18M5 14l5-5 4 3 6-7m-5 0h5v5',
  margin: 'M3 20h18M6 16v-3m5 3V9m5 7V5M4 9l7-6h4',
  chart: 'M10 3a9 9 0 1 0 11 11H10zM14 2v8h8a9 9 0 0 0-8-8Z',
  scale: 'M12 3v17m-5 1h10M3 7l9-2 9 2M6 7l-4 7h8L6 7Zm12 0-4 7h8l-4-7Z',
};

function ChartIcon({ name }: { name: keyof typeof analysisIcons }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
    strokeLinecap="round" strokeLinejoin="round"><path d={analysisIcons[name]} /></svg>;
}

function money(value: bigint | null | undefined) {
  return value == null ? '—' : 'Afl ' + amount(value);
}

function percent(bps: bigint | null) {
  return bps == null ? '—' : amount(bps) + '%';
}

function itemName(line: BillLine, index: number) {
  return line.description.trim() || 'Item ' + (index + 1);
}

function Kpi({ icon, label, value, detail, tone }: {
  icon: ReactNode; label: string; value: bigint | null; detail: ReactNode; tone: string;
}) {
  return <section className={s.kpi} data-tone={tone}>
    <h3><i>{icon}</i>{label}</h3>
    <p className={s.kpiValue}>{value === null ? '—' : <><small>Afl</small> {amount(value)}</>}</p>
    <div className={s.kpiDetail}>{detail}</div>
  </section>;
}

function PanelHeader({ icon, title, children, badge }: {
  icon: ReactNode; title: string; children?: ReactNode; badge?: ReactNode;
}) {
  return <header className={s.panelHead}>
    <div><h2>{icon}{title}</h2>{children && <p>{children}</p>}</div>
    {badge}
  </header>;
}

const emptyMarket: MarketReference = { price: '', source: '', date: '', simulated: false };

function MarketPanel({ bill, results, updateLine }: Pick<Props, 'bill' | 'results' | 'updateLine'>) {
  const [chosen, setChosen] = useState<number | null>(null);
  const indices = bill.lines.map((_, index) => index).filter(index => sellable(bill.lines[index].use));
  const selected = chosen !== null && indices.includes(chosen)
    ? chosen : indices.find(index => bill.lines[index].market) ?? indices[0];
  const line = bill.lines[selected];
  const price = results[selected]?.quote?.allocation?.price;
  const market = line?.market ?? emptyMarket;
  const comparison = price == null ? null : compareMarket(price, line?.market);
  const valid = comparison?.status === 'simulated' || comparison?.status === 'compared' ? comparison : null;
  const captured = indices.filter(index => {
    const itemPrice = results[index]?.quote?.allocation?.price;
    return itemPrice != null && compareMarket(itemPrice, bill.lines[index].market).status === 'compared';
  }).length;
  function editMarket(changes: Partial<MarketReference>) {
    updateLine(selected, { market: { ...market, ...changes } });
  }
  const position = valid?.position === 'below' ? 'below' : 'above';

  return <section className={s.panel}>
    <PanelHeader title="Market Comparison" icon={<ChartIcon name="scale" />}
      badge={line && <span className={s.badge} data-sample={!!market.simulated}>
        {market.simulated ? 'Simulated reference' : valid ? 'Reference entered' : 'No comparison'}
      </span>}>
      Compare the selling price per unit with a comparable estimate in florins.
    </PanelHeader>
    {!line ? <p className={s.note}>Add an item for sale to compare its price.</p> : <>
      <label className={s.marketChoice}>Item
        <select value={selected} onChange={event => setChosen(Number(event.target.value))}>
          {indices.map(index => <option key={index} value={index}>{itemName(bill.lines[index], index)}</option>)}
        </select>
      </label>
      <div className={s.compare}>
        <div><small>DEMAC price</small><b>{money(price)}</b></div>
        <div><small>{market.simulated ? 'Sample reference' : 'Market reference'}</small>
          <b>{money(valid?.referencePrice)}</b></div>
        <div><small>Difference</small>{valid ? <><b className={s.marketResult}>
          {valid.position === 'equal' ? 'Same price' : percent(valid.differenceBps < 0n ? -valid.differenceBps : valid.differenceBps) + ' ' + position}
        </b><small>{valid.difference > 0n ? '+' : ''}{money(valid.difference)}</small></> : <b>—</b>}</div>
      </div>
      {valid && <p className={s.source}>Source · {market.source} · {market.date}</p>}
      <details className={s.referenceDetails} key={selected}>
        <summary>{line.market ? 'Edit reference' : 'Enter market reference'}</summary>
        <div className={s.referenceFields}>
          <label>Reference price (Afl/unit)<input inputMode="decimal" maxLength={16} value={market.price}
            onChange={event => editMarket({ price: event.target.value })} /></label>
          <label>Estimate source<input value={market.source} maxLength={240}
            onChange={event => editMarket({ source: event.target.value })} /></label>
          <label>Estimate date<input type="date" value={market.date}
            onChange={event => editMarket({ date: event.target.value })} /></label>
          <label className={s.check}><input type="checkbox" checked={!!market.simulated}
            onChange={event => editMarket({ simulated: event.target.checked })} />Simulated reference</label>
        </div>
      </details>
      {price == null && <p className={s.note}>Enter the cost, percentages and a valid price to compare this item.</p>}
      {comparison?.status === 'incomplete' && <p className={s.note}>Enter the estimate price, source and date.</p>}
      {comparison?.status === 'invalid' && <p className={s.note}>Check the reference price and date. Enter an amount greater than zero with up to two decimal places.</p>}
      <p className={s.marketNote}><ChargeIcon name="info" />Dated estimates entered for {captured} of {indices.length} items for sale (excluding simulations).</p>
    </>}
  </section>;
}

export function PricePurchaseAnalysis({ bill, results: original, summary: base, forecast, editItem, updateLine }: Props) {
  const [showOffer, setShowOffer] = useState(!!forecast.summary);
  const offer = showOffer ? forecast.summary : null;
  const summary = offer ?? base;
  const results = offer ? forecast.results : original;
  const invalidIndex = forecast.errors.findIndex(Boolean);
  const { totals, analysis, finalCount, suggestedCount, internalCount, pendingLines } = summary;
  const { purchase, purchasePendingLines, negativeOperationsLines } = analysis;
  const count = finalCount + suggestedCount;
  const hasSales = count > 0;
  const hasCosts = bill.lines.length > purchasePendingLines.length;
  const salesPartial = pendingLines.length > 0;
  const costsPartial = purchasePendingLines.length > 0;
  const importRatesVary = bill.lines.some(line => line.importOverride !== null && line.importOverride !== bill.generalImport);
  const negativeNames = negativeOperationsLines.map(number => itemName(bill.lines[number - 1], number - 1));
  const needsReview = negativeNames.length > 0 || analysis.operationsShortfall > 0n;
  const showUnits = analysis.productUnits !== null && !salesPartial;
  const salesScope = showUnits
    ? analysis.productUnits!.toLocaleString('en-US') + (analysis.productUnits === 1n ? ' unit' : ' units')
    : count + (count === 1 ? ' priced item' : ' priced items');
  const opPercent = percent(percentOf(totals.operations, totals.sales));
  const targetPercent = percent(percentOf(analysis.operationsTarget, totals.sales));
  let verdict = 'The forecast meets the operations target';
  if (negativeNames.length > 0) verdict = negativeNames.length === 1 ? 'Review ' + negativeNames[0] : 'Review ' + negativeNames.length + ' items';
  else if (needsReview) verdict = 'Operations fall short of the target';
  else if (!hasSales) verdict = 'Enter selling prices for items';
  else if (salesPartial || costsPartial) verdict = 'Complete the missing information';
  const purchaseNote = costsPartial ? 'Costs pending on lines ' + purchasePendingLines.join(', ') + '.' : 'Cost delivered to the warehouse';
  const salesNote = salesPartial ? 'Partial forecast · pending lines ' + pendingLines.join(', ') : 'At suggested prices';
  const purchaseLines = [
    ['Merchandise in florins', purchase.converted], ['Bank fee', purchase.wire],
    ['Import and shipping', purchase.shipping],
  ] as const;
  const imported = bill.currency === 'USD';
  const currency = imported ? 'USD' : 'Afl';

  return <div className={s.analysis}>
    {forecast.summary && <div className={s.scenario}>
      <div role="group" aria-label="Sales scenario">
        <button aria-pressed={!offer} onClick={() => setShowOffer(false)}>Regular price</button>
        <button aria-pressed={!!offer} onClick={() => setShowOffer(true)}>Discounted</button>
      </div>
      <span>{salesPartial ? 'Partial discount' : 'Total discount'} <b>{money(base.totals.sales - forecast.summary.totals.sales)}</b></span>
    </div>}
    {invalidIndex >= 0 && <div className={s.scenario}>
      <span role="status">Regular prices are shown. Check the discounted price on line {invalidIndex + 1}.</span>
      <button onClick={() => editItem(invalidIndex)}>Review item</button>
    </div>}
    <div className={s.kpis}>
      <Kpi icon={<InventoryIcon name="package" />} tone="blue"
        label={costsPartial && hasCosts ? 'Estimated investment (partial)' : 'Estimated investment'}
        value={hasCosts ? purchase.landed : null} detail={purchaseNote} />
      <Kpi icon={<ChartIcon name="sales" />} tone="indigo"
        label={salesPartial && hasSales ? 'Projected sales (partial)' : 'Projected sales'}
        value={hasSales ? totals.sales : null} detail={hasSales && !salesPartial ? salesNote + ' · ' + money(analysis.recommendedSales) : salesNote} />
      <Kpi icon={<ChartIcon name="margin" />} tone="teal" label={salesPartial && hasSales ? 'Gross margin (partial)' : 'Gross margin'}
        value={hasSales ? analysis.grossMargin : null} detail={hasSales ? percent(percentOf(analysis.grossMargin, totals.sales)) + ' of projected sales' : 'Sales less cost of goods sold'} />
      <Kpi icon={<ChargeIcon name="money" />} tone="green" label={salesPartial && hasSales ? 'Projected profit (partial)' : 'Projected profit'}
        value={hasSales ? totals.profit : null} detail={hasSales ? 'Target reserve · ' + percent(percentOf(totals.profit, totals.sales)) + ' of sales' : 'Reserve per item'} />
    </div>

    <div className={s.analysisGrid}>
      <section className={s.panel}>
        <PanelHeader icon={<ChartIcon name="chart" />} title="Sales Allocation">
          {hasSales ? (salesPartial ? 'Partial forecast' : 'Forecast') + ' in florins for ' + salesScope + '.' : 'Complete the sales details to see the allocation.'}
        </PanelHeader>
        {hasSales && <>
          {totals.sales > 0n && totals.operations >= 0n
            ? <div className={s.bar} aria-hidden="true">{funds.map(([key, , color]) =>
              <span key={key} style={{ flexGrow: Number(totals[key]), background: color }} />)}</div>
            : <p className={s.note}>{totals.sales === 0n ? 'The total price is zero. Sales percentages cannot be calculated.' : 'Reserves exceed sales. The operations deficit appears as a negative amount.'}</p>}
          <div className={s.legend}>{funds.map(([key, name, color]) => <div key={key}>
            <span className={s.fundName}><i style={{ background: color }} />{name}</span>
            <b data-negative={totals[key] < 0n}>{amount(totals[key])}</b><small>{percent(percentOf(totals[key], totals.sales))}</small>
          </div>)}</div>
        </>}
      </section>
      <section className={s.decision} data-tone={needsReview ? 'warning' : hasSales && !salesPartial && !costsPartial ? 'success' : 'neutral'}>
        <div className={s.decisionLabel}>{needsReview ? <InventoryIcon name="warning" /> : <ChargeIcon name={hasSales ? 'check' : 'info'} />}Purchase Assessment</div>
        <h2>{verdict}</h2>
        {negativeNames.length > 0 && <p>{negativeNames.join(', ')}. The selling price leaves a negative balance after reserves.</p>}
        {hasSales && <div className={s.decisionFoot}>
          <div><small>{salesPartial ? 'Subtotal operations' : 'Batch operations'}</small><strong>{opPercent} <span>/ target {targetPercent}</span></strong></div>
          <div><small>Shortfall</small><strong>{money(analysis.operationsShortfall)}</strong></div>
        </div>}
      </section>
    </div>

    <section className={s.panel}>
      <PanelHeader title="Item Pricing" icon={<ChargeIcon name="grid" />} badge={hasSales && <span className={s.badge}>{salesScope}</span>}>
        {offer ? 'Unit prices include all entered discounts. Select an item to edit its price.' :
          'Amounts are per unit. Enter a final price or leave it blank to use the suggested price.'}
      </PanelHeader>
      <div className={s.tableScroll}><table className={s.table}>
        <thead><tr>{['Item', 'Qty.', 'Supplier · ' + currency, 'Landed cost · Afl', 'Suggested · Afl', offer ? 'Discounted · Afl' : 'Selling price · Afl', 'Operations · Afl'].map(name => <th scope="col" key={name}>{name}</th>)}</tr></thead>
        <tbody>{bill.lines.map((line, index) => {
          const { cost, quote } = results[index];
          const name = itemName(line, index);
          return <tr key={index}>
            <th scope="row"><button type="button" className={s.model} aria-label={'Edit ' + name} onClick={() => editItem(index)}>
              <i>{line.use === 'product' ? <ChargeIcon name="air" /> : <InventoryIcon name={line.use === 'tool' ? 'tool' : 'package'} />}</i>{name}
            </button></th>
            <td>{line.quantity || '—'}</td><td>{cost ? amount(cost.cost) : line.unitCost || '—'}</td>
            <td>{cost ? amount(cost.landed) : '—'}</td><td>{quote ? amount(quote.recommended) : '—'}</td>
            <td>{!sellable(line.use) ? 'Internal use' : offer ?
              <span className={line.discountPrice?.trim() ? s.discounted : undefined}>{quote?.allocation ? amount(quote.allocation.price) : '—'}</span>
              : <input className={s.salePrice} data-auto={!line.finalPrice.trim()} inputMode="decimal" maxLength={16}
              aria-label={'Final price for ' + name + ' (Afl)'} title="Leave blank to use the suggested price."
              placeholder={quote ? amount(quote.recommended) : '—'} value={line.finalPrice}
              onChange={event => updateLine(index, { finalPrice: event.target.value })} />}</td>
            <td className={s.operation} data-negative={quote?.allocation && quote.allocation.operations < 0n}>
              {quote?.allocation ? amount(quote.allocation.operations) : '—'}
            </td>
          </tr>;
        })}</tbody>
      </table></div>
      <footer className={s.tableFoot}>
        <span>Supplier{costsPartial ? ' (partial)' : ''} <b>{hasCosts ? currency + ' ' + amount(purchase.supplier) : '—'}</b></span>
        {imported && <><span>Exchange rate <b>1 USD = 1.80 Afl</b></span><span>Bank <b>{bill.wire.trim() ? bill.wire + '%' : 'Pending'}</b></span>
          <span>Import and shipping <b>{bill.generalImport.trim() ? bill.generalImport + '% default' : 'Pending'}{importRatesVary && ' · item overrides'}</b></span></>}
      </footer>
      {(salesPartial || costsPartial || internalCount > 0) && <div className={s.tableNotes}>
        {salesPartial && <p>Sales forecast pending for lines {pendingLines.join(', ')}.</p>}
        {costsPartial && <p>{purchaseNote}</p>}
        {internalCount > 0 && <p>{internalCount} {internalCount === 1 ? 'internal-use item included' : 'internal-use items included'} only in the purchase cost.</p>}
      </div>}
    </section>

    <div className={s.bottom}>
      <section className={s.panel}>
        <PanelHeader title="Purchase Cost" icon={<InventoryIcon name="package" />}>
          {imported ? 'Import charges apply to merchandise and bank fees.' : 'Local purchase in florins.'}{costsPartial && ' Costs pending on lines ' + purchasePendingLines.join(', ') + '.'}
        </PanelHeader>
        <dl className={s.costLines}>{purchaseLines.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{hasCosts ? amount(value) : '—'}</dd></div>)}
          {purchase.rounding !== 0n && <div><dt>Rounding adjustment</dt><dd>{amount(purchase.rounding)}</dd></div>}
          <div className={s.total}><dt>Estimated landed cost{costsPartial && ' (partial)'}</dt><dd>{money(hasCosts ? purchase.landed : null)}</dd></div>
        </dl>
      </section>
      <MarketPanel bill={bill} results={results} updateLine={updateLine} />
    </div>
  </div>;
}
