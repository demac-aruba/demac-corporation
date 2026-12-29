'use strict';

const { isMeterUnit, isPieceUnit } = require('./inventoryUnits');
const { processInvoiceStock, readInvoiceStock } = require('./commercialOperations');
const { CommercialSalesAuthorityError } = require('./commercialSalesAuthority');
const { InventoryProductStockAuthorityError } = require('./inventoryProductStockAuthority');

// Only warehouse stock has an unambiguous source before dispatch. Booking,
// delivery, van custody and any choice of a measured cut remain separate.
const WAREHOUSE = 'WH-MAIN';
const pendingReason = new Map([
  ['insufficient_stock', 'insufficient_stock'],
  ['product_stock_not_configured', 'verify_stock'],
  ['product_stock_not_verified', 'verify_stock'],
  ['product_stock_invalid', 'verify_stock'],
  ['product_stock_location_balances_required', 'verify_stock'],
  ['product_not_sellable', 'review_product'],
  ['reservation_policy_not_configured', 'policy_disabled'],
]);

function conflict() {
  throw Object.assign(new Error('Revisa la factura y sus reservas antes de continuar.'),
    { code: 'stock_review_required', status: 409 });
}

function pendingProducts(invoice, stock) {
  const excluded = new Set(stock.map(row => row.lineId));
  for (const adjustment of invoice.adjustments || []) {
    for (const line of adjustment.lines || []) excluded.add(line.lineId);
  }
  return invoice.lines.filter(line => line.kind === 'product' && !excluded.has(line.id));
}

// Diagnostics only. A failed attempt is not a fulfillment and must not lock
// corrections. Issuance, later retries and manual operations retain their own
// command receipts. Never infer a live hold from this last check.
function checkRef(root, invoice) {
  return root.collection('documents').doc(invoice.id).collection('stockChecks').doc('last');
}

async function pendingStockReview({ tx, root, invoice, stock }) {
  const missing = new Set(pendingProducts(invoice, stock).map(line => line.id));
  if (!missing.size) return [];
  const last = (await tx.get(checkRef(root, invoice))).data();
  return (last?.stockReview || []).filter(line => missing.has(line.lineId));
}

function matchingUnit(a = 'unit', b = 'unit') {
  return a === b || (isPieceUnit(a) && isPieceUnit(b));
}

function checkProduct(line, catalog, stock) {
  if (!catalog || (catalog.sku || '').trim() !== (line.sku || '') ||
      !matchingUnit(catalog.inventoryUnit, line.inventoryUnit) ||
      (catalog.inventoryUse || 'equipment') !== (line.inventoryUse || 'equipment')) return 'review_product';
  if (stock && ((stock.inventoryUse && stock.inventoryUse !== (catalog.inventoryUse || 'equipment')) ||
      (stock.inventoryUnit && !matchingUnit(stock.inventoryUnit, catalog.inventoryUnit)) ||
      stock.rolls?.length || stock.inTransitRollCount)) return 'verify_stock';
  return '';
}

// Firestore requires every read before the first write. Reuse the single-line
// authority (policy, verification, deterministic hold, movement and fulfillment)
// with a write buffer. Repeated SKU lines consume the previous projected balance,
// but each has a distinct reservation and can be released or delivered separately.
async function reserveInvoiceProducts({ db, tx, root, invoice, actor, now, canManageStock, retry = false }) {
  if (invoice.type !== 'invoice' || invoice.status !== 'issued' || invoice.sourceAppointmentId ||
      invoice.appointmentId || invoice.source?.appointmentId || invoice.source?.type === 'appointment' ||
      invoice.id !== invoice.number || !Array.isArray(invoice.lines) || invoice.lines.length > 60 ||
      new Set(invoice.lines.map(line => line.id)).size !== invoice.lines.length) conflict();
  const stock = retry ? await readInvoiceStock({ db, tx, invoice }) : [];
  const lines = pendingProducts(invoice, stock);
  const held = new Map(stock.map(row => [row.lineId, row]));
  const reasons = new Map();
  const byProduct = new Map();
  for (const line of lines) {
    if (!canManageStock) reasons.set(line.id, 'stock_permission');
    else if (isMeterUnit(line.inventoryUnit)) reasons.set(line.id, 'select_roll');
    else {
      const id = line.catalogItemId;
      if (!id || typeof id !== 'string' || id.length > 160 || id !== id.trim() ||
          /[\\/\x00-\x1f]/.test(id) || invoice.customerId.length > 160) conflict();
      if (!byProduct.has(id)) byProduct.set(id, []);
      byProduct.get(id).push(line);
    }
  }

  const reads = new Map(), writes = new Map();
  function get(ref) {
    if (!reads.has(ref.path)) reads.set(ref.path, tx.get(ref));
    return reads.get(ref.path);
  }
  await Promise.all(Array.from(byProduct, async ([id, group]) => {
    const stockRef = db.collection('commercialProductStock').doc(id);
    const [catalogSnap, initial] = await Promise.all([get(db.collection('services').doc(id)), get(stockRef)]);
    let projected = initial.data();
    for (const line of group) {
      const reason = checkProduct(line, catalogSnap.data(), projected);
      if (reason) {
        reasons.set(line.id, reason);
        continue;
      }
      const stage = [];
      const transaction = {
        get: ref => ref.path === stockRef.path ? { id, exists: initial.exists, data: () => projected } : get(ref),
        set: (...args) => stage.push(args),
      };
      try {
        const result = await processInvoiceStock({ db, tx: transaction, invoice, actor, now,
          input: { operation: 'reserve', lineId: line.id, expectedStockVersion: 0, locationId: WAREHOUSE } });
        for (const args of stage) {
          const [ref, value, options] = args;
          if (ref.path === stockRef.path && options?.merge) projected = { ...projected, ...value };
          else if (writes.has(ref.path)) conflict();
          writes.set(ref.path, args);
        }
        held.set(line.id, result.stock);
      } catch (error) {
        // Only known, pre-write availability/eligibility failures leave a
        // pending line. Conflicts or provider errors must abort the whole sale.
        if (stage.length || !pendingReason.has(error.code) ||
            !(error instanceof CommercialSalesAuthorityError || error instanceof InventoryProductStockAuthorityError)) throw error;
        reasons.set(line.id, pendingReason.get(error.code));
      }
    }
  }));

  const stockReview = lines.filter(line => reasons.has(line.id))
    .map(line => ({ lineId: line.id, reason: reasons.get(line.id) }));
  for (const args of writes.values()) tx.set(...args);
  if (stockReview.length) tx.set(checkRef(root, invoice), { stockReview, at: now, actorId: actor.uid, version: invoice.version });
  return { stock: invoice.lines.map(line => held.get(line.id)).filter(Boolean), stockReview };
}

module.exports = { reserveInvoiceProducts, pendingStockReview };
