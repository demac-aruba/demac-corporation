'use strict';

// Only the operator's answers and the local relationship between sale lines.
// No price, classification, description or inventory operation comes from this data.
const groupId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const roles = new Set(['main', 'coating', 'support', 'installation', 'conduit', 'removal']);
const declinedOrPending = new Set(['budget', 'unwanted', 'already_covered', 'pending']);
const decisions = new Set([...declinedOrPending, 'accepted', 'not_applicable']);
const mainFields = {
  coating: decisions,
  upgrade: decisions,
  support: new Set(['standard', 'heavy', 'pvc', 'rubber', 'none']),
  location: new Set(['ground', 'first', 'second', 'third', 'roof', 'flat_roof']),
  capacity: new Set([9000, 12000, 18000, 24000, 36000, 60000]),
  installation: new Set(['standard', 'extended', 'none']),
};

function invalid() {
  throw Object.assign(new Error('Review the selected equipment, extras, quantities and offer decisions.'), {
    code: 'invalid_guided_items', status: 400,
  });
}

function answer(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      typeof input.group !== 'string' || !groupId.test(input.group) || !roles.has(input.role)) invalid();
  if (Object.keys(input).some(key => key !== 'group' && key !== 'role' &&
      (input.role !== 'main' || !Object.hasOwn(mainFields, key)))) invalid();

  // Rebuild in stable key order so a round trip cannot change the reviewed quote.
  const result = { group: input.group.toLowerCase(), role: input.role };
  for (const [key, values] of Object.entries(mainFields)) {
    if (!Object.hasOwn(input, key)) continue;
    if (!values.has(input[key])) invalid();
    result[key] = input[key];
  }
  return result;
}

// Older editors rebuild a support line at exactly one per AC on any group edit.
function hasMultipleSupports(lines) {
  const units = new Map(lines.filter(l => l.guided?.role === 'main').map(l => [l.guided.group, l.quantity]));
  return lines.some(l => l.guided?.role === 'support' && l.quantity > units.get(l.guided.group));
}

function guidedItems(data, normalized, previous) {
  const hasGuidance = data.lines.some(line => Object.hasOwn(line, 'guided'));
  // Older clients can still edit ordinary documents, but cannot silently erase
  // a guided sale by saving a revision without its internal answers.
  const needsGuidance = Object.hasOwn(data, 'guidedVersion') || hasGuidance || previous.some(line => line.guided);
  if ((needsGuidance && data.guidedVersion !== 1) ||
      (data.supportQuantityVersion !== 1 && hasMultipleSupports(previous))) {
    throw Object.assign(new Error('Refresh the editor before saving these guided items.'), {
      code: 'guided_version_required', status: 409,
    });
  }
  if (!hasGuidance) return [];

  const groups = new Map();
  const metadata = data.lines.map((line, index) => {
    if (!Object.hasOwn(line, 'guided')) return null;
    const item = answer(line.guided);
    if (!groups.has(item.group)) groups.set(item.group, new Map());
    const group = groups.get(item.group);
    if (group.has(item.role)) invalid();
    group.set(item.role, { item, quantity: normalized[index].quantityMillis });
    return item;
  });

  for (const group of groups.values()) {
    const main = group.get('main');
    if (!main || main.quantity % 1000) invalid();
    const { coating, support, upgrade, installation } = main.item;
    for (const role of ['coating', 'support', 'installation']) {
      if (!group.has(role)) continue;
      const quantity = group.get(role).quantity;
      if (quantity === main.quantity) continue;
      // Only loose PVC and rubber pieces can be sold in whole multiples per unit.
      if (role !== 'support' || (support !== 'pvc' && support !== 'rubber') ||
          quantity % main.quantity || quantity > 999_000) invalid();
    }
    if (group.has('coating') !== (coating === 'accepted') ||
        group.has('support') !== Boolean(support && support !== 'none') ||
        (installation === 'none' && group.has('installation'))) invalid();
    if (support === 'heavy') {
      if (upgrade !== 'accepted') invalid();
    } else if (support === 'standard') {
      if (!declinedOrPending.has(upgrade)) invalid();
    } else if (upgrade !== undefined && upgrade !== 'not_applicable') invalid();
  }
  return metadata;
}

module.exports = { guidedItems };
