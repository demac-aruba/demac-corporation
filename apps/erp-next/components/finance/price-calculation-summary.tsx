import { amount, type BillDraft, type discountForecast, type summarizeBill } from '../../lib/supplier-bill-draft';
import { ChargeIcon } from '../scheduling/appointment-charge-icons';
import s from './price-calculator.module.css';

const funds = [
  ['marketing', 'Marketing'],
  ['profit', 'Ganancia prevista'],
  ['operations', 'Operaciones'],
  ['taxes', 'Impuesto sobre venta'],
  ['restock', 'Reposición de stock'],
] as const;
const comparison = [['sales', 'Venta proyectada'], ...funds] as const;
type Summary = ReturnType<typeof summarizeBill>;

function ForecastComparison({ base, offer }: { base: Summary; offer: Summary }) {
  const negative = offer.analysis.negativeOperationsLines;
  return <>
    <div className={s.scroll}>
      <table className={s.comparison} aria-label="Pronóstico de venta en florines">
        <thead><tr><th scope="col">Escenario · Afl</th>{comparison.map(([key, label]) =>
          <th key={key} scope="col">{label}{key === 'taxes' && ' · ' + (base.salesTaxBps / 100).toLocaleString('es') + '%'}</th>)}</tr></thead>
        <tbody>{(['Precio normal', 'Con descuento', 'Diferencia'] as const).map((label, i) =>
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
      Con descuento, operaciones queda en negativo en {negative.length === 1 ? 'la línea' : 'las líneas'} {negative.join(', ')}.
      {offer.totals.operations < 0n && ' Faltan Afl ' + amount(-offer.totals.operations) + ' para cubrir las reservas del ' + (offer.pendingLines.length ? 'subtotal.' : 'lote.')}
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
        <h2 id="price-summary-heading"><ChargeIcon name="grid" />Resumen de toda la mercancía</h2>
        {hasSales && <p className={s.inputHelp}>
          {finalCount + suggestedCount === 1 ? '1 artículo' : (finalCount + suggestedCount) + ' artículos'}
          {' · '}{finalCount} con precio final · {suggestedCount} con precio sugerido
          {offer && ' · ' + forecast.count + ' con descuento'}
        </p>}
      </div>
      {hasSales && <div className={s.projectedSales}>
        <span>{offer ? 'Descuento total' : 'Venta proyectada'}{partial && ' · parcial'}</span>
        <strong>Afl {amount(offer ? totals.sales - offer.totals.sales : totals.sales)}</strong>
      </div>}
    </header>
    <div className={s.summaryBody}>
      {offer ? <ForecastComparison base={summary} offer={offer} /> : hasSales && <dl className={s.summaryFunds}>
        {funds.map(([key, label]) => <div key={key} data-fund={key}>
          <dt>{label}{key === 'taxes' && ' · ' + (summary.salesTaxBps / 100).toLocaleString('es') + '%'}</dt><dd data-negative={totals[key] < 0n}>Afl {amount(totals[key])}</dd>
        </div>)}
      </dl>}
      {invalid.length > 0 && <p role="status" className={s.deficit}><ChargeIcon name="info" />
        Revisa el precio con descuento en {invalid.length === 1 ? 'la línea' : 'las líneas'} {invalid.join(', ')}. Solo se muestra el escenario sin descuentos.
      </p>}
      {partial && <p className={s.pending}>
        <ChargeIcon name="info" />
        {hasSales ? 'Resumen parcial. ' : ''}
        {pendingLines.length === 1 ? 'Revisa los datos de la línea ' : 'Revisa los datos de las líneas '}
        {pendingLines.join(', ')} para incluir {pendingLines.length === 1 ? 'su importe' : 'sus importes'} en la venta.
      </p>}
      {hasCosts && <dl className={s.purchaseBreakdown} aria-label="Desglose de la inversión">
        <div><dt>Pago al proveedor</dt><dd>Afl {amount(purchase.converted)}
          {bill.currency === 'USD' && <small>USD {amount(purchase.supplier)}</small>}</dd></div>
        <div><dt>Comisión bancaria / wire</dt><dd>Afl {amount(purchase.wire)}</dd></div>
        <div><dt>Importación + envío</dt><dd>Afl {amount(purchase.shipping)}</dd></div>
        {purchase.rounding !== 0n && <div><dt>Ajuste por redondeo</dt><dd>Afl {amount(purchase.rounding)}</dd></div>}
        <div><dt>Inversión {costsPartial ? 'parcial' : 'total'}</dt><dd>Afl {amount(purchase.landed)}</dd></div>
      </dl>}
      {costsPartial && <p className={s.pending}><ChargeIcon name="info" />
        {hasCosts ? 'Inversión parcial. ' : ''}Faltan costos válidos en {purchasePendingLines.length === 1 ? 'la línea' : 'las líneas'} {purchasePendingLines.join(', ')}.
      </p>}
      {internalCount > 0 && <p className={s.hint}>
        {internalCount === 1 ? '1 artículo de uso interno figura' : internalCount + ' artículos de uso interno figuran'} solo en los totales de compra.
      </p>}
    </div>
  </section>;
}
