import type { CatalogItem } from '../../lib/service-catalog';
import { chargeQuantityMillis } from '../../lib/appointment-charge-preview';
import { isPieceUnit } from '../../../../functions/inventoryUnits.js';
import { parseAfl, type QuotedSale } from './documents-types';
import type { Row } from './document-drafts';
import { catalogCode as code, needsCapacity, requiresCompanyPrice } from '../../lib/catalog-price-mode';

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

type Discount = Pick<Row, 'discount' | 'discountMode'>;

// The same two decimal places represent cents in amount mode and basis points in percent mode.
export function discountValue(row: Discount) {
  const value = row.discount === '' ? 0 : parseAfl(row.discount);
  return row.discountMode === 'percent' && value !== null && value > 10_000 ? null : value;
}

export function lineDiscountCents(row: Discount, gross: number | null): number | null {
  const value = discountValue(row);
  if (value === null || value === 0 || row.discountMode !== 'percent') return value;
  if (gross === null || !Number.isSafeInteger(gross) || gross < 0) return null;
  // Round once, on the full line after quantity. Avoid floating point at the half-cent boundary.
  return Number((BigInt(gross) * BigInt(value) + 5000n) / 10000n);
}

// The server may be the only source of a tariff. Confirm the monetary discount it
// received before using its gross to resolve a percentage or accepting a quote.
export function quotedDiscounts(rows: Row[], sent: { discountCents?: number }[], quote: QuotedSale) {
  const invalid = 'Some discounts are unconfirmed. Review the amounts before issuing the document.';
  if (!quote.quoteToken || quote.lines.length !== rows.length || sent.length !== rows.length) throw Error(invalid);
  return quote.lines.map((line, i) => {
    const applied = line.discountCents ?? 0;
    const gross = line.totalCents + applied;
    if (line.catalogItemId !== rows[i].catalogItemId || line.quantity !== Number(rows[i].quantity) ||
        applied !== (sent[i].discountCents ?? 0) || !Number.isSafeInteger(gross) || line.totalCents < 0) throw Error(invalid);
    const desired = lineDiscountCents(rows[i], gross);
    if (desired === null || desired > gross) throw Error(invalid);
    return desired;
  });
}

export function priceLine(item: CatalogItem | undefined, row: Discount & Pick<Row, 'quantity' | 'btu'>) {
  const unitCents = item ? catalogRateCents(item, needsCapacity(item) ? row.btu : '') : null;
  const quantityMillis = chargeQuantityMillis(Number(row.quantity));
  const wholeOnly = item && /^(product|producto)$/.test(code(item.itemType)) &&
    (isPieceUnit(item.inventoryUnit) || !['material', 'consumable'].includes(item.inventoryUse || ''));
  const gross = unitCents !== null && quantityMillis !== null && !(wholeOnly && quantityMillis % 1000)
    ? Math.round(unitCents * quantityMillis / 1000) : null;
  const discountCents = lineDiscountCents(row, gross);
  const totalCents = gross !== null && discountCents !== null && discountCents <= gross
    ? gross - discountCents : null;
  return { unitCents, discountCents, totalCents };
}
