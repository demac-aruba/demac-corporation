const { arubaDate } = require("./commercialSalesTax");
const { allocationPolicyRead } = require("./commercialAllocationSettings");
const { createHash } = require("node:crypto");

const hubs = new Set(["WH-MAIN", "OFFICE-MAIN"]);
const buckets = new Set(["equipment", "materials", "consumables"]);
function privateRef(db, collection, id) {
  return db.collection("commercialWorkspaces/DEMAC/" + collection).doc(id);
}
function validPhysicalQuantity(value, use = "material") {
  const q = Number(value);
  const millis = Math.round(q * 1000);
  return Number.isFinite(q) && Number.isSafeInteger(millis) && q >= 0 &&
    millis / 1000 === q && (use === "material" || use === "consumable" || Number.isInteger(q));
}
function bucketForUse(use) {
  return { equipment: "equipment", material: "materials", consumable: "consumables", internal: "consumables" }[use] || null;
}
async function physicalCost(db, tx, m, bucket) {
  const stored = (await tx.get(privateRef(db, "stockReplacementCosts", m.itemKind + "-" + m.itemId))).data();
  if (stored || m.itemKind !== "product" || !bucket) return stored;
  const policy = (await tx.get(privateRef(db, "allocationPolicies", "item-" + m.itemId))).data();
  if (!policy || policy.supplierExpenseId) return null;
  const fields = { equipment: "unitEquipmentCostCents", materials: "unitMaterialsCostCents", consumables: "unitConsumablesCostCents" };
  try {
    const approved = (await allocationPolicyRead({ action: "get_allocation_policy", data: { catalogItemId: m.itemId },
      read: async () => policy, now: m.occurredAt })).policy;
    if (Date.parse(approved.approvedAt) > Date.parse(m.occurredAt) ||
        Object.entries(fields).some(([other, field]) => other !== bucket && approved[field] !== 0)) return null;
    return { bucket, unitCostCents: approved[fields[bucket]], policyVersion: approved.version };
  } catch (error) {
    if (error.code === "failed-precondition" || error.code === "invalid-argument") return null;
    throw error;
  }
}
function scaled(value, part, total) {
  if (!Number.isSafeInteger(value) || value < 0 || total <= 0) return null;
  const numerator = BigInt(value) * BigInt(part);
  const result = Number((2n * numerator + BigInt(total)) / (2n * BigInt(total)));
  return Number.isSafeInteger(result) ? result : null;
}
function unknown(millis, bucket) {
  return { millis, bucket, amountCents: millis === 0 ? 0 : null };
}
function slice(basis, millis) {
  return { millis, bucket: basis.bucket, amountCents: scaled(basis.amountCents, millis, basis.millis) };
}
function coverage(raw, beforeMillis, bucket) {
  if (!raw || raw.millis !== beforeMillis || !buckets.has(raw.bucket)) return unknown(beforeMillis, bucket);
  return { millis: beforeMillis, bucket: raw.bucket, amountCents: raw.amountCents };
}
function combine(a, b) {
  if (!a.millis) return b;
  if (!b.millis) return a;
  const known = a.bucket === b.bucket && Number.isSafeInteger(a.amountCents) && Number.isSafeInteger(b.amountCents);
  const sum = known ? a.amountCents + b.amountCents : null;
  return { millis: a.millis + b.millis, bucket: a.bucket === b.bucket ? a.bucket : null,
    amountCents: Number.isSafeInteger(sum) ? sum : null };
}
function locationTrace(db, movement, location) {
  const id = createHash("sha256").update(JSON.stringify([movement.itemKind, movement.itemId, location])).digest("hex");
  return privateRef(db, "stockLocationCoverage", id);
}
function rollMillis(stock, locationId) {
  return (stock?.rolls || []).reduce((sum, roll) =>
    sum + (roll.locationId === locationId ? Math.round(roll.remaining * 1000) : 0), 0);
}
// Pricing uses a whole-cent reference per piece. Replenishment uses the
// supplier's exact ratio. Persist only the position within a rounding cycle,
// never an alternative stock balance. A matching rate resumes its cycle even
// after another receipt, while each new event cites the current receipt.
async function planPieceCost({ tx, cost, m, batchRef, writes, defaultBucket }) {
  const { packSize, packLandedCostCents } = cost;
  const valid = Number.isSafeInteger(packSize) && packSize >= 2 && packSize <= 100000 &&
    Number.isSafeInteger(packLandedCostCents) && packLandedCostCents > 0 &&
    Number.isSafeInteger(m.quantity) && m.quantity > 0 &&
    cost.itemId === m.itemId && cost.itemKind === m.itemKind && cost.bucket === defaultBucket &&
    cost.type === "supplier_receipt" && cost.sourceExpenseId && cost.sourceLineId && cost.movementId &&
    cost.unitCostCents === scaled(packLandedCostCents, 1, packSize);
  if (!valid) return null;
  const evidence = { packSize, packLandedCostCents, receiptMovementId:cost.movementId, offset:0 };
  const divisible = packLandedCostCents % packSize === 0;
  let ref;
  if (!divisible) {
    const key = [m.itemKind,m.itemId,packSize,packLandedCostCents];
    ref = batchRef("pack-" + createHash("sha256").update(JSON.stringify(key)).digest("hex"));
    const progress = (await tx.get(ref)).data();
    if (progress) {
      if (progress.itemKind !== m.itemKind || progress.itemId !== m.itemId ||
          progress.packSize !== packSize || progress.packLandedCostCents !== packLandedCostCents ||
          !Number.isSafeInteger(progress.offset) || progress.offset < 0 || progress.offset >= packSize) return null;
      evidence.offset = progress.offset;
    }
  }
  const divisor = BigInt(packSize);
  const at = n => (2n * BigInt(packLandedCostCents) * n + divisor) / (2n * divisor);
  const first = BigInt(evidence.offset), end = first + BigInt(m.quantity);
  const amountCents = Number(at(end) - at(first));
  if (!Number.isSafeInteger(amountCents)) return null;
  if (ref) writes.push([ref, { ...evidence, itemKind:m.itemKind, itemId:m.itemId,
    offset:Number(end % divisor), lastMovementId:m.id }]);
  return { amountCents, evidence };
}
// All reads precede any writes. Callers may prepare every line of a transfer before applying its plans.
async function planPhysicalValuation({ db, tx, movement: m, stock, beforeOnHand, inventoryUse, pickupMovementId }) {
  if (!m.quantity) return [];
  const millis = Math.round(m.quantity * 1000);
  const incoming = m.type === "transfer_in";
  const outgoing = m.type === "transfer_out";
  const before = Math.round(beforeOnHand * 1000) - rollMillis(stock, incoming ? m.destinationLocationId : m.sourceLocationId);
  const sourceHub = hubs.has(m.sourceLocationId);
  const destHub = hubs.has(m.destinationLocationId);
  if (sourceHub && destHub) return [];
  const writes = [];
  const defaultBucket = bucketForUse(inventoryUse);
  const batchRef = (id) => privateRef(db, "stockTransferValues", id);
  function addEvent(basis, sign, requiredCents = basis.amountCents) {
    const amountCents = Number.isSafeInteger(requiredCents) ? sign * requiredCents : null;
    const event = {
      movementId: m.id, type: m.type, date: arubaDate(new Date(m.occurredAt)), occurredAt: m.occurredAt,
      ...(m.rollId ? {rollId:m.rollId, rollRemaining:m.rollRemaining} : {}),
      itemId: m.itemId, itemKind: m.itemKind, quantity: m.quantity, bucket: basis.bucket, amountCents,
      sourceLocationId: m.sourceLocationId || "", destinationLocationId: m.destinationLocationId || "",
      transferId: m.transferId || "", saleId: m.saleId || "", workOrderId: m.workOrderId || "",
      direction: sign === 1 ? "issue" : "return",
      ...(m.billable === false || m.type === "issue_to_work_order" ? { costCents: basis.amountCents } : {}),
      ...(m.saleId ? { matchedPhysicalCents: basis.amountCents, reservationId: m.reservationId || "" } : {}),
      ...(basis.costEvidence ? { costEvidence: basis.costEvidence } : {}),
    };
    writes.push([privateRef(db, "stockReplenishmentEvents", m.id), event]);
  }
  // Identified cable stays on hand through transfers. Only an actual cut is
  // replenishable. Keep loose-material coverage separate from these rolls.
  if (m.rollId) {
    if (incoming || outgoing) return [];
    const roll = stock?.rolls?.find(r => r.id === m.rollId && r.locationId === m.sourceLocationId);
    if (!roll || inventoryUse !== "material" || m.itemKind !== "product" ||
        !validPhysicalQuantity(m.rollRemaining) ||
        Math.round(roll.remaining * 1000) !== millis + Math.round(m.rollRemaining * 1000))
      throw Object.assign(new Error("Revisa el movimiento y el saldo del rollo."), {code:"invalid_request", status:409});
    const key = /^(R-[a-f0-9]{20})-(\d+)$/.exec(m.rollId);
    const ref = batchRef('roll-' + (key ? key[1] : createHash("sha256").update(m.rollId).digest("hex")));
    const batch = (await tx.get(ref)).data();
    const total = roll.capacity * 1000;
    const used = total - Math.round(roll.remaining * 1000);
    const costOfCut = value => scaled(value, used + millis, total) - scaled(value, used, total);
    if (batch) {
      if (batch.itemId !== m.itemId || batch.rollLength !== roll.capacity || Number(key[2]) > batch.count ||
          !Number.isSafeInteger(batch.rollLandedCostCents) || batch.rollLandedCostCents <= 0)
        throw Object.assign(new Error("El costo del lote de cable requiere revisión."), {code:"invalid_request",status:409});
      // Difference of cumulative costs recovers the exact lot price to the last cent.
      addEvent({millis,bucket:"materials",amountCents:costOfCut(batch.rollLandedCostCents),
        costEvidence:{ sourceExpenseId:batch.expenseId, sourceLineId:batch.lineId, movementId:batch.movementId }}, 1);
    } else {
      // An initial physical count may lack a supplier invoice. Use only a documented cost.
      const basisRef = batchRef('opening-' + createHash("sha256").update(JSON.stringify([m.itemId, m.rollId])).digest("hex"));
      const original = (await tx.get(basisRef)).data();
      const cost = original || await physicalCost(db, tx, m, "materials");
      const fullCost = cost?.bucket === "materials" ? scaled(cost.unitCostCents, total, 1000) : null;
      if (!original && fullCost !== null) writes.push([basisRef, {bucket:"materials",unitCostCents:cost.unitCostCents}]);
      addEvent({millis,bucket:"materials",amountCents:fullCost === null ? null : costOfCut(fullCost)}, 1);
    }
    return writes;
  }
  if (incoming) {
    const shipped = (await tx.get(batchRef(pickupMovementId))).data();
    const received = shipped && shipped.millis >= millis ? slice(shipped, millis) : unknown(millis, defaultBucket);
    if (destHub) {
      addEvent(received, -1);
    } else {
      const location = locationTrace(db, m, m.destinationLocationId);
      const pool = coverage((await tx.get(location)).data(), before, defaultBucket);
      writes.push([location, combine(pool, received)]);
    }
    return writes;
  }
  let issued;
  if (sourceHub) {
    const cost = await physicalCost(db, tx, m, defaultBucket);
    const byPack = cost && (Object.hasOwn(cost, "packSize") || Object.hasOwn(cost, "packLandedCostCents"));
    const pack = byPack ? await planPieceCost({ tx, cost, m, batchRef, writes, defaultBucket }) : null;
    issued = {
      millis, bucket: buckets.has(cost?.bucket) ? cost.bucket : defaultBucket,
      amountCents: byPack ? pack?.amountCents ?? null : buckets.has(cost?.bucket) ? scaled(cost.unitCostCents, millis, 1000) : null,
      ...(cost ? { costEvidence: { ...(pack?.evidence || {}), unitCostCents: Number.isSafeInteger(cost.unitCostCents) ? cost.unitCostCents : null,
        sourceExpenseId: cost.sourceExpenseId || "", sourceLineId: cost.sourceLineId || "", policyVersion: cost.policyVersion || null } } : {}),
    };
    addEvent(issued, 1);
  } else {
    const location = locationTrace(db, m, m.sourceLocationId);
    const pool = coverage((await tx.get(location)).data(), before, defaultBucket);
    issued = slice(pool, millis);
    writes.push([location, {
      millis: before - millis, bucket: pool.bucket,
      amountCents: before === millis ? 0 : issued.amountCents === null ? null : pool.amountCents - issued.amountCents,
    }]);
    // All units in a van may already have been funded. Unknown legacy stock requires reconciliation.
    if (!outgoing && issued.amountCents === null) addEvent(issued, 1);
    else if (!outgoing && (m.saleId || m.billable === false)) addEvent(issued, 1, 0);
    else if (m.type === "issue_to_work_order") {
      // An already funded van issue has a consumption cost but no new replenishment event.
      writes.push([batchRef(m.id), { movementId: m.id, type: m.type, date: arubaDate(new Date(m.occurredAt)),
        itemKind: m.itemKind, itemId: m.itemId, quantity: m.quantity, sourceLocationId: m.sourceLocationId,
        workOrderId: m.workOrderId, bucket: issued.bucket, costCents: issued.amountCents, amountCents: 0 }]);
    }
  }
  if (outgoing) writes.push([batchRef(m.id), issued]);
  return writes;
}
// Physical counts replace the former balance. Added van units have no documented funding history.
async function planCountCoverage({ db, tx, itemKind, itemId, locationId, beforeOnHand, onHand, inventoryUse, stock, rollPatch }) {
  if (beforeOnHand === onHand || hubs.has(locationId)) return [];
  const ref = locationTrace(db, { itemKind, itemId }, locationId);
  const before = Math.round(beforeOnHand * 1000) - rollMillis(stock, locationId);
  const after = Math.round(onHand * 1000) - rollMillis(rollPatch?.rolls ? rollPatch : stock, locationId);
  if (before === after) return [];
  const pool = coverage((await tx.get(ref)).data(), before, bucketForUse(inventoryUse));
  const next = after === 0 ? unknown(0, pool.bucket)
    : after < before ? slice(pool, after) : unknown(after, pool.bucket);
  return [[ref, next]];
}
function writeValuations(tx, writes) {
  for (const [ref, value] of writes) tx.set(ref, value);
}
module.exports = { planPhysicalValuation, planCountCoverage, writeValuations, validPhysicalQuantity };
