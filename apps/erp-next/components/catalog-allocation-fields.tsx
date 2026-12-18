'use client';

import { catalogPricePreview, policyValues, salesTaxBpsOn, scaledText, type RuleDraft } from '@/lib/catalog-allocation';
import { money } from './commercial/accounting-model';
import styles from './service-catalog-workspace.module.css';

export function CatalogAllocationFields({ draft, change, price, priceMode, physicalProduct, setPrice }: {
  draft: RuleDraft; change: (draft: RuleDraft) => void; price: string; priceMode: string; physicalProduct: boolean; setPrice: (value: string) => void;
}) {
  const fixed = ['fixed', 'per_unit'].includes(priceMode);
  const priorSupply = !physicalProduct && !/^0+(?:[.,]0+)?$/.test(draft.consumables.trim());
  let preview, error = '';
  try { preview = catalogPricePreview(policyValues(draft), fixed ? price : ''); }
  catch (cause) { error = cause instanceof Error ? cause.message : 'Check the amounts.'; }
  const input = (key: 'profit'|'marketing'|'operations'|'equipment'|'materials'|'consumables', label: string) => (
    <label className={styles.field}><span>{label}</span>
      <input className={styles.input} inputMode="decimal" value={draft[key]} onChange={event => change({ ...draft, [key]: event.target.value })} />
    </label>
  );
  return <div className={styles.policyFields}>
    <p>Enter the landed replacement cost per unit in Aruba. Include shipping and import charges only once. Enter zero for categories that do not apply.</p>
    <div className={physicalProduct ? styles.grid3 : styles.grid2}>
      {input('equipment', 'Equipment and products (Afl)')}{input('materials', 'Measured materials (Afl)')}
      {physicalProduct && input('consumables', 'Billable supplies (Afl)')}
    </div>
    {!physicalProduct && <p>General supplies are replenished when issued to the van. They are not charged per service.</p>}
    {priorSupply && <p className={styles.error}>Review the previous supply cost before saving this rule.
      <button type="button" className={styles.button} onClick={() => change({ ...draft, consumables: '0' })}>
        Remove supplies from this rule
      </button></p>}
    {physicalProduct && ['equipment','materials','consumables'].every(k => /^0+(?:[.,]0+)?$/.test(String(draft[k as keyof RuleDraft]).trim())) && <label className={styles.checkbox}><input type="checkbox" checked={draft.confirmedZeroCost}
      onChange={e => change({ ...draft, confirmedZeroCost: e.target.checked })} />I confirm that the replacement cost for this product is zero.</label>}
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
      {preview.suggestedCents !== null ? <>
        <strong>{draft.operationsMode === 'target' ? 'Suggested price' : 'Reference price without a minimum operations allocation'} · {money(preview.suggestedCents)}</strong>
        {fixed && preview.suggestedCents <= 100000000 && <button type="button" className={styles.button}
          onClick={() => setPrice(scaledText(preview.suggestedCents!))}>Use this price</button>}
      </> : <p>{preview.cost ? 'The percentages use the entire price. Adjust the targets to cover replacement costs.' : 'When replacement cost is zero, use the item or service rate to set the price.'}</p>}
      {!fixed && <p>This line uses the BTU rate or the estimate price. Allocations use the final invoiced amount.</p>}
      {preview.breakdown && <>
        <dl className={styles.policyAmounts}>
          {([['Final price', preview.breakdown.price], ['Replacement', preview.cost], ['Taxes', preview.breakdown.tax],
            ['Marketing', preview.breakdown.marketing], ['Profit', preview.breakdown.profit],
            ['Available for operations', preview.breakdown.available]] as const).map(([label,value]) =>
              <div key={label}><dt>{label}</dt><dd>{money(value)}</dd></div>)}
        </dl>
        {preview.breakdown.difference !== null && <p className={preview.breakdown.difference < 0 ? styles.error : undefined}>
          Operations target {money(preview.breakdown.target!)} · {preview.breakdown.difference < 0 ? 'Shortfall' : 'Surplus'} {money(Math.abs(preview.breakdown.difference))}.
        </p>}
        {preview.breakdown.available < 0 && <p className={styles.error}>The final price does not cover replacement costs and reserves for this item.</p>}
      </>}
    </div>}
    {error && <p>{error}</p>}
    <label className={styles.field}><span>Cost source or reason for change</span>
      <input className={styles.input} maxLength={500} value={draft.reason} onChange={e => change({ ...draft, reason:e.target.value })} /></label>
  </div>;
}
