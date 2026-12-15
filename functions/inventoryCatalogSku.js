'use strict';

const { createHash } = require('node:crypto');
const legacyIndexes = new WeakMap();

function normalizedSku(sku) {
  return sku.normalize('NFKC').trim().toUpperCase();
}

function skuClaim(db, kind, sku) {
  const key = createHash('sha256').update(JSON.stringify([kind, normalizedSku(sku)])).digest('hex');
  return db.collection('businessSettings').doc('service-catalog').collection('supplierSkuClaims').doc(key);
}

// Only older items lack unique SKU claims. Read their keys once per catalog and
// transaction attempt, including when one supplier bill creates many models.
async function readLegacyIndex(db, tx, kind) {
  const catalog = db.collection(kind === 'product' ? 'services' : 'warehouseInventory');
  const owners = new Map();
  let cursor;
  do {
    let query = catalog.orderBy('__name__').limit(200);
    if (typeof query.select === 'function') query = query.select('sku', 'itemType');
    if (cursor) query = query.startAfter(cursor);
    const page = await tx.get(query);
    for (const doc of page.docs) {
      const item = doc.data();
      if (kind === 'product' && item.itemType !== 'Producto') continue;
      if (typeof item.sku !== 'string' || !item.sku.trim()) continue;
      const code = normalizedSku(item.sku);
      // A null owner identifies a historical duplicate that needs review.
      owners.set(code, owners.has(code) ? null : doc.id);
    }
    cursor = page.size === 200 ? page.docs.at(-1).id : null;
  } while (cursor);
  return owners;
}

async function planSku({ db, tx, itemId, kind, sku }) {
  const code = normalizedSku(sku);
  const ref = skuClaim(db, kind, code);
  const prior = (await tx.get(ref)).data();
  let owner = prior?.itemId;
  if (!prior) {
    if (!legacyIndexes.has(tx)) legacyIndexes.set(tx, new Map());
    const indexes = legacyIndexes.get(tx);
    if (!indexes.has(kind)) indexes.set(kind, readLegacyIndex(db, tx, kind));
    owner = (await indexes.get(kind)).get(code);
  }
  if (owner !== undefined && owner !== itemId)
    throw Object.assign(new Error('Ya existe una ficha con este SKU. Selecciónala en el catálogo.'), { code: 'already-exists', status: 409 });
  return { ref, value: { itemId, kind, sku: code } };
}

module.exports = { normalizedSku, skuClaim, planSku };
