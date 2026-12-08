export type CatalogPolicyValues = {
  taxBps: number;
  profitBps: number;
  marketingBps: number;
  operationsBps?: number | null;
  unitEquipmentCostCents: number;
  unitMaterialsCostCents: number;
  unitConsumablesCostCents: number;
};
export type CatalogPolicy = CatalogPolicyValues & { version: number };
export type CatalogPolicyWrite = CatalogPolicyValues & { operationsBps: number | null; expectedVersion: number; reason: string };
export type RuleDraft = {
  tax: string; profit: string; marketing: string; operations: string;
  equipment: string; materials: string; consumables: string;
  operationsMode: 'target' | 'residual'; reason: string; confirmedZeroCost: boolean;
};
export function scaledText(value: number) {
  return (value / 100).toFixed(2);
}
export function draftFromPolicy(policy?: CatalogPolicy | null): RuleDraft {
  return {
    tax: policy ? scaledText(policy.taxBps) : '7', profit: policy ? scaledText(policy.profitBps) : '',
    marketing: policy ? scaledText(policy.marketingBps) : '',
    operationsMode: policy?.operationsBps != null ? 'target' : 'residual',
    operations: policy?.operationsBps != null ? scaledText(policy.operationsBps) : '',
    equipment: policy ? scaledText(policy.unitEquipmentCostCents) : '0',
    materials: policy ? scaledText(policy.unitMaterialsCostCents) : '0',
    consumables: policy ? scaledText(policy.unitConsumablesCostCents) : '0',
    confirmedZeroCost: Boolean(policy && !policy.unitEquipmentCostCents && !policy.unitMaterialsCostCents && !policy.unitConsumablesCostCents),
    reason: '',
  };
}
function scaled(value: string, label: string, max: number) {
  const normalized = value.trim().replace(',', '.');
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) throw Error('Completa ' + label + ' con un valor de hasta dos decimales.');
  const [whole, fraction = ''] = normalized.split('.');
  const n = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(n) || n > max) throw Error('El valor de ' + label + ' supera el máximo permitido.');
  return n;
}
export function policyValues(draft: RuleDraft): CatalogPolicyValues & { operationsBps: number | null } {
  const value = {
    taxBps: scaled(draft.tax, 'impuestos', 10000), profitBps: scaled(draft.profit, 'ganancia', 10000),
    marketingBps: scaled(draft.marketing, 'marketing', 10000),
    operationsBps: draft.operationsMode === 'residual' ? null : scaled(draft.operations, 'operaciones', 10000),
    unitEquipmentCostCents: scaled(draft.equipment, 'reposición de equipos o productos', 100000000),
    unitMaterialsCostCents: scaled(draft.materials, 'reposición de materiales', 100000000),
    unitConsumablesCostCents: scaled(draft.consumables, 'reposición de insumos', 100000000),
  };
  if (totalRates(value) > 10000) throw Error('La suma de los porcentajes supera el 100 %.');
  return value;
}
function totalRates(rule: CatalogPolicyValues) {
  return rule.taxBps + rule.profitBps + rule.marketingBps + (rule.operationsBps ?? 0);
}
// Splitting off whole 100-Afl blocks keeps the product exact even for a suggestion
// above the catalog price limit when the margin left for replacement is very small.
function roundedRate(cents: number, bps: number) {
  return Math.floor(cents / 10000) * bps + Math.floor(((cents % 10000) * bps + 5000) / 10000);
}
export function catalogPricePreview(rule: CatalogPolicyValues, finalPrice: string) {
  const cost = rule.unitEquipmentCostCents + rule.unitMaterialsCostCents + rule.unitConsumablesCostCents;
  const share = 10000 - totalRates(rule);
  let suggestedCents = cost > 0 && share > 0 ? Math.ceil(cost * 10000 / share) : null;
  if (suggestedCents !== null) {
    // Each destination is rounded independently on the invoice. At +10,000 cents
    // the covered cost grows by exactly 'share' cents, so this search is bounded.
    const rates = [rule.taxBps, rule.profitBps, rule.marketingBps, rule.operationsBps ?? 0];
    while (suggestedCents - rates.reduce((sum, rate) => sum + roundedRate(suggestedCents!, rate), 0) < cost)
      suggestedCents++;
  }
  if (!finalPrice.trim()) return { suggestedCents, cost, breakdown: null };
  const price = scaled(finalPrice, 'precio final', 100000000);
  const atRate = (bps: number) => roundedRate(price, bps);
  const tax = atRate(rule.taxBps), marketing = atRate(rule.marketingBps), profit = atRate(rule.profitBps);
  const available = price - cost - tax - marketing - profit;
  const target = rule.operationsBps == null ? null : atRate(rule.operationsBps);
  return { suggestedCents, cost, breakdown: { price, tax, marketing, profit, available, target, difference: target === null ? null : available - target } };
}
export function buildPolicyWrite(draft: RuleDraft, previous: CatalogPolicy | null, physicalProduct = false): CatalogPolicyWrite | undefined {
  const value = policyValues(draft);
  if (previous && (Object.keys(value) as (keyof typeof value)[]).every(key => value[key] === (previous[key] ?? null))) return;
  if (physicalProduct && !value.unitEquipmentCostCents && !value.unitMaterialsCostCents && !value.unitConsumablesCostCents && !draft.confirmedZeroCost)
    throw Error('Indica el costo de reposición del producto o confirma explícitamente que es cero.');
  const reason = draft.reason.trim();
  if (!reason || reason.length > 500) throw Error('Indica la fuente del costo o el motivo del cambio (hasta 500 caracteres).');
  return { ...value, expectedVersion: previous?.version ?? 0, reason };
}
