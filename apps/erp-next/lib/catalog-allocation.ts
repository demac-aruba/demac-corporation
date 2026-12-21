import { salesTaxBpsOn } from '../../../functions/commercialSalesTax.js';
import { suggestedPriceCents } from '../../../functions/commercialPriceSuggestion.js';

export { salesTaxBpsOn };

export type CatalogPolicyValues = {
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
  profit: string; marketing: string; operations: string;
  equipment: string; materials: string; consumables: string;
  operationsMode: 'target' | 'residual'; reason: string; confirmedZeroCost: boolean; removeServiceCosts?: boolean;
};
export function scaledText(value: number) {
  return (value / 100).toFixed(2);
}
export function draftFromPolicy(policy?: CatalogPolicy | null): RuleDraft {
  return {
    profit: policy ? scaledText(policy.profitBps) : '',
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
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) throw Error('Enter a value for ' + label + ' with up to two decimal places.');
  const [whole, fraction = ''] = normalized.split('.');
  const n = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(n) || n > max) throw Error('The value for ' + label + ' exceeds the maximum allowed.');
  return n;
}
export function policyValues(draft: RuleDraft): CatalogPolicyValues & { operationsBps: number | null } {
  const value = {
    profitBps: scaled(draft.profit, 'profit', 10000),
    marketingBps: scaled(draft.marketing, 'marketing', 10000),
    operationsBps: draft.operationsMode === 'residual' ? null : scaled(draft.operations, 'operations', 10000),
    unitEquipmentCostCents: scaled(draft.equipment, 'equipment or product replacement', 100000000),
    unitMaterialsCostCents: scaled(draft.materials, 'material replacement', 100000000),
    unitConsumablesCostCents: scaled(draft.consumables, 'supply replacement', 100000000),
  };
  if (totalRates(value, salesTaxBpsOn()) > 10000) throw Error('The combined percentages, including global sales tax, exceed 100%.');
  return value;
}
function totalRates(rule: CatalogPolicyValues, taxBps: number) {
  return taxBps + rule.profitBps + rule.marketingBps + (rule.operationsBps ?? 0);
}
// Splitting off whole 100-Afl blocks keeps the product exact even for a suggestion
// above the catalog price limit when the margin left for replacement is very small.
function roundedRate(cents: number, bps: number) {
  return Math.floor(cents / 10000) * bps + Math.floor(((cents % 10000) * bps + 5000) / 10000);
}
export function catalogPricePreview(rule: CatalogPolicyValues, finalPrice: string) {
  const cost = rule.unitEquipmentCostCents + rule.unitMaterialsCostCents + rule.unitConsumablesCostCents;
  const taxBps = salesTaxBpsOn();
  const share = 10000 - totalRates(rule, taxBps);
  const rates = [taxBps, rule.profitBps, rule.marketingBps, rule.operationsBps ?? 0];
  const suggestedCents = cost > 0 && share > 0 ? Number(suggestedPriceCents(BigInt(cost), rates.map(BigInt))) : null;
  if (!finalPrice.trim()) return { suggestedCents, cost, breakdown: null };
  const price = scaled(finalPrice, 'final price', 100000000);
  const atRate = (bps: number) => roundedRate(price, bps);
  const tax = atRate(taxBps), marketing = atRate(rule.marketingBps), profit = atRate(rule.profitBps);
  const available = price - cost - tax - marketing - profit;
  const target = rule.operationsBps == null ? null : atRate(rule.operationsBps);
  return { suggestedCents, cost, breakdown: { price, tax, marketing, profit, available, target, difference: target === null ? null : available - target } };
}
export function buildPolicyWrite(draft: RuleDraft, previous: CatalogPolicy | null, physicalProduct = false): CatalogPolicyWrite | undefined {
  const value = policyValues(draft);
  if (previous && (Object.keys(value) as (keyof typeof value)[]).every(key => value[key] === (previous[key] ?? null))) return;
  const noCosts = !value.unitEquipmentCostCents && !value.unitMaterialsCostCents && !value.unitConsumablesCostCents;
  if (physicalProduct && noCosts && !draft.confirmedZeroCost)
    throw Error('Enter the product replacement cost or confirm that it is zero.');
  let reason = draft.reason.trim();
  if (!physicalProduct) {
    const hadCosts = previous && (previous.unitEquipmentCostCents || previous.unitMaterialsCostCents || previous.unitConsumablesCostCents);
    if (value.unitConsumablesCostCents) throw Error('Remove general supplies before updating this service rule.');
    if (!noCosts && (value.unitEquipmentCostCents !== previous?.unitEquipmentCostCents ||
        value.unitMaterialsCostCents !== previous?.unitMaterialsCostCents))
      throw Error('Review the existing service costs before saving.');
    if (noCosts && hadCosts && !draft.removeServiceCosts) throw Error('Confirm removal of the previous service costs.');
    // Keep a factual audit entry even when the service has no supplier cost to document.
    if (noCosts && !reason) {
      const operations = value.operationsBps == null ? 'remaining balance' : scaledText(value.operationsBps) + '% target';
      reason = 'Service allocation. Profit reserve ' + scaledText(value.profitBps) + '%, marketing ' +
        scaledText(value.marketingBps) + '%, operations ' + operations + '.' +
        (hadCosts ? ' Removed previous service costs.' : '');
    }
  }
  if (!reason || reason.length > 500) throw Error('Enter the cost source or reason for the change (up to 500 characters).');
  return { ...value, expectedVersion: previous?.version ?? 0, reason };
}
