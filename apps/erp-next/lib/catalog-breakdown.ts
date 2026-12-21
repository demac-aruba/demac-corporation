import { catalogPricePreview, salesTaxBpsOn, type CatalogPolicy } from './catalog-allocation';
import { requiresCompanyPrice } from './catalog-price-mode';
import { catalogItemType, type CatalogItem } from './service-catalog';

export type SavedCatalogPolicy = CatalogPolicy & { catalogItemId: string; taxBps: number };

// One unit at list price. Issued documents, discounts and collected cash have
// their own historical basis and never read back these preview amounts.
export function catalogBreakdown(item: CatalogItem, rule: SavedCatalogPolicy) {
  const product = catalogItemType(item) === 'Producto';
  const taxBps = salesTaxBpsOn();
  if (rule.catalogItemId !== item.id || !Number.isSafeInteger(rule.version) || rule.version < 1 ||
      rule.taxBps !== taxBps || [rule.profitBps, rule.marketingBps, rule.operationsBps ?? 0]
        .some(rate => !Number.isInteger(rate) || rate < 0 || rate > 10000) ||
      [rule.unitEquipmentCostCents, rule.unitMaterialsCostCents, rule.unitConsumablesCostCents]
        .some(cost => !Number.isInteger(cost) || cost < 0 || cost > 100_000_000))
    throw Error('Check the saved allocation and sales tax.');
  const mode = requiresCompanyPrice(item) ? 'tiered_btu' : item.pricingDefinition?.mode ?? 'fixed';
  const fixed = (mode === 'fixed' || mode === 'per_unit') && typeof item.basePrice === 'number' && Number.isFinite(item.basePrice);
  // General supplies for services are replenished on dispatch, including when
  // an older policy still contains a per-service allowance.
  const { cost, breakdown: amounts } = catalogPricePreview(product ? rule : { ...rule, unitConsumablesCostCents: 0 },
    fixed ? String(item.basePrice) : '');
  const fraction = (cents: number) => amounts?.price ? Math.round(10000 * cents / amounts.price) : null;
  const operations = amounts ? fraction(amounts.available) : cost ? null : 10000 - rule.profitBps - rule.marketingBps - taxBps;
  const rows = [
    { id: 'profit', label: 'Profit reserve', bps: rule.profitBps, cents: amounts?.profit ?? null },
    { id: 'tax', label: 'Sales tax', bps: taxBps, cents: amounts?.tax ?? null },
    { id: 'marketing', label: 'Marketing', bps: rule.marketingBps, cents: amounts?.marketing ?? null },
    ...(product || cost ? [{ id: 'replacement', label: 'Replacement cost', bps: fraction(cost), cents: cost }] : []),
    { id: 'operations', label: 'Operations', bps: operations, cents: amounts?.available ?? null },
  ];
  return { rows, amounts, targetBps: rule.operationsBps ?? null, mode };
}
