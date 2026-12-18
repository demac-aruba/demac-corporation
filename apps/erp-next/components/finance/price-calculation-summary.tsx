import { amount, type BillDraft, type discountForecast, type summarizeBill } from '../../lib/supplier-bill-draft';
import { ChargeIcon } from '../scheduling/appointment-charge-icons';
import s from './price-calculator.module.css';

const funds = [
  ['marketing', 'Marketing'],
  ['profit', 'Projected profit'],
  ['operations', 'Operations'],
  ['taxes', 'Sales tax'],
  ['restock', 'Stock replenishment'],
] as const;
const comparison = [['sales', 'Projected sales'], ...funds] as const;
type Summary = ReturnType<typeof summarizeBill>;

function ForecastComparison({ base, offer }: { base: Summary; offer: Summary }) {
  const negative = offer.analysis.negativeOperationsLines;
  return <>
    <div className={s.scroll}>
      <table className={s.comparison} aria-label="Sales forecast in florins">
        <thead><tr><th scope="col">Scenario · Afl</th>{comparison.map(([key, label]) =>
          <th key={key} scope="col">{label}{key === 'taxes' && ' · ' + (base.salesTaxBps / 100).toLocaleString('en-US') + '%'}</th>)}</tr></thead>
        <tbody>{(['Regular price', 'Discounted', 'Difference'] as const).map((label, i) =>
          <tr key={label}><th scope="row">{label}</th>{comparison.map(([key]) => {
            const delta = offer.totals[key] - base.totals[key];
            const value = i === 0 ? base.totals[key] : i === 1 ? offer.totals[key] : delta;
            return <td key={key} data-negative={key === 'operations' && i !== 2 && value < 0n}>
              {i === 2 && delta > 0n ? '+' : ''}{amount(value)}
            </td>;
          })}</tr>
        )}</tbody>
      </table>
    </div>
    {negative.length > 0 && <p role="status" className={s.deficit}>
      <ChargeIcon name="info" />
      The discount leaves a negative operations balance on {negative.length === 1 ? 'line' : 'lines'} {negative.join(', ')}.
      {offer.totals.operations < 0n && ' Shortfall of Afl ' + amount(-offer.totals.operations) + ' to cover the reserves for the ' + (offer.pendingLines.length ? 'subtotal.' : 'batch.')}
    </p>}
  </>;
}

export function PriceCalculationSummary({ summary, forecast, bill }: {
  summary: Summary; forecast: ReturnType<typeof discountForecast>; bill: BillDraft;
}) {
  const { totals, finalCount, suggestedCount, pendingLines, internalCount, analysis } = summary;
  const { purchase, purchasePendingLines } = analysis;
  const hasSales = finalCount + suggestedCount > 0;
  const partial = pendingLines.length > 0;
  const costsPartial = purchasePendingLines.length > 0;
  const hasCosts = bill.lines.length > purchasePendingLines.length;
  const offer = forecast.summary;
  const invalid = forecast.errors.flatMap((error, index) => error ? [index + 1] : []);

  return <section className={s.panel} aria-labelledby="price-summary-heading">
    <header className={s.bar}>
      <div>
        <h2 id="price-summary-heading"><ChargeIcon name="grid" />Merchandise Summary</h2>
        {hasSales && <p className={s.inputHelp}>
          {finalCount + suggestedCount === 1 ? '1 item' : (finalCount + suggestedCount) + ' items'}
          {' · '}{finalCount} with a final price · {suggestedCount} using the suggested price
          {offer && ' · ' + forecast.count + ' discounted'}
        </p>}
      </div>
      {hasSales && <div className={s.projectedSales}>
        <span>{offer ? 'Total discount' : 'Projected sales'}{partial && ' · partial'}</span>
        <strong>Afl {amount(offer ? totals.sales - offer.totals.sales : totals.sales)}</strong>
      </div>}
    </header>
    <div className={s.summaryBody}>
      {offer ? <ForecastComparison base={summary} offer={offer} /> : hasSales && <dl className={s.summaryFunds}>
        {funds.map(([key, label]) => <div key={key} data-fund={key}>
          <dt>{label}{key === 'taxes' && ' · ' + (summary.salesTaxBps / 100).toLocaleString('en-US') + '%'}</dt><dd data-negative={totals[key] < 0n}>Afl {amount(totals[key])}</dd>
        </div>)}
      </dl>}
      {invalid.length > 0 && <p role="status" className={s.deficit}><ChargeIcon name="info" />
        Check the discounted price on {invalid.length === 1 ? 'line' : 'lines'} {invalid.join(', ')}. Only regular prices are shown.
      </p>}
      {partial && <p className={s.pending}>
        <ChargeIcon name="info" />
        {hasSales ? 'Partial summary. ' : ''}
        {pendingLines.length === 1 ? 'Check line ' : 'Check lines '}
        {pendingLines.join(', ')} to include {pendingLines.length === 1 ? 'its amount' : 'their amounts'} in the sales total.
      </p>}
      {hasCosts && <dl className={s.purchaseBreakdown} aria-label="Investment breakdown">
        <div><dt>Supplier payment</dt><dd>Afl {amount(purchase.converted)}
          {bill.currency === 'USD' && <small>USD {amount(purchase.supplier)}</small>}</dd></div>
        <div><dt>Bank transfer fee</dt><dd>Afl {amount(purchase.wire)}</dd></div>
        <div><dt>Import and shipping</dt><dd>Afl {amount(purchase.shipping)}</dd></div>
        {purchase.rounding !== 0n && <div><dt>Rounding adjustment</dt><dd>Afl {amount(purchase.rounding)}</dd></div>}
        <div><dt>{costsPartial ? 'Partial investment' : 'Total investment'}</dt><dd>Afl {amount(purchase.landed)}</dd></div>
      </dl>}
      {costsPartial && <p className={s.pending}><ChargeIcon name="info" />
        {hasCosts ? 'Partial investment. ' : ''}Missing or invalid costs on {purchasePendingLines.length === 1 ? 'line' : 'lines'} {purchasePendingLines.join(', ')}.
      </p>}
      {internalCount > 0 && <p className={s.hint}>
        {internalCount === 1 ? '1 internal-use item is included' : internalCount + ' internal-use items are included'} only in purchase totals.
      </p>}
    </div>
  </section>;
}
