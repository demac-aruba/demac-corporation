import type { Row } from './document-drafts';
import { priceLine } from './document-prices';
import {
  applySelection, capacities, families, locations, selection, selectionProblem, split,
  type Family, type Location, type Selection, type Slot, type Start,
} from './guided-items';

// One pending group per service/size/location. Equipment groups have their own
// identities because even two identical units can have different installations.
export type Group = Selection & { id: string };
export const sizeOf = (v: Selection) => capacities.find(n => v.sizes[n] > 0);
export const splitId = (family: Family, size: number, floor: Location) => [family, size, floor].join('-');
export function groupName(v: Selection) {
  const size = sizeOf(v);
  return [families[v.family], size && size / 1000 + 'K', v.location && locations[v.location]].filter(Boolean).join(' ');
}

export function putGroup(groups: Group[], group: Group) {
  if (group.qty === 0) return groups.filter(g => g.id !== group.id);
  if (!groups.some(g => g.id === group.id)) return [...groups, group];
  return groups.map(g => g.id === group.id ? group : g);
}

export function splitQuantity(groups: Group[], family: Family, btu: number, location: Location, qty: number) {
  if (!split(family)) throw Error('Choose a split service.');
  const id = splitId(family, btu, location);
  const current = groups.find(g => g.id === id);
  return putGroup(groups, current ? { ...current, qty } : {
    ...selection({ family }, [], []), id, location, sizes: { [btu]: 1 }, qty,
  });
}

export function reviewGroups(groups: Group[], resolve: (v: Selection) => Slot[], rows: Row[], start: Start) {
  const prior = start.copy ? undefined : start.row;
  const entries = groups.map(group => {
    const slots = resolve(group);
    const amounts = slots.map(slot => {
      const old = prior && rows.find(r => (r.key === prior.key ||
        !!prior.guided && r.guided?.group === prior.guided.group) && r.catalogItemId === slot.item?.id &&
        (r.guided?.role || 'main') === slot.role);
      return priceLine(slot.item, { quantity: String(slot.qty), btu: String(slot.btu || ''),
        discount: old?.discount || '', discountMode: old?.discountMode }).totalCents;
    });
    return { group, slots, amounts, issue: selectionProblem(group, slots) };
  });
  const problem = entries.find(entry => entry.issue);
  const total = entries.flatMap(e => e.amounts).reduce<number | null>(
    (sum, n) => sum === null || n === null ? null : sum + n, 0);
  return { entries, problem, total };
}

// Assemble a new row array locally. A missing item, an unfinished group or
// the line limit aborts the entire selection before the editor sees any changes.
export function applyGroups(start: Start, entries: ReturnType<typeof reviewGroups>['entries'], rows: Row[]) {
  if (!entries.length || (start.row && entries.length !== 1)) throw Error('Review the selected items.');
  return entries.reduce((next, { group, slots }) =>
    applySelection(start.row ? start : { family: group.family }, group, slots, next), rows);
}
