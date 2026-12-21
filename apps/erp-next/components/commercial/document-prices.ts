import type { CatalogItem } from '../../lib/service-catalog';
import { chargeQuantityMillis } from '../../lib/appointment-charge-preview';
import { isPieceUnit } from '../../../../functions/inventoryUnits.js';
import { parseAfl } from './documents-types';

// Display only. The commercial writer must still quote every line and check
// its token on issue. Neither fallback prices nor names/SKUs are proof of BTU.
type RuleHints = {
  bookingCode?: string;
  pricingRuleKind?: string;
  pricingDefinition?: { ruleKind?: string };
  serviceDefinition?: { pricingRuleKind?: string };
};
const code = (value: unknown) => String(value ?? '').trim().slice(0, 160)
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

// Company matrix rates are resolved by the server, even when the catalog
// contains an older fixed price. Keep these guards aligned with servicePricingAuthority.
function requiresCompanyPrice(item: CatalogItem & RuleHints) {
  const rules = [item.pricingRuleKind, item.pricingDefinition?.ruleKind, item.serviceDefinition?.pricingRuleKind];
  if (rules.some(rule => /^(standard_service|standard_installation|deep_cleaning)$/.test(code(rule)))) return true;
  const booking = code(item.serviceDefinition?.bookingCode || item.bookingCode);
  return /^(?:standard_service|standard_installation|deep_cleaning|(?:9|12|18|24|36)k_(?:standard(?:_service)?|standard_installation|deep_cleaning))$/.test(booking);
}

export function catalogRateCents(item: CatalogItem, btu = ''): number | null {
  if (!item.id || item.active === false || requiresCompanyPrice(item)) return null;
  if (item.itemType != null && !['producto', 'product', 'servicio', 'service', 'labor'].includes(code(item.itemType))) return null;
  const definition = item.pricingDefinition;
  if (definition?.currency && definition.currency !== 'AWG') return null;
  const capacity = Number(btu);
  if (btu && (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 10_000_000)) return null;
  let amount: unknown = item.basePrice;
  const mode = definition?.mode || 'fixed';
  if (mode === 'tiered_btu') {
    if (!capacity || !Array.isArray(definition?.tiers)) return null;
    if (definition.tiers.some(tier => !tier || [tier.minBtu, tier.maxBtu].some(limit =>
      limit != null && (!Number.isSafeInteger(limit) || limit <= 0)))) return null;
    const matches = definition.tiers.filter(tier =>
      (tier.minBtu == null || capacity >= Math.round(tier.minBtu)) &&
      (tier.maxBtu == null || capacity <= Math.round(tier.maxBtu)));
    if (matches.length !== 1) return null;
    amount = matches[0].amount;
  } else if (mode !== 'fixed' && mode !== 'per_unit') return null;
  if (typeof amount !== 'number' && !(typeof amount === 'string' && amount.trim())) return null;
  const cents = Math.round(Number(amount) * 100);
  return Number(amount) >= 0 && Number.isSafeInteger(cents) && cents <= 100_000_000 ? cents : null;
}

export function priceLine(item: CatalogItem | undefined, row: { quantity: string; discount: string; btu: string }) {
  const unitCents = item ? catalogRateCents(item, row.btu) : null;
  const quantityMillis = chargeQuantityMillis(Number(row.quantity));
  const discountCents = row.discount === '' ? 0 : parseAfl(row.discount);
  const wholeOnly = item && /^(product|producto)$/.test(code(item.itemType)) &&
    (isPieceUnit(item.inventoryUnit) || !['material', 'consumable'].includes(item.inventoryUse || ''));
  const gross = unitCents !== null && quantityMillis !== null && !(wholeOnly && quantityMillis % 1000)
    ? Math.round(unitCents * quantityMillis / 1000) : null;
  const totalCents = gross !== null && discountCents !== null && discountCents <= gross
    ? gross - discountCents : null;
  return { unitCents, discountCents, totalCents };
}
