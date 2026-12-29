'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { normalizedSku, skuClaim, planSku } = require('./inventoryCatalogSku');
const { catalogBookingCode } = require('./serviceCatalog');
const { matrixPricingKind } = require('./servicePricingAuthority');
const SAVE_WITH_POLICY = 'save_catalog_item_with_policy';
const ACTIONS = new Set(['list_managed_catalog', 'save_catalog_item', SAVE_WITH_POLICY, 'delete_catalog_item']);
const WRITERS = new Set(['admin', 'office', 'supervisor']); // Same existing Firestore operationsRole.
const FIELDS = ['name','itemType','category','description','sku','inventoryUse','inventoryUnit','active','featured','basePrice','durationMinutes','pricingDefinition','serviceDefinition'];
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const stable = value => value === undefined ? 'null' : !value || typeof value !== 'object' ? JSON.stringify(value)
  : Array.isArray(value) ? `[${value.map(stable).join(',')}]`
    : typeof value.toJSON === 'function' ? stable(value.toJSON())
      : `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
const hash = value => createHash('sha256').update(stable(value)).digest('hex');
const project = (id, value) => ({ ...value, id, name: text(value.name || value.label) || id, catalogToken: hash(value) });
const text = (value, max = 220) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '';
function identity(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 180 || /[/\\\x00-\x1f]/.test(value)) fail('catalog_identity', 'Identidad de catálogo no válida.');
  return value;
}
const normalizeCode = value => text(value, 120).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'').slice(0,80);
// Billable services still own their codes even though they have no booking preset.
const bookingCode = value => value ? catalogBookingCode(value) : '';
const claimRef = (db, code) => db.collection('businessSettings').doc('service-catalog').collection('codeClaims').doc(hash(code));
const PAGE_SIZE = 200;
function catalogPage(db, cursor) {
  const query = db.collection('services').orderBy('__name__').limit(PAGE_SIZE);
  return cursor ? query.startAfter(identity(cursor)) : query;
}
const validMoney = price => typeof price === 'number' && Number.isFinite(price) && price >= 0 && price <= 1000000 && Math.abs(price * 100 - Math.round(price * 100)) <= 0.00001;
// Only admin has both the existing catalog and finance permissions. Compare the
// final merged tariff so office can still maintain details and create unpriced
// records. A booking code can switch price matrices or the exact BTU row.
function pricingBasis(item) {
  return stable({
    basePrice: item?.basePrice ?? null,
    pricingDefinition: item?.pricingDefinition ?? { version: 1, mode: 'fixed', currency: 'AWG' },
    serviceRule: item?.serviceDefinition?.pricingRuleKind ?? null,
    matrixCode: item && matrixPricingKind(item)
      ? item.serviceDefinition?.bookingCode || item.bookingCode || '' : null,
  });
}
function checkCatalogPricing(actor, before, after) {
  if (actor.role !== 'admin' && pricingBasis(before) !== pricingBasis(after))
    fail('permission_denied', 'Only an administrator can set a selling price or change a pricing rule.', 403);
}
async function actorFor(get, db, uid, write) {
  const snapshot = await get(db.collection('users').doc(identity(uid)));
  const actor = snapshot.exists ? snapshot.data() : null;
  if (actor?.active !== true || (write && !WRITERS.has(actor.role))) fail('permission_denied', 'Tu cuenta no tiene permiso para cambiar el catálogo.', 403);
  return { id: uid, name: text(actor.name || actor.displayName), role: actor.role };
}
function patchInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('catalog_input', 'Completa los datos del artículo.');
  if (JSON.stringify(value).length > 50000) fail('catalog_input', 'El artículo supera el tamaño permitido.');
  const patch = {};
  for (const field of FIELDS) if (Object.hasOwn(value, field) && value[field] !== undefined) patch[field] = value[field];
  for (const field of ['name','category','description','sku']) if (Object.hasOwn(patch, field)) patch[field] = text(patch[field], field === 'description' ? 4000 : 220);
  for (const field of ['active','featured']) if (Object.hasOwn(patch, field) && typeof patch[field] !== 'boolean') fail('catalog_input', 'Estado de catálogo no válido.');
  if (Object.hasOwn(patch, 'inventoryUse') && !['equipment', 'material', 'consumable'].includes(patch.inventoryUse))
    fail('catalog_type', 'Selecciona la clasificación de inventario del artículo.');
  if (Object.hasOwn(patch, 'inventoryUnit')) {
    if (typeof patch.inventoryUnit !== 'string' || !patch.inventoryUnit.trim() || patch.inventoryUnit.length > 80)
      fail('catalog_unit', 'Indica una unidad de inventario de hasta 80 caracteres.');
    patch.inventoryUnit = text(patch.inventoryUnit, 80);
  }
  if (Object.hasOwn(patch,'basePrice')) {
    const price = patch.basePrice;
    // Null is intentionally unpriced. A blank input is never coerced into zero.
    if (price !== null && !validMoney(price)) fail('catalog_price', 'El precio debe tener como máximo dos decimales; déjalo vacío si está pendiente.');
  }
  return patch;
}
function serviceTiming(definition) {
  if (!definition) return 'visit';
  for (const key of ['workshopOnly', 'includedInInstallation']) {
    if (Object.hasOwn(definition, key) && typeof definition[key] !== 'boolean')
      fail('catalog_definition', 'El indicador de modalidad del servicio debe ser booleano.');
  }
  if (definition.workshopOnly && definition.includedInInstallation)
    fail('catalog_definition', 'Selecciona una sola modalidad para el servicio.');
  return definition.workshopOnly ? 'workshop' : definition.includedInInstallation ? 'installation' : 'visit';
}
function validate(next, before, patch) {
  if (!next.name) fail('catalog_name', 'Escribe el nombre del artículo.');
  const kind = next.itemType || 'Servicio';
  if (!['Servicio','Producto'].includes(kind) || (before && (before.itemType || 'Servicio') !== kind)) fail('catalog_type', 'El tipo del artículo no se cambia después de crearlo.');
  for (const field of ['inventoryUse', 'inventoryUnit']) {
    if (!Object.hasOwn(patch, field)) continue;
    if (kind !== 'Producto') fail('catalog_type', 'Las unidades de inventario corresponden a artículos físicos.');
    if (before?.[field] && before[field] !== next[field])
      fail('catalog_unit', 'La clasificación y unidad registradas se conservan para mantener el historial físico.', 409);
  }
  // Check before merging nested fields so an older editor cannot change or
  // drop a saved mode. Metadata-only patches retain the original definition.
  const timing = serviceTiming(next.serviceDefinition);
  if (before && timing !== serviceTiming(before.serviceDefinition))
    fail('catalog_definition', 'No se puede cambiar la modalidad de un servicio existente.', 409);
  const noSeparateVisit = timing !== 'visit';
  if (noSeparateVisit) {
    if (next.itemType !== 'Servicio' || next.featured !== false)
      fail('catalog_definition', 'Esta modalidad solo admite servicios sin destacar.');
    if (next.durationMinutes !== 0 || next.serviceDefinition.duration?.minutes !== 0)
      fail('catalog_duration', 'Esta modalidad requiere cero minutos adicionales de visita.');
  } else if (!before || Object.hasOwn(patch,'durationMinutes')) {
    if (!Number.isSafeInteger(next.durationMinutes) || next.durationMinutes < 0 || next.durationMinutes > 720 || (kind === 'Servicio' && next.durationMinutes < 30)) fail('catalog_duration', 'Revisa la duración estimada del servicio.');
  }
  const replacingDefinition = Object.hasOwn(patch, 'serviceDefinition');
  if (noSeparateVisit || replacingDefinition) {
    if (before?.serviceDefinition && before.serviceDefinition.version !== 1) fail('catalog_definition', 'Esta versión de servicio requiere revisión; no se convertirá automáticamente.');
    const definition = next.serviceDefinition;
    const code = normalizeCode(definition?.bookingCode);
    const minutes = definition?.duration?.minutes;
    if (definition?.version !== 1 || !code || !Number.isSafeInteger(minutes) || (!noSeparateVisit && (minutes < 30 || minutes > 720)))
      fail('catalog_definition', 'Código o duración de servicio no válidos.');
    if (minutes !== next.durationMinutes) fail('catalog_duration', 'La duración del servicio y su definición deben coincidir.');
    if (replacingDefinition) next.serviceDefinition = { ...before?.serviceDefinition, ...definition, bookingCode: code, duration: { ...before?.serviceDefinition?.duration, ...definition.duration } };
  }
  if (Object.hasOwn(patch,'durationMinutes') && next.serviceDefinition?.version === 1 && next.serviceDefinition.duration?.minutes !== next.durationMinutes) fail('catalog_duration', 'La duración del servicio y su definición deben coincidir.');
  if (Object.hasOwn(patch, 'pricingDefinition')) {
    if (before?.pricingDefinition && before.pricingDefinition.version !== 1) fail('catalog_pricing', 'Esta versión de tarifa requiere revisión; no se convertirá automáticamente.');
    const definition = patch.pricingDefinition;
    if (!definition || definition.version !== 1 || !['fixed','per_unit','tiered_btu','quote'].includes(definition.mode) || definition.currency !== 'AWG') fail('catalog_pricing', 'La configuración de tarifa requiere revisión.');
    if (definition.mode === 'tiered_btu') {
      const tiers = definition.tiers;
      if (!Array.isArray(tiers) || !tiers.length || tiers.length > 100 || tiers.some(tier => !tier || !validMoney(tier.amount) || ['minBtu','maxBtu'].some(key => tier[key] != null && (!Number.isSafeInteger(tier[key]) || tier[key] <= 0)))) fail('catalog_pricing', 'Completa todas las tarifas por BTU; un valor vacío no es cero.');
      const ranges = tiers.map(tier => [tier.minBtu ?? 1, tier.maxBtu ?? Infinity]).sort((a,b) => a[0] - b[0]);
      if (ranges.some(([min,max], index) => max < min || (index > 0 && min <= ranges[index - 1][1]))) fail('catalog_pricing', 'Los rangos de BTU no pueden superponerse.');
    }
    next.pricingDefinition = { ...before?.pricingDefinition, ...definition };
  }
}
// Both writers operate on independently versioned records. The finance planner sees the
// validated catalog draft in this transaction, including on first creation.
async function planCatalogPolicy({ db, get, id, next, allocationPolicy, actor, now }) {
  if (!allocationPolicy || typeof allocationPolicy !== 'object' || Array.isArray(allocationPolicy) ||
      !Number.isSafeInteger(allocationPolicy.expectedVersion) || allocationPolicy.expectedVersion < 0 ||
      !Number.isSafeInteger(allocationPolicy.expectedVersion + 1) || !Object.hasOwn(allocationPolicy, 'operationsBps') ||
      (allocationPolicy.operationsBps !== null && !Number.isInteger(allocationPolicy.operationsBps))) {
    fail('catalog_policy_input', 'Indica la versión de la regla y el porcentaje de operaciones.');
  }
  const policyRef = db.collection('commercialWorkspaces').doc('DEMAC').collection('allocationPolicies').doc('item-' + id);
  const revisionRef = policyRef.collection('revisions').doc(String(allocationPolicy.expectedVersion + 1));
  const allowed = new Map([[policyRef.path, policyRef], [revisionRef.path, revisionRef]]);
  const policyReference = path => {
    const ref = allowed.get(path);
    if (!ref) throw new Error('Unexpected catalog allocation scope');
    return ref;
  };
  const read = async path => {
    if (path === 'services/' + id) return next;
    return (await get(policyReference(path))).data() || null;
  };
  // Keep ordinary catalog operations compatible with isolated operational releases.
  const { planAllocationSetting } = require('./commercialAllocationSettings');
  try {
    const plan = await planAllocationSetting({ action: 'save_allocation_policy', actorId: actor.id, now, read,
      data: { ...allocationPolicy, catalogItemId: id, presetId: '' } });
    return plan.writes.map(write => ({ ref: policyReference(write.path), value: write.value }));
  } catch (error) {
    const statuses = { 'invalid-argument': 400, aborted: 409, 'failed-precondition': 409 };
    if (Object.hasOwn(statuses, error.code)) error.status = statuses[error.code];
    throw error;
  }
}

function createServiceCatalogEditing({ db, clock = () => new Date(), commercialEnabled = () => process.env.DEMAC_COMMERCIAL_ENABLED === 'true' }) {
  async function execute({ action, data = {}, uid }) {
    if (!ACTIONS.has(action)) fail('catalog_action', 'Acción de catálogo no válida.');
    if (action === 'list_managed_catalog') {
      await actorFor(ref => ref.get(), db, uid, false);
      const snapshot = await catalogPage(db, data.cursor).get();
      return { success: true, items: snapshot.docs.map(doc => project(doc.id, doc.data())), nextCursor: snapshot.size === PAGE_SIZE ? snapshot.docs.at(-1).id : null };
    }
    const withPolicy = action === SAVE_WITH_POLICY;
    const saving = action !== 'delete_catalog_item';
    if ((!withPolicy && Object.hasOwn(data, 'allocationPolicy')) || Object.hasOwn(data.patch || {}, 'allocationPolicy'))
      fail('catalog_policy_action', 'Usa el guardado conjunto para cambiar la distribución financiera.');
    const id = identity(data.id), patch = saving ? patchInput(data.patch) : {};
    const expected = data.expectedToken;
    if (expected !== null && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected))) fail('catalog_version', 'Recarga el catálogo y vuelve a abrir el artículo.', 409);
    const fingerprint = hash({ action, id, expected, patch, ...(withPolicy ? { allocationPolicy: data.allocationPolicy } : {}) });
    return db.runTransaction(async transaction => {
      const get = ref => transaction.get(ref), actor = await actorFor(get, db, uid, true);
      if (withPolicy) {
        // admin is the intersection of the existing catalog writers and finance policy writers.
        if (actor.role !== 'admin') fail('permission_denied', 'Tu cuenta no puede aprobar la política de distribución del catálogo.', 403);
        if (commercialEnabled() !== true) fail('module_disabled', 'El módulo comercial de DEMAC aún no está habilitado.', 503);
      }
      if (action === 'delete_catalog_item' && !['admin','supervisor'].includes(actor.role)) fail('permission_denied', 'Solo administración puede eliminar un artículo.', 403);
      const ref = db.collection('services').doc(id);
      // Stable per version: a lost response can be retried exactly, never replayed with a different patch.
      const auditRef = ref.collection('catalogEvents').doc(hash({ uid, expected }));
      const identityRef = ref.collection('catalogIdentity').doc('current');
      const [snapshot, replay, identitySnapshot] = await Promise.all([get(ref),get(auditRef),get(identityRef)]);
      const before = snapshot.exists ? snapshot.data() : null;
      if (replay.exists) {
        if (replay.data().fingerprint !== fingerprint) fail('catalog_replay', 'Esta versión ya se guardó con otros cambios. Conserva tu borrador y recarga.', 409);
        if (saving) checkCatalogPricing(actor, replay.data().before, replay.data().after);
        return { success: true, replayed: true, item: before ? project(id, before) : null };
      }
      if ((expected === null && before) || (expected !== null && (!before || hash(before) !== expected))) fail('catalog_conflict', 'Otro operador cambió este artículo. Tu borrador se conserva; recarga y revisa antes de guardar.', 409);
      if (!before && identitySnapshot.exists) fail('catalog_identity_retired', 'Esta identidad pertenece a un artículo eliminado. Crea un artículo nuevo.', 409);
      if (!before && action === 'delete_catalog_item') fail('catalog_missing', 'El artículo ya no existe.', 404);
      const now = clock().toISOString();
      const next = { ...before, ...patch, updatedAt: now, updatedById: uid, updatedByName: actor.name, catalogRevision: randomUUID() };
      if (!before) Object.assign(next, { createdAt: now, createdById: uid, createdByName: actor.name });
      if (saving) {
        validate(next, before, patch);
        checkCatalogPricing(actor, before, next);
      }
      // Legacy products with a stock history were counted in whole units. Never reinterpret those balances.
      if (before && ((!before.inventoryUse && patch.inventoryUse && patch.inventoryUse !== 'equipment')
        || (!before.inventoryUnit && patch.inventoryUnit && !['unidad', 'unit'].includes(patch.inventoryUnit)))) {
        if ((await get(db.collection('commercialProductStock').doc(id))).exists)
          fail('catalog_unit', 'Este producto ya tiene existencias históricas por unidad. Registra otro SKU para cambiar la unidad física.', 409);
      }
      const oldCode = before ? bookingCode({ ...before, id }) : '', newCode = saving ? bookingCode({ ...next, id }) : '';
      const oldClaim = oldCode ? await get(claimRef(db, oldCode)) : null;
      const newClaim = newCode ? newCode === oldCode ? oldClaim : await get(claimRef(db, newCode)) : null;
      if (newCode) {
        if (newClaim?.exists && newClaim.data().serviceId !== id) fail('catalog_code_conflict', 'Otro servicio activo ya usa ese código de booking.', 409);
        if (!newClaim?.exists) {
          // Compatibility with pre-claim records; no migration or guessed cleanup.
          let cursor = null;
          do {
            const legacy = await get(catalogPage(db, cursor));
            if (legacy.docs.some(doc => doc.id !== id && bookingCode({ ...doc.data(), id: doc.id }) === newCode)) fail('catalog_code_conflict', 'Otro servicio activo ya usa ese código de booking.', 409);
            cursor = legacy.size === PAGE_SIZE ? legacy.docs.at(-1).id : null;
          } while (cursor);
        }
      }
      if (action === 'delete_catalog_item') {
        if (identitySnapshot.data()?.supplierLinked) fail('catalog_linked', 'El producto pertenece a una factura de proveedor. Puedes desactivarlo en el catálogo.', 409);
        for (const [collection, field] of [['workOrders','serviceId'],['fieldSaleLines','catalogItemId'],['workInterventions','serviceCatalogItemId']]) {
          if (!(await get(db.collection(collection).where(field,'==',id).limit(1))).empty) fail('catalog_linked', 'El artículo tiene trabajos o ventas vinculados. Desactívalo en vez de eliminarlo.', 409);
        }
        if ((await get(db.collection('commercialProductStock').doc(id))).exists) fail('catalog_linked', 'El producto tiene inventario vinculado. Desactívalo en vez de eliminarlo.', 409);
      }
      const oldSku = before?.itemType === 'Producto' ? normalizedSku(before.sku || '') : '';
      const newSku = saving && next.itemType === 'Producto' ? normalizedSku(next.sku || '') : '';
      const claim = newSku && newSku !== oldSku ? await planSku({ db, tx: transaction, kind: 'product', sku: newSku, itemId: id }) : null;
      const previousClaim = oldSku && oldSku !== newSku ? skuClaim(db, 'product', oldSku) : null;
      const releasePrevious = previousClaim && (await get(previousClaim)).data()?.itemId === id;
      const policyWrites = withPolicy
        ? await planCatalogPolicy({ db, get, id, next, allocationPolicy: data.allocationPolicy, actor, now })
        : [];
      if (releasePrevious) transaction.delete(previousClaim);
      if (claim) transaction.set(claim.ref, claim.value);
      for (const write of policyWrites) transaction.set(write.ref, write.value);
      if (oldCode && oldCode !== newCode && oldClaim?.exists && oldClaim.data().serviceId === id) transaction.delete(claimRef(db, oldCode));
      if (newCode) transaction.set(claimRef(db, newCode), { serviceId: id, bookingCode: newCode });
      if (!identitySnapshot.exists) transaction.set(identityRef, { createdAt: now, serviceId: id });
      if (action === 'delete_catalog_item') transaction.delete(ref); else transaction.set(ref, next);
      transaction.set(auditRef, { action, fingerprint, at: now, actor, before, after: saving ? next : null,
        ...(withPolicy ? { allocationPolicyVersion: data.allocationPolicy.expectedVersion + 1 } : {}) });
      return { success: true, item: action === 'delete_catalog_item' ? null : project(id, next) };
    });
  }
  return { execute };
}
module.exports = { ACTIONS, createServiceCatalogEditing, bookingCode, catalogToken:hash, validateCatalogPatch:validate, planCatalogPolicy };
