'use strict';

const { randomUUID } = require('node:crypto');
const { normalizedSku, planSku } = require('./inventoryCatalogSku');
const { buildExpense, expenseReferenceKey } = require('./commercialAccounting');
const { catalogToken, validateCatalogPatch, planCatalogPolicy } = require('./serviceCatalogEditing');
const { arubaDate } = require('./commercialSalesTax');
const { evaluateLine, saleQuote } = require('./supplierBillCosting');
const { evaluateRollPurchase, evaluatePackPurchase } = require('./supplierRollCost');
const { isPieceUnit } = require('./inventoryUnits');

const USES = new Set(['equipment', 'material', 'consumable', 'internal']);
const COST_FIELDS = {
  equipment: 'unitEquipmentCostCents',
  material: 'unitMaterialsCostCents',
  consumable: 'unitConsumablesCostCents',
};
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function required(value, label, max = 180) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\x00-\x1f\x7f]/.test(value))
    fail('invalid-argument', 'Revisa ' + label + '.');
  return value.trim();
}
function id(value) {
  const key = required(value, 'el identificador del artículo', 180);
  if (key !== value || /[/\\]/.test(key) || /^\.{1,2}$|^__.*__$/.test(key))
    fail('invalid-argument', 'Identificador de artículo inválido.');
  return key;
}
function basisPoints(decimal) {
  return Math.round(Number(decimal.replace(',', '.')) * 100);
}
function safe(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) fail('invalid-argument', 'El importe excede la precisión permitida.');
  return n;
}
async function planInternalStockItem({ db, tx, itemId, sku, name, unit, isNew, actor, now }) {
  id(itemId);
  name = required(name, 'el nombre', 220);
  unit = required(unit, 'la unidad', 80);
  if (typeof isNew !== 'boolean') fail('invalid-argument', 'Selecciona una ficha o crea una nueva.');
  const ref = db.collection('warehouseInventory').doc(itemId);
  const before = (await tx.get(ref)).data();
  if (isNew ? before : !before || before.active === false)
    fail('failed-precondition', 'La ficha de insumo cambió. Actualiza la selección.');
  if (before && (before.name !== name || (before.unit && before.unit !== unit) || (before.sku || '') !== sku))
    fail('aborted', 'La identidad o la unidad del insumo cambió. Vuelve a seleccionarlo.');
  const writes = [];
  if (sku || isNew) writes.push(await planSku({ db, tx, itemId, kind:'material', sku:required(sku, 'el SKU', 220) }));
  if (isNew) writes.push({ ref, value: { name, sku, unit, inventoryUse:'consumable', inventoryVersion:2,
    stockByLocation:{}, active:true, createdAt:now, createdById:actor.uid } });
  else if (!before.unit) writes.push({ ref, value: { ...before, unit } });
  return writes;
}
function planStockReplacementCost({ db, itemKind, itemId, unitCostCents, bucket, unit, actor, now, source }) {
  if (!['equipment','materials','consumables'].includes(bucket) || !['product','material'].includes(itemKind)) fail('invalid-argument', 'Destino de reposición inválido.');
  const ref = db.collection('commercialWorkspaces').doc('DEMAC').collection('stockReplacementCosts').doc(itemKind + '-' + id(itemId));
  return { ref, value: { itemKind, itemId, unitCostCents:safe(unitCostCents), bucket, unit:required(unit, 'la unidad', 80), updatedBy:actor.uid, updatedAt:now, ...source } };
}

async function planSellable({ db, tx, line, purchase, quote, actor, now, expenseId, reference }) {
  const ref = db.collection('services').doc(purchase.itemId);
  const identity = ref.collection('catalogIdentity').doc('current');
  const policyRef = db.collection('commercialWorkspaces').doc('DEMAC').collection('allocationPolicies').doc('item-' + purchase.itemId);
  const [snap, identitySnap, policySnap] = await Promise.all([tx.get(ref), tx.get(identity), tx.get(policyRef)]);
  const before = snap.data();
  const { itemId, use, unit, sku } = purchase;
  if (line.isNew ? before || identitySnap.exists || line.expectedToken !== null : !before || before.active === false || catalogToken(before) !== line.expectedToken)
    fail('aborted', 'La ficha del catálogo cambió. Vuelve a seleccionar el artículo.');
  if (before && ((before.itemType || '').toLowerCase() !== 'producto' || (before.sku || '') !== sku || before.name !== line.name ||
      (before.inventoryUnit && before.inventoryUnit !== unit) || (before.inventoryUse && before.inventoryUse !== use)))
    fail('failed-precondition', 'La identidad, unidad o clasificación del artículo no coincide.');
  if (before && ((!before.inventoryUse && use !== 'equipment') || (!before.inventoryUnit && !['unidad','unit'].includes(unit)))) {
    if ((await tx.get(db.collection('commercialProductStock').doc(itemId))).exists)
      fail('failed-precondition', 'El SKU tiene existencias históricas por unidad. Usa otro SKU para cambiar la unidad física.');
  }
  if (before?.pricingDefinition && (!['per_unit','fixed'].includes(before.pricingDefinition.mode) || before.pricingDefinition.currency !== 'AWG'))
    fail('failed-precondition', 'Revisa la tarifa especial en el catálogo antes de cambiar el precio de este producto.');
  // A purchase updates its physical replacement cost. Additional components in the
  // approved item rule (for example supplies accompanying equipment) remain in its sale price.
  const priorPolicy = policySnap.data();
  const costs = {};
  let replacementCents = 0n;
  for (const field of Object.values(COST_FIELDS)) {
    costs[field] = field === COST_FIELDS[use] ? purchase.unitLandedCostCents : safe(priorPolicy?.[field] ?? 0);
    replacementCents += BigInt(costs[field]);
  }
  let finalQuote = quote;
  if (replacementCents !== BigInt(purchase.unitLandedCostCents)) {
    finalQuote = saleQuote(replacementCents, { ...line, use:use === 'equipment' ? 'product' : 'material' }, 'projected',
      { version:2, salesTaxAsOf:arubaDate(new Date(now)) });
  }
  const priceCents = safe(finalQuote.allocation.price);
  if (priceCents > 100000000) fail('invalid-argument', 'El precio supera el máximo admitido por el catálogo.');
  const change = { name:line.name, sku, inventoryUse:use, inventoryUnit:unit, basePrice:priceCents/100 };
  const next = { ...(before || { itemType:'Producto', durationMinutes:0, active:true, createdAt:now, createdById:actor.uid, createdByName:actor.name }),
    ...change, updatedAt:now, updatedById:actor.uid, updatedByName:actor.name, catalogRevision:randomUUID() };
  validateCatalogPatch(next, before, change);
  const rate = name => basisPoints(line[name]);
  const policy = { expectedVersion:line.expectedPolicyVersion, profitBps:rate('profit'), marketingBps:rate('marketing'),
    operationsBps:rate('operations'), ...costs,
    reason:'Factura de proveedor ' + reference };
  const get = ref => ref.path === policyRef.path ? policySnap : tx.get(ref);
  const writes = await planCatalogPolicy({ db, get, id:itemId, next, allocationPolicy:policy, actor, now });
  for (const write of writes) write.value.supplierExpenseId = expenseId;
  if (sku) writes.push(await planSku({ db, tx, itemId, kind:'product', sku }));
  if (!identitySnap.data()?.supplierLinked) writes.push({ ref:identity, value:{ ...(identitySnap.data() || {createdAt:now,serviceId:itemId}), supplierLinked:true } });
  writes.push({ ref, value:next }, { ref:ref.collection('catalogEvents').doc('supplier-' + expenseId),
    value:{ action:'save_supplier_bill', at:now, actor, before:before || null, after:next, expenseId, allocationPolicyVersion:line.expectedPolicyVersion + 1 } });
  return writes;
}

function pricedLine(data, raw, taxDate) {
  if (!raw || !USES.has(raw.use) || typeof raw.isNew !== 'boolean') fail('invalid-argument', 'Selecciona un artículo de inventario válido.');
  const line = { ...raw, name:required(raw.name, 'el nombre', 220), unit:required(raw.unit, 'la unidad', 80),
    sku:raw.sku || raw.isNew ? required(raw.sku, 'el SKU', 220) : '' };
  const calcUse = line.use === 'internal' ? 'consumable' : line.use === 'equipment' ? 'product' : 'material';
  const bill = { version:2, currency:data.currency, wire:data.wire, generalImport:data.generalImport, salesTaxAsOf:taxDate };
  const purchaseByRoll = Object.hasOwn(raw, 'rollLength');
  const byPack = Object.hasOwn(raw, 'packSize');
  if (byPack && purchaseByRoll) fail('invalid-argument', 'Elige una sola presentación por línea.');
  if (purchaseByRoll && line.use !== 'material')
    fail('invalid-argument', 'Solo los materiales medidos en metros se compran por rollos.');
  const calc = purchaseByRoll ? evaluateRollPurchase(bill, line, raw.rollLength)
    : byPack ? evaluatePackPurchase(bill, { ...line, use:calcUse }, raw.packSize)
    : evaluateLine(bill, { ...line, use:calcUse }, 'projected');
  if (calc.error || !calc.cost || calc.cost.supplierTotal <= 0n || calc.cost.landedTotal <= 0n)
    fail('invalid-argument', calc.error || 'El costo y la cantidad del artículo deben ser positivos.');
  const { cost, roll, pack } = calc;
  const quantity = roll ? roll.metres : pack ? pack.units : Number(line.quantity.replace(',', '.'));
  if (isPieceUnit(line.unit) && !Number.isSafeInteger(quantity))
    fail('invalid-argument', 'Los artículos por pieza se compran en unidades enteras.');
  const importOverrideBps = data.currency === 'USD' && line.importOverride !== null ? basisPoints(line.importOverride) : null;
  const purchase = { importOverrideBps, itemId:id(line.itemId), itemKind:line.use === 'internal' ? 'material' : 'product', use:line.use,
    sku:line.sku, unit:line.unit, quantity, unitSupplierMinor:safe(cost.cost),
    ...(pack && { packSize:line.packSize, packCount:pack.count, packSupplierMinor:safe(pack.full.cost),
      packConvertedCents:safe(pack.full.converted), packWireCents:safe(pack.full.wire),
      packFreightCents:safe(pack.full.shipping), packLandedCostCents:safe(pack.full.landed) }),
    ...(roll && { rollLength:line.rollLength, rollCount:roll.count, rollSupplierMinor:safe(roll.full.cost),
      rollConvertedCents:safe(roll.full.converted), rollWireCents:safe(roll.full.wire),
      rollFreightCents:safe(roll.full.shipping), rollLandedCostCents:safe(roll.full.landed) }),
    unitConvertedCents:safe(cost.converted), unitWireCents:safe(cost.wire), unitFreightCents:safe(cost.shipping),
    unitLandedCostCents:safe(cost.landed), supplierTotalMinor:safe(cost.supplierTotal), landedTotalCents:safe(cost.landedTotal) };
  return { line, purchase, quote:calc.quote };
}

async function registerSupplierBill({ db, tx, root, data, actor, now, expenseId, accounts }) {
  if (!['AWG','USD'].includes(data.currency) || !Array.isArray(data.lines) || !data.lines.length || data.lines.length > 50)
    fail('invalid-argument', 'Selecciona AWG o USD y entre 1 y 50 artículos.');
  const supplier = required(data.supplier, 'el proveedor', 160);
  const reference = required(data.reference, 'la factura del proveedor', 160);
  const expenseRef = root.collection('expenses').doc(expenseId);
  const claim = root.collection('expenseReferences').doc(expenseReferenceKey(supplier, reference));
  const [prior, owner] = await Promise.all([tx.get(expenseRef),tx.get(claim)]);
  if (prior.exists || owner.exists) fail('already-exists', 'Esta referencia ya pertenece a una compra del proveedor.');
  const taxDate = arubaDate(new Date(now));
  const rows = data.lines.map(raw => pricedLine(data, raw, taxDate));
  // An explicit link lets one SKU use different purchasing units. Only its
  // designated base line may write the catalog, SKU claim or pricing revision.
  const bases = new Map(), skus = new Set();
  const shared = ['itemId','sku','name','unit','use','isNew','expectedToken','expectedPolicyVersion',
    'accountId','marketing','profit','operations','finalPrice'];
  for (const [index, row] of rows.entries()) {
    const { line, purchase } = row;
    const identity = purchase.itemKind + '/' + purchase.itemId, sku = purchase.itemKind + '/' + normalizedSku(purchase.sku);
    const base = bases.get(identity);
    const size = purchase.rollLength ? 'roll-' + purchase.rollLength : purchase.packSize ? 'pack-' + purchase.packSize : 'unit';
    if (Object.hasOwn(line,'presentationOf')) {
      if (!base || line.presentationOf !== base.position || shared.some(key => line[key] !== base.row.line[key]))
        fail('invalid-argument', 'La presentación debe compartir artículo, cuenta y regla con su línea base.');
      if (base.sizes.has(size)) fail('invalid-argument', 'Consolida las cantidades de esta presentación en una sola línea.');
      base.sizes.add(size);
      purchase.presentationOf = base.position;
    } else {
      if (base || (purchase.sku && skus.has(sku)))
        fail('invalid-argument', 'Usa otra presentación para el mismo artículo o consolida su cantidad.');
      bases.set(identity, { position:index + 1, row, sizes:new Set([size]) });
      skus.add(sku);
    }
  }
  // Translate the actual foreign supplier amount cumulatively. Even for fractional
  // quantities the sum of the ledger lines equals the converted original bill.
  let supplierMinor = 0n, previousConverted = 0n;
  const lines = rows.map(({line,purchase}) => {
    supplierMinor += BigInt(purchase.supplierTotalMinor);
    const converted = data.currency === 'USD' ? (supplierMinor * 180n + 50n) / 100n : supplierMinor;
    const amountCents = safe(converted - previousConverted);
    previousConverted = converted;
    return { accountId:line.accountId, description:line.name, amountCents };
  });
  const expense = buildExpense(accounts, { date:data.date, supplier, reference, currency:'AWG', lines, expectedVersion:0 },
    { id:expenseId, actorId:actor.uid, at:now });
  if (expense.lines.some(line => line.account.type !== 'inventory_asset')) fail('invalid-argument', 'Clasifica cada artículo en una cuenta de inventario.');
  const imported = data.currency === 'USD';
  Object.assign(expense, { type:'supplier_bill', receiptStatus:'pending', supplierCurrency:data.currency, supplierTotalMinor:safe(supplierMinor),
    // Freight and bank charges are estimated acquisition inputs, not additional money owed to this supplier.
    landedBasis:{exchangeRate:imported ? 1.80 : 1, wireBps:imported ? basisPoints(data.wire) : 0,
      generalImportBps:imported ? basisPoints(data.generalImport) : 0, method:imported ? 'estimated_import' : 'local_cost'},
    landedTotalCents:safe(rows.reduce((sum,row)=>sum+BigInt(row.purchase.landedTotalCents),0n)), stockReceipts:[],
    lines:expense.lines.map((line,i)=>({ ...line,purchase:rows[i].purchase })) });
  const plans = await Promise.all([...bases.values()].map(({ row:{ line, purchase, quote } }) =>
    line.use === 'internal' ? planInternalStockItem({ ...purchase, isNew:line.isNew, name:line.name, db, tx, actor, now })
      : planSellable({ db, tx, line, purchase, quote, actor, now, expenseId, reference })));
  for (const writes of plans) for (const write of writes) tx.set(write.ref, write.value);
  tx.set(claim, {expenseId});
  tx.set(expenseRef, expense);
  tx.set(expenseRef.collection('revisions').doc('1'), expense);
  return { expense };
}

module.exports = { registerSupplierBill, planInternalStockItem, planStockReplacementCost };
