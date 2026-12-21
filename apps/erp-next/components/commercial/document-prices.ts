import type { CatalogItem } from '../../lib/service-catalog';
import { chargeQuantityMillis } from '../../lib/appointment-charge-preview';
import { isPieceUnit } from '../../../../functions/inventoryUnits.js';
import { parseAfl } from './documents-types';
import { catalogCode as code, requiresCompanyPrice } from '../../lib/catalog-price-mode';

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
