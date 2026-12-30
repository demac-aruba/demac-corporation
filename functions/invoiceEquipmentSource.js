'use strict';

// Suggestions for dispatch only. The commercial editor persists the same
// group across quote conversion. A separate Installation group suggests an
// existing customer unit, but the operator can specify a different source.
function invoiceEquipmentSources(invoice) {
  const sources = new Map();
  const groups = new Map();
  const ids = new Set();
  const credited = new Set((invoice.adjustments || []).flatMap(note =>
    note.type === 'credit_note' ? note.lines.map(line => line.lineId) : []));

  for (const line of invoice.lines) {
    if (!line.id || ids.has(line.id)) return sources;
    ids.add(line.id);
    const group = line.guided?.group;
    if (typeof group !== 'string' || !group.trim()) continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(line);
  }

  for (const lines of groups.values()) {
    const mains = lines.filter(line => line.guided.role === 'main');
    const installs = lines.filter(line => line.guided.role === 'installation');
    if (mains.length !== 1 || installs.length > 1) continue;
    const [main] = mains;
    const [install] = installs;
    if (!['standard', 'extended'].includes(main.guided.installation) ||
        !Number.isSafeInteger(main.quantity) || main.quantity < 1 ||
        credited.has(main.id) || credited.has(install?.id)) continue;
    // A partial credit cannot tell us which unit remains. Neither can
    // conflicting capacities or an incomplete product/installation pair.
    const sizes = [main.guided.capacity, main.btu, install?.btu].filter(size => size != null);
    if (new Set(sizes).size > 1) continue;
    if (main.kind === 'product' && (!main.inventoryUse || main.inventoryUse === 'equipment') &&
        install?.kind === 'service' && install.quantity === main.quantity) {
      sources.set(install.id, 'demac');
    } else if (main.kind === 'service' && !install && !main.guided.coating) {
      sources.set(main.id, 'customer');
    }
  }
  return sources;
}

// A generic installation title can omit the size. Only use structured
// capacity from this line or a verified group, never arbitrary descriptions.
function installationLabel(invoice, line, label, source) {
  if (/\b\d{1,3}(?:[., ]?000|\s*k)\b/i.test(label)) return label;
  const main = source && invoice.lines.find(other =>
    other.guided?.group === line.guided?.group && other.guided?.role === 'main');
  const btu = line.btu || main?.guided?.capacity || main?.btu;
  return Number.isSafeInteger(btu) && btu >= 1000 && btu <= 999000 && btu % 1000 === 0
    ? (btu / 1000 + 'K BTU ' + label).slice(0, 240) : label;
}

module.exports = { invoiceEquipmentSources, installationLabel };
