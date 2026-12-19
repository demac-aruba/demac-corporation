'use strict';

const { RESERVATION_POLICY_ID, RESERVATION_POLICY_MODE } = require('./commercialSalesAuthority');
const { stockFunds } = require('./commercialReplenishmentSummary');

// Fictional records only. No database handle, cloud reads, contacts, or provider IDs.
// Every call builds fresh nested objects so resetting one workspace cannot alter another.
function practiceSeed(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)
    throw new RangeError('Fecha de prueba inválida.');
  const at = day + 'T04:00:00.000Z';
  const actor = 'demo-office';
  const root = 'commercialWorkspaces/DEMAC/';
  const balance = (onHand) => ({ onHand, reserved: 0, minimum: 0, target: 0 });
  const party = { customerId: 'demo-client', propertyId: 'site' };
  // The default weekly report starts on the previous Monday. Give it a
  // fictitious zero opening even when that week was in the previous month.
  const priorMonth = new Date(day);
  priorMonth.setUTCMonth(priorMonth.getUTCMonth() - 1, 1);
  const openingDate = priorMonth.toISOString().slice(0, 10);
  const opening = {
    date: openingDate, reason: 'PRUEBA · Fondos iniciales sin movimientos', positions: [],
    version: 1, updatedBy: actor, updatedAt: at,
    buckets: Object.fromEntries(stockFunds.map(key => [key, {
      physicalCents: 0, cashCents: 0, transferredCents: 0, transferredFromCashCents: 0,
    }])),
  };
  const rows = {
    [root + 'config/stockReplenishmentOpening']: opening,
    [root + 'config/stockReplenishmentOpening/revisions/1']: structuredClone(opening),
    'users/demo-office': { name: 'PRUEBA · Oficina', role: 'admin', active: true },
    'clients/demo-client': { name: 'PRUEBA · Casa Azul', active: true },
    'clients/demo-shop': { name: 'PRUEBA · Tienda Coral', active: true },
    'properties/site': { clientId: 'demo-client', name: 'PRUEBA · Vivienda 01', active: true },
    'properties/shop-site': { clientId: 'demo-shop', name: 'PRUEBA · Local 02', active: true },
    'vans/VAN-1': { name: 'PRUEBA · VAN-1', active: true },
    'vans/VAN-2': { name: 'PRUEBA · VAN-2', active: true },
    'workOrders/OT-PRUEBA': { status: 'Confirmada', vanId: 'VAN-1', description: 'PRUEBA · Consumo de insumos' },
    ['businessSettings/' + RESERVATION_POLICY_ID]: { active: true, mode: RESERVATION_POLICY_MODE },
    'appointments/visit': {
      ...party, date: day, status: 'confirmed', workOrderIds: [],
      jobCharges: {
        version: 3, schemaVersion: 1, paymentCount: 1, receivedCents: 5000,
        final: {
          currency: 'AWG', totalCents: 25000,
          lines: [{
            id: 'visit-line', serviceId: 'service', label: 'PRUEBA · Instalación',
            quantityMillis: 1000, unitCents: 25000, totalCents: 25000,
          }],
        },
      },
    },
    'payments/deposit': {
      ...party, appointmentId: 'visit', method: 'cash', status: 'recorded',
      source: 'appointment-operational', verificationStatus: 'office_recorded',
      currency: 'AWG', amount: { amount: 50, currency: 'AWG' }, amountCents: 5000,
      receivedAt: at, receivedDate: day,
    },
    'warehouseInventory/tape': {
      name: 'PRUEBA · Cinta aislante', sku: 'PRUEBA-TAPE', unit: 'unidad', active: true,
      inventoryUse: 'consumable', inventoryVersion: 2, stockByLocation: { 'WH-MAIN': balance(12) },
    },
    [root + 'stockReplacementCosts/material-tape']: {
      itemId: 'tape', itemKind: 'material', unitCostCents: 300, bucket: 'consumables', unit: 'unidad',
      type: 'opening_inventory', reference: 'PRUEBA-TAPE', updatedAt: at, updatedBy: actor,
    },
  };

  function item(id, name, basePrice, accountId, product) {
    const equipment = product?.use === 'equipment';
    rows['services/' + id] = {
      name: 'PRUEBA · ' + name, sku: 'PRUEBA-' + id.toUpperCase(), active: true, basePrice,
      pricingDefinition: { version: 1, mode: product ? 'per_unit' : 'fixed', currency: 'AWG' },
      ...(product
        ? { itemType: 'Producto', category: equipment ? 'Equipos' : 'Materiales', durationMinutes: 0,
            inventoryUse: product.use, inventoryUnit: product.unit }
        : { itemType: 'Servicio', category: 'Servicios', durationMinutes: 120,
            serviceDefinition: { version: 1, bookingCode: 'prueba_servicio', duration: { minutes: 120 } } }),
    };
    rows[root + 'itemAccounts/' + id] = {
      catalogItemId: id, accountId, version: 1, updatedAt: at, updatedBy: actor,
    };
    rows[root + 'allocationPolicies/item-' + id] = {
      catalogItemId: id, presetId: '', version: 1, approvedAt: openingDate + 'T04:00:00.000Z', approvedBy: actor,
      reason: 'PRUEBA · Costos y porcentajes ficticios',
      marketingBps: product ? 500 : 1200, profitBps: product ? 1500 : 2500,
      operationsBps: product ? 2300 : 5600,
      unitEquipmentCostCents: equipment ? product.costCents : 0,
      unitMaterialsCostCents: product?.use === 'material' ? product.costCents : 0,
      unitConsumablesCostCents: 0,
    };
    if (!product) return;
    rows['commercialProductStock/' + id] = {
      productId: id, active: true, verifiedAt: at, inventoryUse: product.use, balances: product.balances,
      ...(product.rolls ? { rolls: product.rolls } : {}),
    };
    rows[root + 'stockReplacementCosts/product-' + id] = {
      itemId: id, itemKind: 'product', unitCostCents: product.costCents, unit: product.unit,
      bucket: equipment ? 'equipment' : 'materials', type: 'opening_inventory',
      reference: 'PRUEBA-' + id.toUpperCase(), updatedAt: at, updatedBy: actor,
    };
  }

  for (const [presetId, accountId] of [['standard_service', 'labor-split'], ['deep_cleaning', 'labor-split'], ['standard_installation', 'labor-installation']]) {
    rows[root + 'presetAccounts/' + presetId] = { presetId, accountId, version: 1, updatedAt: at, updatedBy: actor };
  }
  item('service', 'Instalación', 250, 'labor-installation');
  item('split', 'Split 12.000 BTU', 1000, 'residential-split', {
    use: 'equipment', unit: 'unidad', costCents: 50000, balances: { 'WH-MAIN': balance(5) },
  });
  item('mount', 'Soporte', 20, 'parts-sales', {
    use: 'material', unit: 'unidad', costCents: 1000, balances: { 'WH-MAIN': balance(20) },
  });
  item('wire', 'Cable de señal', 10, 'parts-sales', {
    use: 'material', unit: 'm', costCents: 500, balances: { 'VAN-1': balance(50), 'WH-MAIN': balance(100) },
    rolls: [
      { id: 'R-050', locationId: 'VAN-1', capacity: 50, remaining: 50 },
      { id: 'R-100', locationId: 'WH-MAIN', capacity: 100, remaining: 100 },
    ],
  });
  return rows;
}

module.exports = { practiceSeed };
