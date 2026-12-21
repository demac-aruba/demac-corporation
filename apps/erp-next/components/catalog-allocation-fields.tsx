'use client';

import { catalogPricePreview, policyValues, salesTaxBpsOn, scaledText, type RuleDraft } from '@/lib/catalog-allocation';
import { money } from './commercial/accounting-model';
import styles from './service-catalog-workspace.module.css';

export function CatalogAllocationFields({ draft, change, price, priceMode, physicalProduct, setPrice }: {
  draft: RuleDraft; change: (draft: RuleDraft) => void; price: string; priceMode: string; physicalProduct: boolean; setPrice: (value: string) => void;
}) {
  const fixed = ['fixed', 'per_unit'].includes(priceMode);
  const isZero = (field: string) => /^0+(?:[.,]0+)?$/.test(field.trim());
  const noCosts = [draft.equipment, draft.materials, draft.consumables].every(isZero);
  const serviceOnly = !physicalProduct && noCosts;
  let preview, error = '';
  try {
    const rule = policyValues(draft);
    if (!physicalProduct) rule.unitConsumablesCostCents = 0;
    preview = catalogPricePreview(rule, fixed ? price : '');
  }
  catch (cause) { error = cause instanceof Error ? cause.message : 'Check the amounts.'; }
  const input = (key: 'profit'|'marketing'|'operations'|'equipment'|'materials'|'consumables', label: string) => (
    <label className={styles.field}><span>{label}</span>
      <input className={styles.input} inputMode="decimal" value={draft[key]} onChange={event => change({ ...draft, [key]: event.target.value })} />
    </label>
  );
  return <div className={styles.policyFields}>
    {physicalProduct ? <>
      <p>Enter the landed replacement cost per unit in Aruba. Include shipping and import charges only once. Enter zero for categories that do not apply.</p>
      <div className={styles.grid3}>
        {input('equipment', 'Equipment and products (Afl)')}{input('materials', 'Measured materials (Afl)')}
        {input('consumables', 'Billable supplies (Afl)')}
      </div>
      {noCosts && <label className={styles.checkbox}><input type="checkbox" checked={draft.confirmedZeroCost}
        onChange={e => change({ ...draft, confirmedZeroCost: e.target.checked })} />I confirm that the replacement cost for this product is zero.</label>}
    </> : serviceOnly ? <p>Operations covers wages and other service expenses.</p> : <div className={styles.policyPreview}>
      <strong>Existing service costs</strong>
      <p>Equipment Afl {draft.equipment} · Materials Afl {draft.materials} · Supplies Afl {draft.consumables}</p>
      {!isZero(draft.consumables) && <>
        <p className={styles.error}>Remove general supplies before updating this rule. They are replenished at dispatch.</p>
        {(!isZero(draft.equipment) || !isZero(draft.materials)) &&
          <button type="button" className={styles.button} onClick={() => change({ ...draft, consumables: '0' })}>Remove supplies only</button>}
      </>}
      <button type="button" className={styles.button} onClick={() => change({
        ...draft, equipment: '0', materials: '0', consumables: '0', removeServiceCosts: true,
      })}>Remove service costs</button>
    </div>}
    {serviceOnly && draft.removeServiceCosts && <p role="status">Saving will remove the previously assigned costs from this service.</p>}
    <p>Global sales tax · <strong>{(salesTaxBpsOn() / 100).toLocaleString('en-US')} %</strong></p>
    <div className={styles.grid2}>
      {input('profit', 'Profit reserve (%)')}{input('marketing', 'Marketing (%)')}
    </div>
    <div className={styles.grid2}>
      <label className={styles.field}><span>Operations</span><select className={styles.select} value={draft.operationsMode}
        onChange={event => change({ ...draft, operationsMode: event.target.value === 'target' ? 'target' : 'residual' })}>
        <option value="residual">Use the remaining balance</option><option value="target">Set a target percentage</option>
      </select></label>
      {draft.operationsMode === 'target' && input('operations', 'Operations target (%)')}
    </div>
    {preview && <div className={styles.policyPreview}>
      {serviceOnly ? <strong>Service allocation{preview.breakdown && ' · ' + money(preview.breakdown.price)}</strong> : preview.suggestedCents !== null ? <>
        <strong>{draft.operationsMode === 'target' ? 'Suggested price' : 'Reference price without a minimum operations allocation'} · {money(preview.suggestedCents)}</strong>
        {fixed && preview.suggestedCents <= 100000000 && <button type="button" className={styles.button}
          onClick={() => setPrice(scaledText(preview.suggestedCents!))}>Use this price</button>}
      </> : <p>{preview.cost ? 'The percentages use the entire price. Adjust the targets to cover replacement costs.' : 'When replacement cost is zero, use the item or service rate to set the price.'}</p>}
      {!fixed && <p>This line uses the BTU rate or the estimate price. Allocations use the final invoiced amount.</p>}
      {preview.breakdown && <>
        <dl className={styles.policyAmounts} style={serviceOnly ? { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } : undefined}>
          {!serviceOnly && <>
            <div><dt>Final price</dt><dd>{money(preview.breakdown.price)}</dd></div>
            <div><dt>Replacement</dt><dd>{money(preview.cost)}</dd></div>
          </>}
          <div><dt>Taxes</dt><dd>{money(preview.breakdown.tax)}</dd></div>
          <div><dt>Marketing</dt><dd>{money(preview.breakdown.marketing)}</dd></div>
          <div><dt>Profit reserve</dt><dd>{money(preview.breakdown.profit)}</dd></div>
          <div><dt>Available for operations{preview.breakdown.price > 0 && ' · ' +
            (100 * preview.breakdown.available / preview.breakdown.price).toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%'}</dt>
            <dd>{money(preview.breakdown.available)}</dd></div>
        </dl>
        {preview.breakdown.difference !== null && <p className={preview.breakdown.difference < 0 ? styles.error : undefined}>
          Operations target {money(preview.breakdown.target!)} · {preview.breakdown.difference < 0 ? 'Shortfall' : 'Surplus'} {money(Math.abs(preview.breakdown.difference))}.
        </p>}
        {preview.breakdown.available < 0 && <p className={styles.error}>The final price does not cover the allocated amounts.</p>}
      </>}
    </div>}
    {error && <p>{error}</p>}
    {(!serviceOnly || draft.removeServiceCosts) && <label className={styles.field}><span>{serviceOnly ? 'Allocation note (optional)' : 'Cost source or reason for change'}</span>
      <input className={styles.input} maxLength={500} value={draft.reason} onChange={e => change({ ...draft, reason:e.target.value })} /></label>}
  </div>;
}
