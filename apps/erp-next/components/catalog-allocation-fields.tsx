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
  catch (cause) { error = cause instanceof Error ? cause.message : 'Revisa los importes.'; }
  const input = (key: 'profit'|'marketing'|'operations'|'equipment'|'materials'|'consumables', label: string) => (
    <label className={styles.field}><span>{label}</span>
      <input className={styles.input} inputMode="decimal" value={draft[key]} onChange={event => change({ ...draft, [key]: event.target.value })} />
    </label>
  );
  return <div className={styles.policyFields}>
    <p>Introduce el costo unitario a reponer, puesto en Aruba. Incluye transporte e importación una sola vez. Usa cero en los destinos que no correspondan.</p>
    <div className={physicalProduct ? styles.grid3 : styles.grid2}>
      {input('equipment', 'Equipos y productos (Afl)')}{input('materials', 'Materiales medibles (Afl)')}
      {physicalProduct && input('consumables', 'Insumos facturables (Afl)')}
    </div>
    {!physicalProduct && <p>Los insumos de uso general se reponen al despacharlos a la van. No se cargan por servicio.</p>}
    {priorSupply && <p className={styles.error}>Revisa el costo anterior de insumos antes de guardar la regla.
      <button type="button" className={styles.button} onClick={() => change({ ...draft, consumables: '0' })}>
        Quitar insumos de esta regla
      </button></p>}
    {physicalProduct && ['equipment','materials','consumables'].every(k => /^0+(?:[.,]0+)?$/.test(String(draft[k as keyof RuleDraft]).trim())) && <label className={styles.checkbox}><input type="checkbox" checked={draft.confirmedZeroCost}
      onChange={e => change({ ...draft, confirmedZeroCost: e.target.checked })} />Confirmo que este producto tiene costo de reposición cero.</label>}
    <p>Impuesto global sobre ventas · <strong>{(salesTaxBpsOn() / 100).toLocaleString('es-AW')} %</strong></p>
    <div className={styles.grid2}>
      {input('profit', 'Reserva de ganancia (%)')}{input('marketing', 'Marketing (%)')}
    </div>
    <div className={styles.grid2}>
      <label className={styles.field}><span>Operaciones</span><select className={styles.select} value={draft.operationsMode}
        onChange={event => change({ ...draft, operationsMode: event.target.value === 'target' ? 'target' : 'residual' })}>
        <option value="residual">Dejar el saldo disponible</option><option value="target">Definir un porcentaje objetivo</option>
      </select></label>
      {draft.operationsMode === 'target' && input('operations', 'Objetivo de operaciones (%)')}
    </div>
    {preview && <div className={styles.policyPreview}>
      {preview.suggestedCents !== null ? <>
        <strong>{draft.operationsMode === 'target' ? 'Precio sugerido' : 'Precio de referencia sin mínimo de operaciones'} · {money(preview.suggestedCents)}</strong>
        {fixed && preview.suggestedCents <= 100000000 && <button type="button" className={styles.button}
          onClick={() => setPrice(scaledText(preview.suggestedCents!))}>Usar este precio</button>}
      </> : <p>{preview.cost ? 'Los porcentajes ocupan el precio completo. Revisa los objetivos para cubrir la reposición.' : 'Sin costo de reposición, define el precio según la tarifa del artículo o servicio.'}</p>}
      {!fixed && <p>El precio de esta línea se determina por la tarifa por BTU o al cotizar. La distribución usa el importe final facturado.</p>}
      {preview.breakdown && <>
        <dl className={styles.policyAmounts}>
          {([['Precio final', preview.breakdown.price], ['Reposición', preview.cost], ['Impuestos', preview.breakdown.tax],
            ['Marketing', preview.breakdown.marketing], ['Ganancia', preview.breakdown.profit],
            ['Disponible para operaciones', preview.breakdown.available]] as const).map(([label,value]) =>
              <div key={label}><dt>{label}</dt><dd>{money(value)}</dd></div>)}
        </dl>
        {preview.breakdown.difference !== null && <p className={preview.breakdown.difference < 0 ? styles.error : undefined}>
          Objetivo de operaciones {money(preview.breakdown.target!)} · {preview.breakdown.difference < 0 ? 'Faltante' : 'Excedente'} {money(Math.abs(preview.breakdown.difference))}.
        </p>}
        {preview.breakdown.available < 0 && <p className={styles.error}>El precio final no cubre la reposición y las reservas de este artículo.</p>}
      </>}
    </div>}
    {error && <p>{error}</p>}
    <label className={styles.field}><span>Fuente de costos o motivo del cambio</span>
      <input className={styles.input} maxLength={500} value={draft.reason} onChange={e => change({ ...draft, reason:e.target.value })} /></label>
  </div>;
}
