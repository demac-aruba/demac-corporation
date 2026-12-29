import { isPieceUnit } from '../../../../functions/inventoryUnits.js';
import type { CatalogItem } from '../../lib/service-catalog';
import { needsCapacity } from '../../lib/catalog-price-mode';
import { blankRow, type Row } from './document-drafts';
import { guidedOptions, itemCapacity, nameShowsGroundFloor, nameShowsSize, type GuidedKind, type GuidedLocation } from './guided-catalog';
import type { CommercialDocument } from './documents-types';

export const objections = {
  budget: 'Over budget', unwanted: 'Not interested', already_covered: 'Already has it',
};
export const answers = { ...objections, accepted: 'Accepted', pending: 'Pending', not_applicable: 'Not applicable' };
export const coatingLabel = 'Anti Corrosive Coating';
export const supports = { standard: 'Standard brackets', heavy: 'Heavy Duty brackets', pvc: 'PVC risers',
  rubber: 'Anti-vibration rubber supports', none: 'No new support' };
export const locations = { ground: 'Ground Floor', first: 'First Floor', second: 'Second Floor',
  third: 'Third Floor', roof: 'Rooftop', flat_roof: 'Flat roof' };
export const splitFloors = ['ground', 'second', 'third', 'roof'] as const;
export const installationFloors = [...splitFloors, 'flat_roof'] as const;
export const families = { standard: 'Standard Service', deep: 'Deep Cleaning', sale: 'Sell AC',
  install: 'Installation', cassette: 'Cassette', floor_ceiling: 'Floor-Ceiling', air_handler: 'Air Handler' };
export const capacities = [9000, 12000, 18000, 24000, 36000, 60000];
export type Family = keyof typeof families;
export type Answer = keyof typeof answers;
export type Support = keyof typeof supports;
export type Location = keyof typeof locations;
export type Role = 'main' | 'coating' | 'support' | 'installation' | 'conduit' | 'removal';
export type Guidance = {
  group: string; role: Role; coating?: Answer; upgrade?: Answer; support?: Support;
  location?: Location; capacity?: number; installation?: 'none' | 'standard' | 'extended';
};
export type Start = { family: Family; row?: Row; copy?: boolean };
export type Selection = {
  family: Family; sizes: Record<number, number>; multiple: boolean; qty: number;
  location?: Location; installation?: Guidance['installation']; coating: Answer; upgrade: Answer;
  support?: Support; previousSupport?: Support; piecesPerUnit?: number;
  conduit: number; removal: number; picks: Record<string, string>;
};
export type Slot = {
  key: string; role: Role; label: string; qty: number; btu?: number;
  matches: CatalogItem[]; options: CatalogItem[]; item?: CatalogItem;
};
export const split = (f: Family) => f === 'standard' || f === 'deep';
export const configurable = (f: Family) => f === 'sale' || f === 'install';
export const isInstall = (v: Selection) => v.family === 'install' || !!(v.installation && v.installation !== 'none');
export const pieceSupport = (support?: Support) => support === 'pvc' || support === 'rubber';

export function supportPieces(v: Selection) {
  if (!pieceSupport(v.support)) return 1;
  return v.piecesPerUnit ?? (v.support === 'rubber' && v.sizes[60000] ? 4 : 1);
}

// Explain only the catalog kit, never generic lengths of conduit or other products.
export function kabelgootKit(v: Selection, item?: CatalogItem) {
  if (item?.sku !== 'KAB-KIT-3M' || item.itemType !== 'Producto' || item.inventoryUse !== 'material' ||
      !isPieceUnit(item.inventoryUnit)) return;
  const boxes = v.installation === 'extended' ? v.qty * 2 : 0;
  return { boxes, canApply: !v.conduit && boxes > 0 && boxes <= 999 };
}

export function selection(start: Start, rows: Row[], catalog: CatalogItem[]): Selection {
  const row = start.row, main = row?.guided;
  const m = row && catalog.find(c => c.id === row.catalogItemId);
  const size = main?.capacity || Number(row?.btu) || (m && itemCapacity(m));
  const linked = main ? rows.filter(r => r.guided?.group === main.group) : row ? [row] : [];
  const qtyOf = (role: Role) => Number(linked.find(c => c.guided?.role === role)?.quantity || 0);
  const qty = Number(row?.quantity || 1);
  const support = start.copy ? undefined : main?.support;
  // Preserve the actual ratio on edits, including a legacy 60K with one support.
  const piecesPerUnit = pieceSupport(support) ? qtyOf('support') / qty : undefined;
  const copyUnavailable = start.copy && start.family === 'sale' && size === 9000;
  return {
    family: start.family, sizes: size && !copyUnavailable && capacities.includes(size) ? { [size]: 1 } : {}, multiple: false,
    qty, coating: start.copy ? 'pending' : main?.coating || 'pending',
    upgrade: start.copy ? 'pending' : main?.upgrade || 'pending',
    support, piecesPerUnit, location: main?.location === 'first' ? 'ground' : main?.location,
    installation: main?.installation,
    conduit: qtyOf('conduit'), removal: qtyOf('removal'),
    picks: copyUnavailable ? {} : Object.fromEntries(linked.map(r => [r.guided?.role || 'main', r.catalogItemId])),
  };
}
export function supportTip(v: Selection) {
  const btu = Number(Object.keys(v.sizes)[0]);
  if (v.location === 'flat_roof' || btu === 36000 || btu === 60000)
    return 'For a flat roof or heavy unit, consider anti-vibration rubber supports. Confirm the mounting surface.';
  return 'Floor-mounted? Consider PVC risers. For wall mounts, offer the Heavy Duty upgrade.';
}

// Reuse only within the current catalog snapshot. Changing quantities or switching
// tabs never needs another full catalog scan for an unchanged service and location.
export function slotResolver(catalog: CatalogItem[]) {
  const cache = new Map<string, ReturnType<typeof guidedOptions>>();
  const lookup: typeof guidedOptions = (items, query) => {
    const key = JSON.stringify(query);
    const known = cache.get(key);
    if (known) return known;
    const found = guidedOptions(items, query);
    cache.set(key, found);
    return found;
  };
  return (v: Selection) => resolveSlots(v, catalog, lookup);
}

export function resolveSlots(v: Selection, catalog: CatalogItem[], lookup = guidedOptions) {
  const f = v.family, result: Slot[] = [];
  const sizes = Object.keys(v.sizes).map(Number).filter(n => v.sizes[n] > 0);
  const btu = sizes[0];
  const location: GuidedLocation | undefined = v.location === 'flat_roof' ? 'roof' : v.location;
  const add = (role: Role, kind: GuidedKind, label: string, qty: number, size?: number, key: string = role) => {
    const loc = split(f) || kind === 'install' || role !== 'main' ? location : undefined;
    const query = { kind, btu: size, extended: kind === 'install' ? v.installation === 'extended' : undefined };
    // A generic item without a floor is never selected silently in place of a specific rate.
    const { matches, options } = lookup(catalog, { ...query, location: loc });
    const id = v.picks[key];
    const item = id ? options.find(i => i.id === id) : matches.length === 1 ? matches[0] : undefined;
    result.push({ role, key, label, qty, btu: size, matches, options, item });
  };
  if (split(f)) {
    if (location) for (const n of sizes) add('main', f, n / 1000 + 'K', v.multiple ? v.sizes[n] : v.qty, n, 'split' + n);
  } else if (!configurable(f)) {
    add('main', f, 'Deep Cleaning', v.qty);
  } else if (btu) {
    if (f === 'sale') add('main', f, 'Equipment', v.qty, btu);
    if (f === 'sale' && v.coating === 'accepted') add('coating', 'coating', coatingLabel, v.qty, btu);
    if (isInstall(v) && v.installation && location)
      add(f === 'install' ? 'main' : 'installation', 'install', 'Installation', v.qty, btu);
    if (v.support && v.support !== 'none') add('support', v.support === 'standard' ? 'bracket' : v.support,
      supports[v.support], v.qty * supportPieces(v), btu);
    if (v.conduit) add('conduit', 'conduit', 'Kabelgoot', v.conduit);
    if (isInstall(v) && v.removal) add('removal', 'removal', 'Removal', v.removal, btu);
  }
  return result;
}

export function selectionProblem(v: Selection, slots: Slot[]) {
  if ((configurable(v.family) || split(v.family)) && !Object.values(v.sizes).some(q => q > 0)) return 'Choose capacity';
  if (configurable(v.family) && !v.installation) return 'Choose installation';
  if ((isInstall(v) || split(v.family)) && !v.location) return 'Choose outdoor location';
  if (configurable(v.family) && !v.support) return 'Choose a support or no new support';
  if (!slots.length || slots.some(s => !s.item || (needsCapacity(s.item) && !s.btu))) return 'Check catalog choices';
  if (configurable(v.family) && new Set(slots.map(s => s.item?.id)).size !== slots.length)
    return 'Select a different catalog item for each charge';
  const pieces = supportPieces(v);
  if (!Number.isSafeInteger(pieces) || pieces < 1) return 'Check pieces per unit';
  if (slots.some(s => !Number.isSafeInteger(s.qty) || s.qty < 1 || s.qty > 999)) return 'Check quantity';
  if (v.removal > v.qty) return 'Check removal quantity';
  return '';
}

export function applySelection(start: Start, v: Selection, slots: Slot[], rows: Row[]) {
  const issue = selectionProblem(v, slots);
  if (issue) throw Error(issue);
  const prior = start.copy ? undefined : start.row;
  // Display one ground-level choice, but keep the original value and generated
  // description when editing an older group without changing its location.
  const location = prior?.guided?.location === 'first' && v.location === 'ground' ? 'first' : v.location;
  const linked = (r: Row) => !!prior && (r.key === prior.key ||
    !!prior.guided && r.guided?.group === prior.guided.group);
  const group = prior?.guided?.group || crypto.randomUUID();
  const entries = slots.map(({ item, role, qty, btu }) => {
    if (!item) throw Error('Select an active item.');
    const old = rows.find(r => linked(r) && (r.guided?.role || 'main') === role && r.catalogItemId === item.id);
    const guided: Guidance | undefined = !configurable(v.family) ? undefined : role !== 'main' ? { group, role } : {
      group, role, support: v.support, capacity: btu, installation: v.installation,
      ...(isInstall(v) ? { location } : {}),
      ...(v.family === 'sale' ? { coating: v.coating } : {}),
      upgrade: v.support === 'heavy' ? 'accepted' : v.support === 'standard' ? v.upgrade : 'not_applicable',
    };
    const installation = role === 'installation' || (role === 'main' && v.family === 'install');
    const prefix = (size?: number, floor?: Location, mode?: Guidance['installation']) => {
      const place = (split(v.family) || installation) && floor &&
        !(floor === 'ground' && nameShowsGroundFloor(item.name)) ? locations[floor] : '';
      const service = installation && mode ? (mode === 'extended' ? 'Extended' : 'Standard') : '';
      // A range, list or hidden SKU cannot tell the customer which split was serviced.
      const showSize = size && (split(v.family) ? !nameShowsSize(item.name, size)
        : !itemCapacity(item) && (role === 'main' || installation || role === 'coating'));
      const context = [service, place].filter(text => text && !item.name.toLowerCase().includes(text.toLowerCase()));
      return [size && showSize ? (size / 1000) + 'K BTU' : '', ...context].filter(Boolean).join(' · ');
    };
    const before = prior?.guided && prefix(prior.guided.capacity, prior.guided.location, prior.guided.installation);
    const after = prefix(btu, location, v.installation);
    let text = old ? old.description : item.description || '';
    if (!old || before !== after) {
      // Replace only the generated context. Never discard hand-written job instructions.
      if (before && (text === before || text.startsWith(before + '\n'))) text = text.slice(before.length).replace(/^\n/, '');
      text = [after, text].filter(Boolean).join('\n');
    }
    return { ...(old || blankRow()), catalogItemId: item.id, quantity: String(qty),
      btu: needsCapacity(item) && btu ? String(btu) : old?.btu || '',
      description: text, ...(guided ? { guided } : {}) };
  });
  const index = prior ? rows.findIndex(linked) : rows.findIndex(r => !r.catalogItemId && !r.description && !r.discount && !r.btu && r.quantity === '1');
  const rest = rows.filter((r, i) => prior ? !linked(r) : i !== index);
  rest.splice(index < 0 ? rest.length : index, 0, ...entries);
  if (rest.length > 60) throw Error('This group would exceed the 60-line limit.');
  return rest;
}

export function offerSummary(docs: CommercialDocument[]) {
  function counts() { return { accepted: 0, pending: 0, not_applicable: 0, budget: 0, unwanted: 0, already_covered: 0 }; }
  const result = { coating: counts(), upgrade: counts() };
  for (const doc of docs) {
    if (doc.sourceEstimateId) continue;
    for (const { guided: g, quantity } of doc.lines || []) {
      if (g?.role !== 'main') continue;
      for (const k of ['coating', 'upgrade'] as const) {
        const a = g[k];
        if (a && Object.hasOwn(result[k], a)) result[k][a] += quantity;
      }
    }
  }
  return result;
}
