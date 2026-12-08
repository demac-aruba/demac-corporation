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
// All reads precede any writes. Callers may prepare every line of a transfer before applying its plans.
async function planPhysicalValuation({ db, tx, movement: m, beforeOnHand, inventoryUse, pickupMovementId }) {
  if (!m.quantity) return [];
  const millis = Math.round(m.quantity * 1000);
  const before = Math.round(beforeOnHand * 1000);
  const incoming = m.type === "transfer_in";
  const outgoing = m.type === "transfer_out";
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
      itemId: m.itemId, itemKind: m.itemKind, quantity: m.quantity, bucket: basis.bucket, amountCents,
      sourceLocationId: m.sourceLocationId || "", destinationLocationId: m.destinationLocationId || "",
      transferId: m.transferId || "", saleId: m.saleId || "", workOrderId: m.workOrderId || "",
      direction: sign === 1 ? "issue" : "return",
      ...(m.saleId ? { matchedPhysicalCents: basis.amountCents, reservationId: m.reservationId || "" } : {}),
      ...(basis.costEvidence ? { costEvidence: basis.costEvidence } : {}),
    };
    writes.push([privateRef(db, "stockReplenishmentEvents", m.id), event]);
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
    issued = {
      millis, bucket: buckets.has(cost?.bucket) ? cost.bucket : defaultBucket,
      amountCents: buckets.has(cost?.bucket) ? scaled(cost.unitCostCents, millis, 1000) : null,
      ...(cost ? { costEvidence: { unitCostCents: Number.isSafeInteger(cost.unitCostCents) ? cost.unitCostCents : null,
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
    else if (!outgoing && m.saleId) addEvent(issued, 1, 0);
  }
  if (outgoing) writes.push([batchRef(m.id), issued]);
  return writes;
}
// Physical counts replace the former balance. Added van units have no documented funding history.
async function planCountCoverage({ db, tx, itemKind, itemId, locationId, beforeOnHand, onHand, inventoryUse }) {
  if (beforeOnHand === onHand || hubs.has(locationId)) return [];
  const ref = locationTrace(db, { itemKind, itemId }, locationId);
  const before = Math.round(beforeOnHand * 1000);
  const after = Math.round(onHand * 1000);
  const pool = coverage((await tx.get(ref)).data(), before, bucketForUse(inventoryUse));
  const next = after === 0 ? unknown(0, pool.bucket)
    : after < before ? slice(pool, after) : unknown(after, pool.bucket);
  return [[ref, next]];
}
function writeValuations(tx, writes) {
  for (const [ref, value] of writes) tx.set(ref, value);
}
module.exports = { planPhysicalValuation, planCountCoverage, writeValuations, validPhysicalQuantity };
