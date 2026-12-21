import type { CatalogItem } from './service-catalog';

// Display only. The commercial writer must still quote every line and check
// its token on issue. Neither fallback prices nor names/SKUs are proof of BTU.
type RuleHints = {
  bookingCode?: string;
  pricingRuleKind?: string;
  pricingDefinition?: { ruleKind?: string };
  serviceDefinition?: { pricingRuleKind?: string };
};
export const catalogCode = (value: unknown) => String(value ?? '').trim().slice(0, 160)
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

// Company matrix rates are resolved by the server, even when the catalog
// contains an older fixed price. Keep these guards aligned with servicePricingAuthority.
export function requiresCompanyPrice(item: CatalogItem & RuleHints) {
  const rules = [item.pricingRuleKind, item.pricingDefinition?.ruleKind, item.serviceDefinition?.pricingRuleKind];
  if (rules.some(rule => /^(standard_service|standard_installation|deep_cleaning)$/.test(catalogCode(rule)))) return true;
  const booking = catalogCode(item.serviceDefinition?.bookingCode || item.bookingCode);
  return /^(?:standard_service|standard_installation|deep_cleaning|(?:9|12|18|24|36)k_(?:standard(?:_service)?|standard_installation|deep_cleaning))$/.test(booking);
}
