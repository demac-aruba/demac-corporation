import { needsCapacity, requiresCompanyPrice } from '../../lib/catalog-price-mode';
import type { CatalogItem } from '../../lib/service-catalog';

export type GuidedKind =
  | 'standard' | 'deep' | 'sale' | 'install' | 'cassette' | 'floor_ceiling' | 'air_handler'
  | 'coating' | 'bracket' | 'heavy' | 'pvc' | 'rubber' | 'conduit' | 'removal';
export type GuidedLocation = 'ground' | 'first' | 'second' | 'third' | 'roof';
type GuidedQuery = { kind: GuidedKind; btu?: number; location?: GuidedLocation; extended?: boolean };

// Search hints only. Keep the original article intact, including its ID, description,
// price mode and booking code. Neither a display name nor a SKU supplies a tariff.
function words(value?: string) {
  // Pasted, styled text such as 𝗗𝗲𝗲𝗽 is searchable without rewriting the catalog.
  return (typeof value === 'string' ? value : '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function booking(item: CatalogItem & { bookingCode?: string }) {
  return item.serviceDefinition?.bookingCode || item.bookingCode || '';
}

// Keep ranges distinct from lists. "12K–24K" covers 18K, while "12K / 24K"
// advertises two sizes. A disagreeing booking code or SKU must not widen either.
function capacityHints(item: CatalogItem) {
  const code = booking(item);
  // Generated booking codes strip punctuation, including the range delimiter.
  const separateCode = code && words(code) !== words(item.name) ? code : '';
  return fieldCapacities([item.name, separateCode, item.sku]);
}

function fieldCapacities(fields: (string | undefined)[]) {
  return fields.flatMap(field => {
    if (typeof field !== 'string') return [];
    const normalized = field.normalize('NFKC');
    if (!/\d/.test(normalized)) return [];
    const text = normalized.toLowerCase().replace(/_/g, ' ')
      .replace(/(\d)[., ](?=000(?:btus?)?\b)/g, '$1')
      .replace(/\b(\d{1,3})\s*k(?:\s*btus?)?\b/g, (_, size) => size + '000')
      .replace(/\b(\d{1,2}(?:[.,]\d+)?)[ -]*(?:tons?|toneladas?)\b/g, (_, tons) =>
        String(Number(tons.replace(',', '.')) * 12000))
      .replace(/\b(\d{1,3})\s*(?:[-–—]|to|a)\s*(?=\d{1,3}000\b)/g, (_, size) => size + '000-');
    const sizes = [...text.matchAll(/\b(\d{1,3}000)(?:\s*btus?)?\b/g)].map(match => Number(match[1]));
    if (!sizes.length) return [];
    const range = sizes.length === 2 && /\b\d{1,3}000(?:\s*btus?)?\s*(?:[-–—]|to|a)\s*\d{1,3}000\b/.test(text);
    return [{ sizes, range }];
  });
}

export function itemCapacity(item: CatalogItem): number | undefined {
  const sizes = new Set(capacityHints(item).flatMap(hint => hint.sizes));
  return sizes.size === 1 ? [...sizes][0] : undefined;
}

export function nameShowsSize(name: string, btu: number) {
  const [hint] = fieldCapacities([name]);
  return hint?.sizes.length === 1 && hint.sizes[0] === btu;
}

// DEMAC calls the first storey Ground Floor. A renamed item can still have
// "first_floor" in its original booking code. Both refer to a single level.
const groundFloor = /\b(ground(?: floor)?|planta baja|(first|1st|1) floor|(primer|1er|1) piso|piso 1)\b/;
export const nameShowsGroundFloor = (name: string) => groundFloor.test(words(name));
const locations: [GuidedLocation, RegExp][] = [
  ['ground', groundFloor],
  ['second', /\b((second|2nd|2) floor|(segundo|2do|2) piso|piso 2)\b/],
  ['third', /\b((third|3rd|3) floor|(tercer|3er|3) piso|piso 3)\b/],
  ['roof', /\b(roof ?top|roof|azotea)\b/],
];
const commercial: [GuidedKind, RegExp][] = [
  ['cassette', /\bcas{1,2}et{1,2}es?\b/],
  ['floor_ceiling', /\b(floor ?ceiling|piso ?techo)\b/],
  ['air_handler', /\b(air ?handlers?|air handling units?|ahu|manejadoras?)\b/],
];
const standard = /\b(standard|estandar|std)\b/;
const extended = /\b(extended|extendid[ao])\b/;
const installation = /\b(installation|install|instalacion)\b/;
const deep = /\b(deep ?clean(?:ing)?|limpieza profunda)\b/;
const otherWork = /\b(repairs?|reparacion(?:es)?|diagnos(?:is|tics?|ticos?)|check ?ups?|replacements?|reemplazos?|inspections?|inspeccion(?:es)?)\b/;
const parts = /\b(parts?|repuestos?|leaks?|refrigerant|refills?|filters?|filtros?|kits?|motors?|compressors?|compresor(?:es)?|boards?|capacitors?)\b/;
const serviceWork = /\b(services?|servicios?|maintenance|mantenimiento|cleaning|limpieza)\b/;
const removal = /\b(removal|remove|uninstall(?:ation)?|deinstallation|dismantling|retiro|desmontaje|desinstalacion)\b/;
const bracket = /\b(brackets?|mensulas?)\b/;
const heavy = /\b(heavy(?: ?duty)?|hd|reforzad[ao]s?)\b/;
const pvc = /\bpvc\b/;
const rubber = /\b(rubber|goma|caucho)\b/;
const otherCommercial = /\b(packaged?|vrf|chiller|commercial|comercial|rtu|ducted|central)\b/;
const coating = /\b(anti ?corrosi(?:on|v[aeo]))\b/;
const conduit = /\b(kabel ?goot|line ?set covers?|cable ducts?|canaletas?)\b/;
const system = /\b((?:mini ?)?split|air ?co|air condition(?:er|ing)|aire acondicionado|ac unit|adina (optima|virtus))\b/;

type Match = 'exact' | 'manual' | false;
const confidence = (specific: boolean): Match => specific ? 'exact' : 'manual';
const product = (item: CatalogItem) => /^(producto|product)$/i.test(item.itemType ?? '');

function active(item: CatalogItem) {
  return typeof item.id === 'string' && !!item.id.trim() &&
    typeof item.name === 'string' && !!item.name.trim() && item.active !== false;
}

function equipment(item: CatalogItem, name: string): Match {
  if (!product(item) || (item.inventoryUse && item.inventoryUse !== 'equipment')) return false;
  const category = words(item.category);
  // A complete inverter can list this feature between specification separators.
  // Keep the parts filter for standalone coils and every other field of the title.
  const feature = /\|\s*double condenser coil\s*(?=\|)/i;
  if (item.inventoryUse === 'equipment' && feature.test(item.name)) {
    const remainder = words(item.name.replace(feature, '|'));
    const scope = remainder + ' ' + category;
    if (system.test(words(item.name.split('|', 1)[0])) && /\binverter\b/.test(remainder) &&
        itemCapacity(item) && !parts.test(scope) && !otherWork.test(scope) &&
        !/\b(for|para|spare|only|coils?)\b/.test(scope)) name = remainder;
  }
  if (bracket.test(name) || coating.test(name) || conduit.test(name) || installation.test(name) ||
      /\b(filters?|filtros?|board|pcb|remote|control|compressor|compresor|parts?|motor|rubber|pvc|cable|cover|supports?|kits?|coil|fan)\b/.test(name)) return false;
  if (system.test(name) || commercial.some(([, pattern]) => pattern.test(name))) return 'exact';
  if (system.test(category) || commercial.some(([, pattern]) => pattern.test(category)) ||
      /\b(equipos?|equipment|aires acondicionados|air conditioners)\b/.test(category)) return 'manual';
  return false;
}

export function isGuidedEquipment(item: CatalogItem): boolean {
  return active(item) && !!equipment(item, words(item.name));
}

function matchesKind(item: CatalogItem, label: string, { kind, extended: wantExtended, location }: GuidedQuery): Match {
  // A single line bundling several support types cannot represent one
  // mutually exclusive choice (or count as a Heavy Duty upgrade).
  if (['bracket', 'heavy', 'pvc', 'rubber'].includes(kind)) {
    const types = [bracket, pvc, rubber].filter(pattern => pattern.test(label));
    if (types.length !== 1 || installation.test(label)) return false;
  }
  switch (kind) {
    case 'sale': return equipment(item, label);
    case 'coating':
      return coating.test(label) &&
        !/\b(on ?site|on location|en (?:el )?sitio|domicilio|spray)\b/.test(label + ' ' + words(item.sku)) &&
        confidence(/\b(work ?shop|taller|in shop)\b/.test(label));
    case 'bracket': return bracket.test(label) && !heavy.test(label + ' ' + words(item.sku)) && confidence(standard.test(label));
    case 'heavy': return bracket.test(label) && heavy.test(label) && !standard.test(label) && 'exact';
    case 'pvc': return pvc.test(label) && /\b(risers?|bases?|elevadores?|soportes?)\b/.test(label) && 'exact';
    case 'rubber': return rubber.test(label) && /\b(supports?|pads?|mounts?|bases?|soportes?)\b/.test(label)
      && confidence(/\banti ?vibra(?:tion|cion|torios?)\b/.test(label));
    case 'conduit': return conduit.test(label) && !/\b(elbow|connector|corner|codo|union)\b/.test(label) && 'exact';
    case 'removal':
      if (!removal.test(label) || installation.test(label)) return false;
      if (system.test(label) || /\b(ac|a c|unit|unidad|equipo)\b/.test(label) ||
          commercial.some(([, pattern]) => pattern.test(label))) return 'exact';
      return /^(removal|retiro|desmontaje|desinstalacion)$/.test(words(item.name)) && 'manual';
  }

  if (removal.test(label) || coating.test(label) || bracket.test(label) || conduit.test(label) || otherWork.test(label)) return false;
  if (kind === 'install') {
    if (!installation.test(label) || deep.test(label)) return false;
    const normal = standard.test(label) || /\b(back to back|b2b)\b/.test(label);
    const longer = extended.test(label);
    if (!normal && !longer) return 'manual';
    return normal !== longer && (wantExtended === undefined || wantExtended === longer) && 'exact';
  }
  if (installation.test(label)) return false;
  const category = words(item.category);
  const metadata = category + ' ' + words(item.sku);
  const service = label + ' ' + metadata;
  const units = commercial.filter(([, pattern]) => pattern.test(service));
  const regular = standard.test(service) || /\b(regular|basic|basico)\b/.test(service);
  if (units.length) {
    if (units.length !== 1 || units[0][0] !== kind || regular) return false;
    return confidence(deep.test(label) && units[0][1].test(label));
  }
  if (kind !== 'standard' && kind !== 'deep') return false;
  if (otherCommercial.test(service) || parts.test(service) || otherWork.test(metadata) ||
      installation.test(metadata) || removal.test(metadata) || coating.test(metadata) ||
      bracket.test(metadata) || conduit.test(metadata)) return false;
  if (location && locations.some(([floor, pattern]) => floor !== location && pattern.test(metadata))) return false;
  if (kind === 'deep' ? regular : deep.test(service)) return false;
  if (kind === 'deep' && deep.test(label)) return 'exact';
  if (kind === 'standard' && standard.test(label) &&
      (/\b(services?|servicios?|maintenance|mantenimiento|split)\b/.test(label) || /^\d+k standard$/.test(words(booking(item))))) return 'exact';

  // Short legacy labels such as "Split Unit Service" lack an explicit service
  // level. Keep them opt-in, even if a category or company rule supplies it.
  const split = /\b(?:mini ?)?splits?\b/.test(label);
  const work = serviceWork.test(label);
  if (!work && !split) return false;
  if (requiresCompanyPrice(item)) return 'manual'; // compatibleRule validates the rule below.
  if (kind === 'deep') return deep.test(category) && 'manual';
  return (standard.test(category) || (split && work && !/\b(deep|profunda)\b/.test(service))) && 'manual';
}

// A split tariff on an unrelated or contradictory article is not a match,
// even if its name looks right. Pricing itself stays with the commercial writer.
function compatibleRule(item: Parameters<typeof requiresCompanyPrice>[0], { kind, extended }: GuidedQuery) {
  if (!requiresCompanyPrice(item)) return true;
  const expected = kind === 'standard' ? 'standard service' : kind === 'deep' ? 'deep cleaning'
    : kind === 'install' && !extended ? 'standard installation' : '';
  if (!expected) return false;
  if (kind === 'install' && /^(?:\d+k )?standard(?: service)?$/.test(words(booking(item)))) return false;
  const rules = [item.pricingRuleKind, item.pricingDefinition?.ruleKind, item.serviceDefinition?.pricingRuleKind];
  return rules.every(rule => !rule || words(rule) === expected);
}

function matchesSize(item: CatalogItem, kind: GuidedKind, btu: number): Match {
  const hints = capacityHints(item);
  // A category can rule out a split size, but is never enough to confirm one.
  const constraints = kind === 'standard' || kind === 'deep'
    ? hints.concat(fieldCapacities([item.category])) : hints;
  if (!constraints.every(({ sizes, range }) =>
    sizes.includes(btu) || (range && sizes[0] < btu && btu < sizes[1]))) return false;
  if (item.pricingDefinition?.mode === 'tiered_btu' && !requiresCompanyPrice(item)) {
    const tiers = item.pricingDefinition.tiers;
    return Array.isArray(tiers) && tiers.filter(tier => tier &&
      (tier.minBtu == null || tier.minBtu <= btu) && (tier.maxBtu == null || tier.maxBtu >= btu)).length === 1 && 'exact';
  }
  return confidence(!!hints.length || needsCapacity(item) ||
    ['bracket', 'heavy', 'pvc', 'rubber', 'conduit', 'removal'].includes(kind));
}

// Incomplete labels may need manual review. Explicit conflicts disqualify an
// item in both lists. Never use the absence of a floor as proof of Ground Floor.
function findItems(catalog: CatalogItem[], query: GuidedQuery) {
  if (query.location === 'first') query = { ...query, location: 'ground' };
  const { kind, btu, location } = query;
  const matches: CatalogItem[] = [], alternatives: CatalogItem[] = [];
  if (btu !== undefined && (!Number.isSafeInteger(btu) || btu <= 0)) return { matches, alternatives };
  const accessory = ['bracket', 'heavy', 'pvc', 'rubber', 'conduit'].includes(kind);
  for (const item of catalog) {
    if (!active(item)) continue;
    const isProduct = product(item);
    if (isProduct && kind !== 'sale' && !accessory) continue;
    if (!isProduct && (kind === 'sale' || !/^(servicio|service|labor)$/i.test(item.itemType ?? 'Servicio'))) continue;
    const label = words(isProduct ? item.name : item.name + ' ' + booking(item));
    const family = matchesKind(item, label, query);
    if (!family || !compatibleRule(item, query)) continue;
    const floors = locations.filter(([, pattern]) => pattern.test(label));
    if (floors.length > 1 || (location && floors.length && floors[0][0] !== location)) continue;
    const size = btu === undefined ? 'exact' : matchesSize(item, kind, btu);
    if (!size) continue;
    // A BTU value (even 60K) doesn't identify a cassette, AHU or other
    // commercial family. The office must confirm specialized labor/accessories.
    const scope = label + ' ' + words(item.category) + ' ' + words(item.sku);
    const specialized = (accessory || kind === 'install' || kind === 'removal' || kind === 'coating') &&
      (otherCommercial.test(scope) || commercial.some(([, pattern]) => pattern.test(scope)));
    const manual = specialized || (accessory && !isProduct) || family === 'manual' || size === 'manual' ||
      (location && !floors.length && (kind === 'standard' || kind === 'deep' || kind === 'install')) ||
      (!location && !!floors.length);
    (manual ? alternatives : matches).push(item);
  }
  return { matches, alternatives };
}

// Keep all competing IDs, the catalog order and the original records.
export function guidedOptions(catalog: CatalogItem[], query: GuidedQuery) {
  const { matches, alternatives } = findItems(catalog, query);
  return { matches, options: [...matches, ...alternatives] };
}

export function guidedMatches(catalog: CatalogItem[], query: GuidedQuery): CatalogItem[] {
  return findItems(catalog, query).matches;
}

export function guidedAlternatives(catalog: CatalogItem[], query: GuidedQuery): CatalogItem[] {
  return findItems(catalog, query).alternatives;
}
