const { transferRolls, countRolls } = require("./inventoryRolls");
const { isMeterUnit, isPieceUnit } = require("./inventoryUnits");
const { planPhysicalValuation, planCountCoverage, writeValuations, validPhysicalQuantity } = require("./inventoryReplenishmentValuation");
const { canonicalMoney } = require('./servicePricingAuthority');
const crypto = require("node:crypto");
const { onRequest } = require("firebase-functions/v2/https");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");

const INVENTORY_API_VERSION = 2;
const INVENTORY_ROLES = Object.freeze([
  "admin", "office", "supervisor", "inventory", "operations", "warehouse", "owner",
  "super_admin", "super-admin", "superadmin",
]);
const WAREHOUSE_LOCATION_ID = "WH-MAIN";
const OFFICE_LOCATION_ID = "OFFICE-MAIN";
const LEGACY_UNASSIGNED_LOCATION_ID = "LEGACY-UNASSIGNED";
const FIXED_LOCATIONS = Object.freeze([
  { id: WAREHOUSE_LOCATION_ID, name: "Main Warehouse", type: "warehouse", active: true },
  { id: OFFICE_LOCATION_ID, name: "Main Office", type: "office", active: true },
]);
const TOOL_CONDITIONS = Object.freeze([
  "Nueva", "Poco uso", "Uso medio", "Muy usada", "Requiere reemplazo", "No inspeccionada",
]);
const BLOCKED_TOOL_MOVE_STATUSES = Object.freeze([
  "prestada", "faltante", "en reparación", "retirada", "desechada",
]);

class InventoryAuthorityError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "InventoryAuthorityError";
    this.code = code;
    this.details = details;
  }
}

function cleanText(value, limit = 500) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}
function nonNegativeInt(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}
function positiveInt(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.max(1, Math.floor(number)) : 0;
}
function roundQuantity(value) {
  return Math.round((Number(value) + Number.EPSILON) * 1000) / 1000;
}
function nonNegativeQuantity(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? roundQuantity(number) : fallback;
}
function quantityForKind(value, itemKind, options = {}) {
  const number = Number(value);
  const positive = options.positive === true;
  const field = cleanText(options.field, 120) || "quantity";
  if (!Number.isFinite(number) || number < 0 || (positive && number <= 0)) {
    throw new InventoryAuthorityError("invalid_request", `${field} must be ${positive ? "greater than zero" : "zero or greater"}.`, { field, itemKind });
  }
  if (itemKind === "product" && !Number.isInteger(number)) {
    throw new InventoryAuthorityError("invalid_request", "Product quantities must be whole units.", { field, itemKind, value: number });
  }
  if (!validPhysicalQuantity(number)) throw new InventoryAuthorityError("invalid_request", `${field} supports at most three decimal places.`, { field, value: number });
  return number;
}
function inventoryUse(record) {
  if (record.kind === "product") return record.catalog.inventoryUse || "equipment";
  return record.catalog.inventoryUse || "consumable";
}
function quantityKind(record) {
  const use = inventoryUse(record);
  const unit = record.kind === "product" ? record.catalog.inventoryUnit : record.catalog.unit;
  return isPieceUnit(unit) || (record.kind === "product" && use !== "material" && use !== "consumable") ? "product" : "material";
}

function requestedRollId(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value || value.length > 180 || cleanText(value, 180) !== value || value.includes("/"))
    throw new InventoryAuthorityError("invalid_request", "Selecciona un rollo válido.");
  return value;
}

function rollMutation(record, operation, input) {
  if (!input.rollId && input.rollCounts === undefined && record.stock.rolls === undefined) return {};
  if (record.kind !== "product" || inventoryUse(record) !== "material" || !isMeterUnit(record.catalog.inventoryUnit))
    throw new InventoryAuthorityError("invalid_request", "Los rollos requieren un material de venta medido en metros.");
  try {
    const stock = record.stock.balances ? record.stock : { ...record.stock, balances: record.balances };
    return operation === "count"
      ? countRolls({ ...input, stock, catalog: record.catalog })
      : transferRolls({ ...input, stock, operation });
  } catch (error) {
    if (error.status === 409) throw new InventoryAuthorityError(error.code, error.message);
    throw error;
  }
}

function verifyCountRetry(event, data, actor) {
  if (!event.locationId && !event.rollCounts && data.rollCounts === undefined) return;
  if (event.countVerified === true && (event.reason !== (cleanText(data.reason, 800) ||
      (event.resultingMinimum === undefined ? "Physical inventory count" : "Physical inventory count and location policy update")) ||
      event.expectedOnHand !== (data.expectedOnHand ?? null)))
    throw new InventoryAuthorityError("idempotency_conflict", "La verificación ya corresponde a otro conteo.");
  if (event.performedById !== actor.uid || event.itemId !== data.itemId || event.itemKind !== data.itemKind ||
      event.locationId !== data.locationId || event.resultingOnHand !== Number(data.onHand) ||
      (event.resultingMinimum !== undefined && (event.resultingMinimum !== Number(data.minimum) || event.resultingTarget !== Number(data.target))) ||
      JSON.stringify(event.rollCounts) !== JSON.stringify(data.rollCounts))
    throw new InventoryAuthorityError("idempotency_conflict", "Este conteo ya se confirmó con otros datos de rollos.");
}

// Project only physical identity and availability, never supplier or costing details.
function snapshotRolls(stock) {
  if (!Array.isArray(stock?.rolls)) return {};
  return { rolls: stock.rolls.map(({ id, locationId, capacity, remaining, reservationId, reservedQuantity }) => ({
    id, locationId, capacity, remaining, ...(reservationId ? { reservationId, reservedQuantity } : {}),
  })) };
}
function deterministicId(prefix, value) {
  return `${prefix}-${crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 24)}`;
}
function requestId(value) {
  const result = cleanText(value, 240);
  if (result.length < 8) throw new InventoryAuthorityError("invalid_request", "A stable requestId of at least 8 characters is required.", { field: "requestId" });
  return result;
}
function requiredText(value, field, label, limit = 500) {
  const result = cleanText(value, limit);
  if (!result) throw new InventoryAuthorityError("invalid_request", `${label} is required.`, { field });
  return result;
}
function hasOwn(value, field) {
  return Boolean(value && Object.prototype.hasOwnProperty.call(value, field));
}
function nonNegativeToolNumber(value, field, options = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || (options.integer === true && !Number.isInteger(number))) {
    throw new InventoryAuthorityError("invalid_request", `${field} must be a non-negative${options.integer === true ? " whole" : ""} number.`, { field, value });
  }
  return options.integer === true ? number : Math.round((number + Number.EPSILON) * 100) / 100;
}
function positiveToolInt(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 1) {
    throw new InventoryAuthorityError("invalid_request", `${field} must be a positive whole number.`, { field, value });
  }
  return number;
}
function normalizeToolTrackingMode(value) {
  const mode = cleanText(value, 40).toLowerCase();
  if (mode === "individual" || mode === "quantity") return mode;
  throw new InventoryAuthorityError("invalid_request", "Tool tracking mode must be individual or quantity.", { field: "trackingMode", value });
}
function toolPhotoReference(photoUrlValue, photoStoragePathValue, options = {}) {
  const urlField = cleanText(options.urlField, 120) || "photoUrl";
  const pathField = cleanText(options.pathField, 120) || "photoStoragePath";
  const label = cleanText(options.label, 120) || "Tool photo";
  const photoUrl = requiredText(photoUrlValue, urlField, `${label} URL`, 2_500);
  const photoStoragePath = requiredText(photoStoragePathValue, pathField, `${label} storage path`, 800);
  let parsed;
  try { parsed = new URL(photoUrl); }
  catch { throw new InventoryAuthorityError("invalid_request", `${label} URL must be a valid HTTPS URL.`, { field: urlField }); }
  if (parsed.protocol !== "https:") {
    throw new InventoryAuthorityError("invalid_request", `${label} URL must be a valid HTTPS URL.`, { field: urlField });
  }
  const pathSegments = photoStoragePath.split("/");
  if (!photoStoragePath.startsWith("inventory/van-tool/") || pathSegments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new InventoryAuthorityError("invalid_request", `${label} storage path must reference an uploaded Van Tool photo.`, { field: pathField });
  }
  return { photoUrl, photoStoragePath };
}
function deterministicCode(value, length = 8) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, length).toUpperCase();
}
function toolAssetCode(vanId, catalog, trackingMode, stable) {
  const vanPart = cleanText(vanId, 80).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) || "VAN";
  const sequence = nonNegativeInt(catalog?.sequence);
  const catalogPart = sequence > 0 ? `H${String(sequence).padStart(3, "0")}` : `H${deterministicCode(catalog?.id || "tool", 6)}`;
  return trackingMode === "quantity"
    ? `${vanPart}-${catalogPart}-Q`
    : `${vanPart}-${catalogPart}-${deterministicCode(`${stable}:${catalog?.id}:${vanId}`, 8)}`;
}
function normalizeItemKind(value) {
  const kind = cleanText(value, 40).toLowerCase();
  if (kind === "product" || kind === "material") return kind;
  throw new InventoryAuthorityError("invalid_request", "Inventory item kind must be product or material.", { field: "itemKind" });
}
function normalizeBalance(value = {}) {
  const onHand = nonNegativeQuantity(value.onHand);
  const reserved = Math.min(onHand, nonNegativeQuantity(value.reserved));
  const minimum = nonNegativeQuantity(value.minimum);
  const target = Math.max(minimum, nonNegativeQuantity(value.target, minimum));
  return { onHand, reserved, minimum, target };
}
function normalizeBalanceMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .map(([id, balance]) => [cleanText(id, 160), normalizeBalance(balance)])
    .filter(([id]) => Boolean(id)));
}
function productBalanceMap(stock = {}, use = stock.inventoryUse) {
  const stored = normalizeBalanceMap(stock.balances || stock.stockByLocation);
  if (Object.keys(stored).length) return stored;
  const quantity = use === "material" || use === "consumable" ? nonNegativeQuantity : nonNegativeInt;
  const onHand = quantity(stock.onHand);
  const reserved = Math.min(onHand, quantity(stock.reserved));
  if (!onHand && !reserved) return {};
  return { [LEGACY_UNASSIGNED_LOCATION_ID]: {
    onHand, reserved,
    minimum: quantity(stock.minimum),
    target: Math.max(quantity(stock.minimum), quantity(stock.target, stock.minimum)),
  } };
}
function materialBalanceMap(item = {}) {
  const stored = normalizeBalanceMap(item.stockByLocation || item.balances);
  if (Object.keys(stored).length) return stored;
  const minimum = nonNegativeQuantity(item.minimum);
  return { [WAREHOUSE_LOCATION_ID]: {
    onHand: nonNegativeQuantity(item.quantity), reserved: 0, minimum,
    target: Math.max(minimum, nonNegativeQuantity(item.target, minimum)),
  } };
}
function availableStock(balance) {
  const value = normalizeBalance(balance);
  return roundQuantity(Math.max(0, value.onHand - value.reserved));
}
function balanceMapTotals(balances) {
  return Object.values(balances).reduce((total, raw) => {
    const value = normalizeBalance(raw);
    total.onHand = roundQuantity(total.onHand + value.onHand);
    total.reserved = roundQuantity(total.reserved + value.reserved);
    return total;
  }, { onHand: 0, reserved: 0 });
}
function snapshotItems(snapshot) {
  return (snapshot.docs || []).map((doc) => ({ id: doc.id, ...doc.data() }));
}
function productIsCanonicalProduct(product) {
  return cleanText(product?.itemType, 40) === "Producto";
}
function normalizedTransferLines(lines, fractionalLineIds, rollLineMode) {
  if (rollLineMode !== undefined && rollLineMode !== "individual")
    throw new InventoryAuthorityError("invalid_request", "Modo de traslado de rollos inválido.");
  if (!Array.isArray(lines) || !lines.length) throw new InventoryAuthorityError("invalid_request", "A transfer requires at least one inventory line.", { field: "lines" });
  const merged = new Map();
  for (const raw of lines) {
    const itemKind = normalizeItemKind(raw?.itemKind);
    const itemId = requiredText(raw?.itemId, "lines.itemId", "Item id", 180);
    const quantity = quantityForKind(raw?.quantity ?? raw?.requestedQuantity, "material", { positive: true, field: "lines.quantity" });
    if (!quantity) throw new InventoryAuthorityError("invalid_request", "Every transfer quantity must be greater than zero.", { itemId });
    const rollId = requestedRollId(raw.rollId);
    // Existing clients assume itemKind:itemId is unique. New clients explicitly
    // opt into line identity per physical roll, including when quantities match.
    const lineId = rollId && rollLineMode === "individual"
      ? deterministicId("IR", JSON.stringify([itemKind, itemId, rollId])) : `${itemKind}:${itemId}`;
    if (!Number.isInteger(quantity)) fractionalLineIds?.add(lineId);
    const current = merged.get(lineId);
    if (current && (current.rollId || rollId))
      throw new InventoryAuthorityError("invalid_request", "Revisa el rollo repetido o actualiza el formulario de despacho.");
    merged.set(lineId, { lineId, itemKind, itemId, ...(rollId ? { rollId } : {}),
      requestedQuantity: roundQuantity(quantity + (current?.requestedQuantity || 0)) });
  }
  if (merged.size > 100) throw new InventoryAuthorityError("invalid_request", "El despacho admite hasta 100 líneas, incluidas las de rollos.");
  return [...merged.values()];
}
// The transfer owns roll identity from reservation through delivery. A stale scanner
// must not pick another roll or shorten a roll by sending a discrepancy quantity.
function verifyRollLeg(transfer, lines, field) {
  if (transfer.lines.some(l => l.lineId?.startsWith("IR-")) && (!Array.isArray(lines) || lines.length !== transfer.lines.length))
    throw new InventoryAuthorityError("invalid_request", "Confirma todas las líneas del despacho de rollos.");
  if (!Array.isArray(lines) || !lines.length) return;
  if (!transfer.lines.some(l => l.rollId) && !lines.some(l => l?.rollId)) return;
  const expected = new Map(transfer.lines.map(l => [l.lineId, l]));
  for (const line of lines) {
    const id = cleanText(line?.lineId || `${line?.itemKind || ""}:${line?.itemId || ""}`, 400);
    const stored = expected.get(id);
    if (!stored || (line.rollId !== undefined && requestedRollId(line.rollId) !== stored.rollId) ||
        (stored.rollId && Number(line[field] ?? line.quantity) !== stored.requestedQuantity))
      throw new InventoryAuthorityError("invalid_request", "Confirma el rollo seleccionado con todos sus metros.");
    expected.delete(id);
  }
}
function suppliedQuantityMap(lines, field) {
  const result = new Map();
  if (!Array.isArray(lines)) return result;
  for (const line of lines) {
    const lineId = cleanText(line?.lineId || `${line?.itemKind || ""}:${line?.itemId || ""}`, 400);
    if (lineId) result.set(lineId, quantityForKind(line?.[field] ?? line?.quantity, "material", { field }));
  }
  return result;
}
function apiError(error) {
  if (error instanceof InventoryAuthorityError) return { status: 409, body: { success: false, error: { code: error.code, message: error.message, details: error.details || {} } } };
  if (error?.code === "unauthenticated") return { status: 401, body: { success: false, error: { code: "unauthenticated", message: error.message, details: {} } } };
  if (error?.code === "permission_denied") return { status: 403, body: { success: false, error: { code: "permission_denied", message: error.message, details: {} } } };
  console.error("Inventory Authority internal error", error);
  return { status: 500, body: { success: false, error: { code: "internal_error", message: "The inventory operation could not be completed. Nothing was saved. Please try again.", details: {} } } };
}

async function inventoryLocations(db) {
  const vans = snapshotItems(await db.collection("vans").get())
    .filter((van) => van.active !== false)
    .map((van) => ({ id: van.id, name: cleanText(van.name, 160) || van.id, type: "van", vanId: van.id, active: true }));
  return [...FIXED_LOCATIONS, ...vans];
}
function normalizeToolLocation(asset) {
  const type = cleanText(asset.locationType, 40) || "van";
  if (type === "warehouse") return WAREHOUSE_LOCATION_ID;
  if (type === "office") return OFFICE_LOCATION_ID;
  return cleanText(asset.locationId || asset.vanId, 160);
}
function normalizedStockItems(products, stocks, materials) {
  const stockByProduct = new Map(stocks.map((stock) => [stock.productId || stock.id, stock]));
  const productItems = products.filter(productIsCanonicalProduct).map((product) => ({
    id: product.id, itemKind: "product", name: cleanText(product.name, 240) || product.id,
    sku: cleanText(product.sku, 120), category: cleanText(product.category, 160) || "Product",
    inventoryUse: product.inventoryUse || "equipment", unit: cleanText(product.inventoryUnit, 80) || "unit", sellable: true, price: canonicalMoney(product.basePrice),
    ...snapshotRolls(stockByProduct.get(product.id)),
    active: product.active !== false, balances: productBalanceMap(stockByProduct.get(product.id) || {}, product.inventoryUse),
  }));
  const materialItems = materials.map((item) => ({
    id: item.id, itemKind: "material", name: cleanText(item.name, 240) || item.id,
    sku: cleanText(item.sku, 120), category: cleanText(item.category, 160) || "Consumable",
    inventoryUse: item.inventoryUse || "consumable", unit: cleanText(item.unit, 80) || "unit", sellable: false, cost: canonicalMoney(item.cost),
    active: item.active !== false, balances: materialBalanceMap(item),
  }));
  return [...productItems, ...materialItems];
}
function buildReplenishment(items, locations) {
  const vanIds = new Set(locations.filter((location) => location.type === "van").map((location) => location.id));
  const result = [];
  for (const item of items) {
    for (const [locationId, raw] of Object.entries(item.balances || {})) {
      if (!vanIds.has(locationId)) continue;
      const balance = normalizeBalance(raw);
      if (!balance.target) continue;
      const available = availableStock(balance);
      const needed = roundQuantity(Math.max(0, balance.target - available));
      if (needed > 0 && available <= balance.minimum) result.push({
        itemKind: item.itemKind, itemId: item.id, itemName: item.name, locationId,
        onHand: balance.onHand, reserved: balance.reserved, minimum: balance.minimum, target: balance.target, needed,
      });
    }
  }
  return result.sort((a, b) => b.needed - a.needed || a.itemName.localeCompare(b.itemName));
}

// The commercial receipt workflow and Inventory Authority share the same location records.
function stockRecordAccess(db) {
  async function readStockRecords(transaction, lines) {
    const records = [];
    for (const line of lines) {
      if (line.itemKind === "product") {
        const catalogRef = db.collection("services").doc(line.itemId);
        const stockRef = db.collection("commercialProductStock").doc(line.itemId);
        const catalogSnapshot = await transaction.get(catalogRef);
        const stockSnapshot = await transaction.get(stockRef);
        if (!catalogSnapshot.exists || !productIsCanonicalProduct(catalogSnapshot.data())) throw new InventoryAuthorityError("item_not_found", "The selected Product does not exist in the canonical services catalog.", { itemId: line.itemId });
        const catalog = { id: line.itemId, ...catalogSnapshot.data() };
        const stock = stockSnapshot.exists ? { id: line.itemId, ...stockSnapshot.data() } : { productId: line.itemId };
        records.push({ kind: "product", itemId: line.itemId, catalog, stock, balances: productBalanceMap(stock, catalog.inventoryUse), ref: stockRef });
      } else {
        const ref = db.collection("warehouseInventory").doc(line.itemId);
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists || snapshot.data()?.active === false) throw new InventoryAuthorityError("item_not_found", "The selected material / consumable does not exist or is inactive.", { itemId: line.itemId });
        const catalog = { id: line.itemId, ...snapshot.data() };
        records.push({ kind: "material", itemId: line.itemId, catalog, stock: catalog, balances: materialBalanceMap(catalog), ref });
      }
    }
    return records;
  }
  function writeStockRecord(transaction, record, balances, actor, now, rollPatch = {}) {
    if (record.kind === "product") {
      const totals = balanceMapTotals(balances);
      transaction.set(record.ref, {
        productId: record.itemId, inventoryUse: inventoryUse(record), version: 2, active: record.stock.active !== false, balances,
        ...(rollPatch.rolls !== undefined ? { rolls: rollPatch.rolls } : {}),
        ...(rollPatch.inTransitRollCount !== undefined ? { inTransitRollCount: rollPatch.inTransitRollCount } : {}),
        onHand: totals.onHand, reserved: totals.reserved,
        verifiedAt: now, verifiedById: actor.uid, updatedAt: now, updatedById: actor.uid,
      }, { merge: true });
      return;
    }
    const warehouse = normalizeBalance(balances[WAREHOUSE_LOCATION_ID] || {});
    transaction.set(record.ref, {
      inventoryVersion: 2, stockByLocation: balances,
      quantity: warehouse.onHand, minimum: warehouse.minimum, updatedAt: now,
    }, { merge: true });
  }
  return { readStockRecords, writeStockRecord };
}

function createInventoryApi({ db, verifyIdToken, commercialEnabled = process.env.DEMAC_COMMERCIAL_ENABLED === "true" } = {}) {
  if (!db || typeof db.collection !== "function") throw new Error("A Firestore-compatible db is required.");
  if (typeof verifyIdToken !== "function") throw new Error("verifyIdToken is required.");

  async function authenticate(request) {
    const match = String(request?.headers?.authorization || "").match(/^Bearer\s+(.+)$/i);
    if (!match) { const error = new Error("Firebase authentication is required."); error.code = "unauthenticated"; throw error; }
    let decoded;
    try { decoded = await verifyIdToken(match[1]); }
    catch (cause) { const error = new Error("The Firebase session is invalid or expired."); error.code = "unauthenticated"; error.cause = cause; throw error; }
    const uid = cleanText(decoded?.uid || decoded?.sub, 160);
    const profileSnapshot = await db.collection("users").doc(uid).get();
    const profile = profileSnapshot.exists ? profileSnapshot.data() || {} : {};
    const role = cleanText(profile.role || decoded?.role, 80).toLowerCase();
    if (!INVENTORY_ROLES.includes(role) || profile.active === false) { const error = new Error("This user is not allowed to manage inventory."); error.code = "permission_denied"; throw error; }
    return { uid, role, name: cleanText(profile.name || decoded?.name || decoded?.email, 180) || uid, email: cleanText(decoded?.email || profile.email, 180) };
  }
  async function assertLocation(locationId, locations, field) {
    const id = requiredText(locationId, field, "Inventory location", 160);
    const location = locations.find((candidate) => candidate.id === id);
    if (!location) throw new InventoryAuthorityError("invalid_location", "The selected inventory location does not exist or is inactive.", { field, locationId: id });
    return location;
  }
  const { readStockRecords, writeStockRecord } = stockRecordAccess(db);
  function movement(args) {
    return {
      id: args.id, version: 1, itemKind: args.itemKind, itemId: args.itemId,
      itemName: cleanText(args.itemName, 240), quantity: nonNegativeQuantity(args.quantity), type: args.type,
      sourceLocationId: cleanText(args.sourceLocationId, 160), destinationLocationId: cleanText(args.destinationLocationId, 160),
      transferId: cleanText(args.transferId, 180), workOrderId: cleanText(args.workOrderId, 180),
      ...(args.rollId ? { rollId: args.rollId, rollCapacity: args.rollCapacity } : {}),
      ...(args.rollRemaining !== undefined ? { rollRemaining: args.rollRemaining } : {}),
      ...(args.rollCounts ? { rollCounts: args.rollCounts, locationId: args.locationId } : {}),
      ...(Number.isFinite(args.previousOnHand) ? { previousOnHand: args.previousOnHand } : {}),
      ...(Number.isFinite(args.resultingOnHand) ? { resultingOnHand: args.resultingOnHand } : {}),
      reason: cleanText(args.reason, 800), occurredAt: args.now,
      performedById: args.actor.uid, performedByName: args.actor.name,
    };
  }
  function movementRef(id) { return db.collection("inventoryMovements").doc(id); }
  function createMovement(transaction, record) { transaction.create(movementRef(record.id), record); }
  // Read and write a stock document once per SKU. Every subsequent line sees
  // prior reservations/cuts in memory, while cost plans read the pre-line state.
  async function transferStock(transaction, lines) {
    const key = line => line.itemKind + ":" + line.itemId;
    const items = new Map(lines.map(line => [key(line), line]));
    const records = await readStockRecords(transaction, [...items.values()]);
    const state = new Map(records.map(record => [record.kind + ":" + record.itemId, record]));
    return {
      get(line) { return state.get(key(line)); },
      stage(record, balances, patch) {
        record.balances = balances;
        record.stock = { ...record.stock, ...patch, balances };
        record.rollPatch = { ...record.rollPatch, ...patch };
      },
      commit(actor, now) {
        for (const record of records) writeStockRecord(transaction, record, record.balances, actor, now, record.rollPatch);
      },
    };
  }

  async function getSnapshot() {
    const [services, stocks, materials, toolCatalog, toolAssets, transfers, movements, locations] = await Promise.all([
      db.collection("services").get(), db.collection("commercialProductStock").get(), db.collection("warehouseInventory").get(),
      db.collection("toolCatalog").get(), db.collection("vanToolAssets").get(), db.collection("inventoryTransfers").get(),
      db.collection("inventoryMovements").orderBy("occurredAt", "desc").limit(100).get().catch(() => ({ docs: [] })), inventoryLocations(db),
    ]);
    const allTransfers = snapshotItems(transfers);
    const transit = new Map();
    for (const transfer of allTransfers.filter(value => value.status === "in_transit")) {
      for (const line of transfer.lines) {
        const key = line.itemKind + ":" + line.itemId;
        transit.set(key, roundQuantity((transit.get(key) || 0) + nonNegativeQuantity(line.pickedQuantity)));
      }
    }
    const items = normalizedStockItems(snapshotItems(services), snapshotItems(stocks), snapshotItems(materials)).map(item => {
      const inTransit = transit.get(item.itemKind + ":" + item.id) || 0;
      return { ...item, inTransit, companyOnHand: roundQuantity(balanceMapTotals(item.balances).onHand + inTransit) };
    });
    const hasLegacy = items.some((item) => nonNegativeQuantity(item.balances?.[LEGACY_UNASSIGNED_LOCATION_ID]?.onHand) > 0);
    return {
      success: true, version: INVENTORY_API_VERSION,
      locations: hasLegacy ? [...locations, { id: LEGACY_UNASSIGNED_LOCATION_ID, name: "Legacy product stock · location not assigned", type: "legacy", active: true, readOnly: true }] : locations,
      items,
      toolCatalog: snapshotItems(toolCatalog),
      toolAssets: snapshotItems(toolAssets).map((asset) => ({ ...asset, inventoryLocationId: normalizeToolLocation(asset) })),
      transfers: allTransfers.sort((a, b) => String(b.requestedAt || "").localeCompare(String(a.requestedAt || ""))).slice(0, 100),
      movements: snapshotItems(movements), replenishment: buildReplenishment(items, locations),
    };
  }

  async function setStockLevel(data, actor) {
    const stable = requestId(data.requestId);
    const itemKind = normalizeItemKind(data.itemKind);
    const itemId = requiredText(data.itemId, "itemId", "Item id", 180);
    const locationId = requiredText(data.locationId, "locationId", "Location id", 160);
    if (locationId === LEGACY_UNASSIGNED_LOCATION_ID) throw new InventoryAuthorityError("invalid_location", "Legacy unassigned stock must be allocated, not edited as a normal location.");
    const onHand = quantityForKind(data.onHand, "material", { field: "onHand" });
    await assertLocation(locationId, await inventoryLocations(db), "locationId");
    const eventId = deterministicId("IM", `${stable}:stock-level`);
    let result;
    await db.runTransaction(async (transaction) => {
      const eventSnapshot = await transaction.get(movementRef(eventId));
      if (eventSnapshot.exists) {
        verifyCountRetry(eventSnapshot.data(), data, actor);
        result = { replayed: true, movement: { id: eventSnapshot.id, ...eventSnapshot.data() } };
        return;
      }
      const [record] = await readStockRecords(transaction, [{ itemKind, itemId }]);
      quantityForKind(onHand, quantityKind(record), { field: "onHand" });
      const balances = { ...record.balances };
      const before = normalizeBalance(balances[locationId] || {});
      if (data.expectedOnHand !== undefined && Number(data.expectedOnHand) !== before.onHand) throw new InventoryAuthorityError("stock_changed", "Inventory changed since this count was opened. Refresh before saving.", { locationId, onHand: before.onHand });
      if (onHand < before.reserved) throw new InventoryAuthorityError("stock_reserved", "The physical count cannot be lower than stock already reserved for active transfers.", { locationId, reserved: before.reserved, onHand });
      balances[locationId] = { ...before, onHand };
      const now = new Date().toISOString();
      if (commercialEnabled && before.onHand !== onHand && before.onHand > 0 && !data.rollCounts && cleanText(data.reason, 800).length < 4)
        throw new InventoryAuthorityError("invalid_request", "Registra el motivo de la diferencia de inventario.");
      // New roll identities require compatible reservation writers. An existing count can still replay above.
      if (!commercialEnabled && data.rollCounts !== undefined)
        throw new InventoryAuthorityError("module_disabled", "El registro de rollos requiere activar el inventario comercial.");
      const rollPatch = rollMutation(record, "count", { locationId, onHand, rollCounts: data.rollCounts, requestId: eventId });
      const valuation = await planCountCoverage({ db, tx: transaction, stock: record.stock, rollPatch, itemKind, itemId, locationId, beforeOnHand: before.onHand, onHand, inventoryUse: inventoryUse(record) });
      writeValuations(transaction, valuation);
      writeStockRecord(transaction, record, balances, actor, now, rollPatch);
      const event = { countVerified: true, locationId, expectedOnHand: data.expectedOnHand ?? null, ...movement({ id: eventId, itemKind, itemId, rollCounts: data.rollCounts, locationId, itemName: record.catalog.name, quantity: Math.abs(onHand - before.onHand), type: "stock_count_adjustment", sourceLocationId: onHand < before.onHand ? locationId : "", destinationLocationId: onHand > before.onHand ? locationId : "", previousOnHand: before.onHand, resultingOnHand: onHand, reason: cleanText(data.reason, 800) || "Physical inventory count", now, actor }) };
      createMovement(transaction, event);
      result = { replayed: false, movement: event, before, after: balances[locationId] };
    });
    return { success: true, version: INVENTORY_API_VERSION, ...result };
  }

  async function setLocationPolicy(data, actor) {
    requestId(data.requestId);
    const itemKind = normalizeItemKind(data.itemKind);
    const itemId = requiredText(data.itemId, "itemId", "Item id", 180);
    const locationId = requiredText(data.locationId, "locationId", "Location id", 160);
    if (locationId === LEGACY_UNASSIGNED_LOCATION_ID) throw new InventoryAuthorityError("invalid_location", "Legacy unassigned stock cannot have a replenishment policy.");
    await assertLocation(locationId, await inventoryLocations(db), "locationId");
    const minimum = quantityForKind(data.minimum, "material", { field: "minimum" });
    const target = Math.max(minimum, quantityForKind(data.target, "material", { field: "target" }));
    let balance;
    await db.runTransaction(async (transaction) => {
      const [record] = await readStockRecords(transaction, [{ itemKind, itemId }]);
      quantityForKind(minimum, quantityKind(record), { field: "minimum" });
      quantityForKind(target, quantityKind(record), { field: "target" });
      const balances = { ...record.balances };
      balance = { ...normalizeBalance(balances[locationId] || {}), minimum, target };
      balances[locationId] = balance;
      writeStockRecord(transaction, record, balances, actor, new Date().toISOString());
    });
    return { success: true, version: INVENTORY_API_VERSION, itemKind, itemId, locationId, balance };
  }

  async function updateLocationInventoryState(data, actor) {
    const stable = requestId(data.requestId);
    const itemKind = normalizeItemKind(data.itemKind);
    const itemId = requiredText(data.itemId, "itemId", "Item id", 180);
    const locationId = requiredText(data.locationId, "locationId", "Location id", 160);
    if (locationId === LEGACY_UNASSIGNED_LOCATION_ID) throw new InventoryAuthorityError("invalid_location", "Legacy unassigned stock must be allocated, not edited as a normal location.");
    const onHand = quantityForKind(data.onHand, "material", { field: "onHand" });
    const minimum = quantityForKind(data.minimum, "material", { field: "minimum" });
    const target = quantityForKind(data.target, "material", { field: "target" });
    if (target < minimum) throw new InventoryAuthorityError("invalid_request", "Target quantity must be greater than or equal to minimum quantity.", { minimum, target });
    await assertLocation(locationId, await inventoryLocations(db), "locationId");
    const eventId = deterministicId("IM", `${stable}:location-inventory-state`);
    let result;
    await db.runTransaction(async (transaction) => {
      const eventSnapshot = await transaction.get(movementRef(eventId));
      if (eventSnapshot.exists) {
        verifyCountRetry(eventSnapshot.data(), data, actor);
        result = { replayed: true, movement: { id: eventSnapshot.id, ...eventSnapshot.data() } };
        return;
      }
      const [record] = await readStockRecords(transaction, [{ itemKind, itemId }]);
      quantityForKind(onHand, quantityKind(record), { field: "onHand" });
      quantityForKind(minimum, quantityKind(record), { field: "minimum" });
      quantityForKind(target, quantityKind(record), { field: "target" });
      const balances = { ...record.balances };
      const before = normalizeBalance(balances[locationId] || {});
      if (data.expectedOnHand !== undefined && Number(data.expectedOnHand) !== before.onHand) throw new InventoryAuthorityError("stock_changed", "Inventory changed since this count was opened. Refresh before saving.", { locationId, onHand: before.onHand });
      if (onHand < before.reserved) throw new InventoryAuthorityError("stock_reserved", "The physical count cannot be lower than stock already reserved at this location.", { locationId, reserved: before.reserved, onHand });
      const after = { ...before, onHand, minimum, target };
      balances[locationId] = after;
      const now = new Date().toISOString();
      if (commercialEnabled && before.onHand !== onHand && before.onHand > 0 && !data.rollCounts && cleanText(data.reason, 800).length < 4)
        throw new InventoryAuthorityError("invalid_request", "Registra el motivo de la diferencia de inventario.");
      // New roll identities require compatible reservation writers. An existing count can still replay above.
      if (!commercialEnabled && data.rollCounts !== undefined)
        throw new InventoryAuthorityError("module_disabled", "El registro de rollos requiere activar el inventario comercial.");
      const rollPatch = rollMutation(record, "count", { locationId, onHand, rollCounts: data.rollCounts, requestId: eventId });
      const valuation = await planCountCoverage({ db, tx: transaction, stock: record.stock, rollPatch, itemKind, itemId, locationId, beforeOnHand: before.onHand, onHand, inventoryUse: inventoryUse(record) });
      writeValuations(transaction, valuation);
      writeStockRecord(transaction, record, balances, actor, now, rollPatch);
      const event = {
        ...movement({
          id: eventId,
          itemKind,
          itemId,
          itemName: record.catalog.name,
          quantity: Math.abs(onHand - before.onHand),
          type: "stock_count_adjustment",
          rollCounts: data.rollCounts,
          locationId,
          sourceLocationId: onHand < before.onHand ? locationId : "",
          destinationLocationId: onHand > before.onHand ? locationId : "",
          previousOnHand: before.onHand,
          resultingOnHand: onHand,
          reason: cleanText(data.reason, 800) || "Physical inventory count and location policy update",
          now,
          actor,
        }),
        requestId: stable,
        locationId,
        countVerified: true, expectedOnHand: data.expectedOnHand ?? null,
        previousMinimum: before.minimum,
        resultingMinimum: minimum,
        previousTarget: before.target,
        resultingTarget: target,
      };
      createMovement(transaction, event);
      result = { replayed: false, movement: event, before, after };
    });
    return { success: true, version: INVENTORY_API_VERSION, ...result };
  }

  async function allocateLegacyProductStock(data, actor) {
    const stable = requestId(data.requestId);
    const itemId = requiredText(data.itemId, "itemId", "Product id", 180);
    const allocations = Array.isArray(data.allocations) ? data.allocations.map((row) => ({ locationId: cleanText(row?.locationId, 160), quantity: quantityForKind(row?.quantity, "material", { positive: true, field: "allocations.quantity" }) })).filter((row) => row.locationId) : [];
    if (!allocations.length) throw new InventoryAuthorityError("invalid_request", "At least one destination allocation is required.");
    const locations = await inventoryLocations(db);
    for (const allocation of allocations) await assertLocation(allocation.locationId, locations, "allocations.locationId");
    if (allocations.some((row) => row.locationId === LEGACY_UNASSIGNED_LOCATION_ID)) throw new InventoryAuthorityError("invalid_location", "Legacy unassigned cannot be an allocation destination.");
    const eventId = deterministicId("IM", `${stable}:legacy-allocation`);
    let result;
    await db.runTransaction(async (transaction) => {
      const eventSnapshot = await transaction.get(movementRef(eventId));
      if (eventSnapshot.exists) { result = { replayed: true }; return; }
      const [record] = await readStockRecords(transaction, [{ itemKind: "product", itemId }]);
      const balances = { ...record.balances };
      const legacy = normalizeBalance(balances[LEGACY_UNASSIGNED_LOCATION_ID] || {});
      if (!legacy.onHand && !legacy.reserved) throw new InventoryAuthorityError("no_legacy_stock", "This product has no legacy unassigned stock to allocate.", { itemId });
      if (legacy.reserved) throw new InventoryAuthorityError("stock_reserved", "Legacy product stock cannot be allocated while it has reservations.", { itemId, reserved: legacy.reserved });
      for (const allocation of allocations) quantityForKind(allocation.quantity, quantityKind(record), { positive: true, field: "allocations.quantity" });
      const total = allocations.reduce((sum, row) => roundQuantity(sum + row.quantity), 0);
      if (total !== legacy.onHand) throw new InventoryAuthorityError("allocation_total_mismatch", "Legacy stock allocation must equal the complete unassigned quantity.", { expected: legacy.onHand, provided: total });
      delete balances[LEGACY_UNASSIGNED_LOCATION_ID];
      for (const allocation of allocations) {
        const current = normalizeBalance(balances[allocation.locationId] || {});
        balances[allocation.locationId] = { ...current, onHand: roundQuantity(current.onHand + allocation.quantity) };
      }
      const now = new Date().toISOString();
      writeStockRecord(transaction, record, balances, actor, now);
      const event = movement({ id: eventId, itemKind: "product", itemId, itemName: record.catalog.name, quantity: legacy.onHand, type: "legacy_location_allocation", sourceLocationId: LEGACY_UNASSIGNED_LOCATION_ID, reason: allocations.map((row) => `${row.locationId}:${row.quantity}`).join(", "), now, actor });
      createMovement(transaction, event);
      result = { replayed: false, allocations, movement: event };
    });
    return { success: true, version: INVENTORY_API_VERSION, ...result };
  }

  async function createTransfer(data, actor) {
    const stable = requestId(data.requestId);
    const sourceLocationId = requiredText(data.sourceLocationId, "sourceLocationId", "Source location", 160);
    const destinationLocationId = requiredText(data.destinationLocationId, "destinationLocationId", "Destination location", 160);
    if (sourceLocationId === destinationLocationId) throw new InventoryAuthorityError("invalid_request", "Source and destination must be different locations.");
    const locations = await inventoryLocations(db);
    const source = await assertLocation(sourceLocationId, locations, "sourceLocationId");
    const destination = await assertLocation(destinationLocationId, locations, "destinationLocationId");
    const fractionalLineIds = new Set();
    const lines = normalizedTransferLines(data.lines, fractionalLineIds, data.rollLineMode);
    const transferId = deterministicId("IT", stable);
    const transferRef = db.collection("inventoryTransfers").doc(transferId);
    let transfer; let replayed = false;
    await db.runTransaction(async (transaction) => {
      const existing = await transaction.get(transferRef);
      if (existing.exists) {
        transfer = { id: existing.id, ...existing.data() };
        if (lines.some(line => line.rollId) || transfer.lines.some(line => line.rollId)) {
          const same = transfer.requestedById === actor.uid && transfer.sourceLocationId === sourceLocationId &&
            transfer.assignedPickupStaffId === cleanText(data.assignedPickupStaffId, 180) &&
            transfer.assignedPickupName === cleanText(data.assignedPickupName, 180) && transfer.note === cleanText(data.note, 1000) &&
            transfer.destinationLocationId === destinationLocationId && transfer.lines.length === lines.length &&
            lines.every((line, i) => line.lineId === transfer.lines[i].lineId && line.rollId === transfer.lines[i].rollId &&
              line.requestedQuantity === transfer.lines[i].requestedQuantity);
          if (!same) throw new InventoryAuthorityError("idempotency_conflict", "Este despacho ya se solicitó con otros datos.");
        }
        replayed = true;
        return;
      }
      const stock = await transferStock(transaction, lines);
      const now = new Date().toISOString();
      const enriched = [];
      for (const line of lines) {
        const record = stock.get(line);
        const kind = quantityKind(record);
        quantityForKind(line.requestedQuantity, kind, { field: "requestedQuantity" });
        if (kind === "product" && fractionalLineIds.has(line.lineId))
          throw new InventoryAuthorityError("invalid_request", "Indica cantidades enteras para cada pieza.");
        const balances = { ...record.balances };
        const sourceBalance = normalizeBalance(balances[sourceLocationId] || {});
        if (availableStock(sourceBalance) < line.requestedQuantity) throw new InventoryAuthorityError("insufficient_stock", `${record.catalog.name || line.itemId} does not have enough available stock at ${source.name}.`, { itemId: line.itemId, available: availableStock(sourceBalance), requested: line.requestedQuantity });
        balances[sourceLocationId] = { ...sourceBalance, reserved: roundQuantity(sourceBalance.reserved + line.requestedQuantity) };
        const rollPatch = rollMutation(record, "reserve", { locationId: sourceLocationId, quantity: line.requestedQuantity,
          rollId: line.rollId, reservationId: transferId });
        const roll = line.rollId && record.stock.rolls.find(r => r.id === line.rollId);
        stock.stage(record, balances, rollPatch);
        enriched.push({ ...line, ...(roll ? { rollCapacity: roll.capacity } : {}), itemName: cleanText(record.catalog.name, 240) || line.itemId, unit: cleanText(record.catalog.inventoryUnit || record.catalog.unit, 80) || "unit", pickedQuantity: 0, receivedQuantity: 0 });
      }
      transfer = {
        id: transferId, version: 1, sourceLocationId, sourceLocationName: source.name,
        destinationLocationId, destinationLocationName: destination.name, status: "requested", lines: enriched,
        requestedById: actor.uid, requestedByName: actor.name, requestedAt: now,
        assignedPickupStaffId: cleanText(data.assignedPickupStaffId, 180), assignedPickupName: cleanText(data.assignedPickupName, 180),
        note: cleanText(data.note, 1000), requestId: stable, updatedAt: now,
      };
      stock.commit(actor, now);
      transaction.create(transferRef, transfer);
    });
    return { success: true, version: INVENTORY_API_VERSION, replayed, transfer };
  }

  async function pickupTransfer(data, actor) {
    requestId(data.requestId);
    const transferId = requiredText(data.transferId, "transferId", "Transfer id", 180);
    const quantities = suppliedQuantityMap(data.lines, "pickedQuantity");
    const transferRef = db.collection("inventoryTransfers").doc(transferId);
    let transfer; let replayed = false;
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(transferRef);
      if (!snapshot.exists) throw new InventoryAuthorityError("transfer_not_found", "The transfer no longer exists.", { transferId });
      const current = { id: snapshot.id, ...snapshot.data() };
      verifyRollLeg(current, data.lines, "pickedQuantity");
      if (current.status === "in_transit" || current.status === "completed") { transfer = current; replayed = true; return; }
      if (current.status !== "requested") throw new InventoryAuthorityError("invalid_transfer_state", "Only a requested transfer can be picked up.", { status: current.status });
      const stock = await transferStock(transaction, current.lines);
      const now = new Date().toISOString();
      const nextLines = [];
      const pendingWrites = [];
      for (const line of current.lines) {
        const record = stock.get(line);
        const balances = { ...record.balances };
        const source = normalizeBalance(balances[current.sourceLocationId] || {});
        const requested = quantityForKind(line.requestedQuantity, quantityKind(record), { field: "requestedQuantity" });
        const picked = quantities.has(line.lineId) ? quantityForKind(quantities.get(line.lineId), quantityKind(record), { field: "pickedQuantity" }) : requested;
        if (picked > requested) throw new InventoryAuthorityError("invalid_request", "Picked quantity cannot exceed requested quantity.", { lineId: line.lineId });
        if (source.onHand < picked || source.reserved < requested) throw new InventoryAuthorityError("stock_changed", `${line.itemName} stock changed after this transfer was requested.`, { lineId: line.lineId });
        balances[current.sourceLocationId] = { ...source, onHand: roundQuantity(source.onHand - picked), reserved: roundQuantity(source.reserved - requested) };
        if (line.rollId && picked !== requested)
          throw new InventoryAuthorityError("invalid_request", "Retira el rollo completo o cancela el despacho.");
        const rollPatch = rollMutation(record, "pickup", { locationId: current.sourceLocationId, quantity: picked, requestedQuantity: requested,
          rollId: line.rollId, reservationId: transferId, rollCapacity: line.rollCapacity });
        if (picked > 0) {
          const event = movement({ id: deterministicId("IM", `${transferId}:out:${line.lineId}`), itemKind: line.itemKind, itemId: line.itemId, itemName: line.itemName, rollId: line.rollId, rollCapacity: line.rollCapacity, quantity: picked, type: "transfer_out", sourceLocationId: current.sourceLocationId, destinationLocationId: current.destinationLocationId, transferId, now, actor });
          const valuation = await planPhysicalValuation({ db, tx: transaction, stock: record.stock, movement: event, inventoryUse: inventoryUse(record),
            beforeOnHand: source.onHand, pickupMovementId: deterministicId("IM", `${transferId}:out:${line.lineId}`) });
          pendingWrites.push(() => { createMovement(transaction, event); writeValuations(transaction, valuation); });
        }
        stock.stage(record, balances, rollPatch);
        nextLines.push({ ...line, pickedQuantity: picked, pickupShortfall: roundQuantity(Math.max(0, requested - picked)) });
      }
      stock.commit(actor, now);
      for (const write of pendingWrites) write();
      transfer = { ...current, lines: nextLines, status: "in_transit", pickedUpById: actor.uid, pickedUpByName: actor.name, pickedUpAt: now, pickupNote: cleanText(data.note, 1000), updatedAt: now };
      transaction.set(transferRef, transfer, { merge: true });
    });
    return { success: true, version: INVENTORY_API_VERSION, replayed, transfer };
  }

  async function receiveTransfer(data, actor) {
    requestId(data.requestId);
    const transferId = requiredText(data.transferId, "transferId", "Transfer id", 180);
    const quantities = suppliedQuantityMap(data.lines, "receivedQuantity");
    const transferRef = db.collection("inventoryTransfers").doc(transferId);
    let transfer; let replayed = false;
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(transferRef);
      if (!snapshot.exists) throw new InventoryAuthorityError("transfer_not_found", "The transfer no longer exists.", { transferId });
      const current = { id: snapshot.id, ...snapshot.data() };
      verifyRollLeg(current, data.lines, "receivedQuantity");
      if (current.status === "completed") { transfer = current; replayed = true; return; }
      if (current.status !== "in_transit") throw new InventoryAuthorityError("invalid_transfer_state", "Only an in-transit transfer can be received.", { status: current.status });
      const stock = await transferStock(transaction, current.lines);
      const nextQuantities = current.lines.map((line) => {
        const record = stock.get(line);
        const picked = quantityForKind(line.pickedQuantity, quantityKind(record), { field: "pickedQuantity" });
        const received = quantities.has(line.lineId) ? quantityForKind(quantities.get(line.lineId), quantityKind(record), { field: "receivedQuantity" }) : picked;
        if (line.rollId && (received !== picked || picked !== line.requestedQuantity))
          throw new InventoryAuthorityError("invalid_request", "Confirma todos los metros del rollo despachado.");
        return { line, picked, received };
      });
      if (nextQuantities.some(({ picked, received }) => received > picked)) throw new InventoryAuthorityError("invalid_request", "Received quantity cannot exceed picked quantity.");
      const hasDiscrepancy = nextQuantities.some(({ picked, received }) => picked !== received);
      const discrepancyNote = cleanText(data.discrepancyNote, 1000);
      if (hasDiscrepancy && !discrepancyNote) throw new InventoryAuthorityError("discrepancy_note_required", "A discrepancy note is required when received quantities differ from picked quantities.");
      const now = new Date().toISOString();
      const nextLines = [];
      const pendingWrites = [];
      for (const { line, picked, received } of nextQuantities) {
        const record = stock.get(line);
        const balances = { ...record.balances };
        const destination = normalizeBalance(balances[current.destinationLocationId] || {});
        balances[current.destinationLocationId] = { ...destination, onHand: roundQuantity(destination.onHand + received) };
        const rollPatch = rollMutation(record, "receive", { locationId: current.destinationLocationId, quantity: received,
          rollId: line.rollId, reservationId: transferId, rollCapacity: line.rollCapacity });
        if (received > 0) {
          const event = movement({ id: deterministicId("IM", `${transferId}:in:${line.lineId}`), itemKind: line.itemKind, itemId: line.itemId, itemName: line.itemName, rollId: line.rollId, rollCapacity: line.rollCapacity, quantity: received, type: "transfer_in", sourceLocationId: current.sourceLocationId, destinationLocationId: current.destinationLocationId, transferId, now, actor });
          const valuation = await planPhysicalValuation({ db, tx: transaction, stock: record.stock, movement: event, inventoryUse: inventoryUse(record),
            beforeOnHand: destination.onHand, pickupMovementId: deterministicId("IM", `${transferId}:out:${line.lineId}`) });
          pendingWrites.push(() => { createMovement(transaction, event); writeValuations(transaction, valuation); });
        }
        const variance = roundQuantity(Math.max(0, picked - received));
        if (variance > 0) pendingWrites.push(() => createMovement(transaction, movement({ id: deterministicId("IM", `${transferId}:variance:${line.lineId}`), itemKind: line.itemKind, itemId: line.itemId, itemName: line.itemName, rollId: line.rollId, rollCapacity: line.rollCapacity, quantity: variance, type: "transfer_variance", transferId, reason: discrepancyNote, now, actor })));
        stock.stage(record, balances, rollPatch);
        nextLines.push({ ...line, receivedQuantity: received, varianceQuantity: variance });
      }
      stock.commit(actor, now);
      for (const write of pendingWrites) write();
      transfer = { ...current, lines: nextLines, status: "completed", hasDiscrepancy, discrepancyNote, receivedById: actor.uid, receivedByName: actor.name, receivedAt: now, completedAt: now, updatedAt: now };
      transaction.set(transferRef, transfer, { merge: true });
    });
    return { success: true, version: INVENTORY_API_VERSION, replayed, transfer };
  }

  async function cancelTransfer(data, actor) {
    requestId(data.requestId);
    const transferId = requiredText(data.transferId, "transferId", "Transfer id", 180);
    const transferRef = db.collection("inventoryTransfers").doc(transferId);
    let transfer;
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(transferRef);
      if (!snapshot.exists) throw new InventoryAuthorityError("transfer_not_found", "The transfer no longer exists.", { transferId });
      const current = { id: snapshot.id, ...snapshot.data() };
      if (current.status === "cancelled") { transfer = current; return; }
      if (current.status !== "requested") throw new InventoryAuthorityError("invalid_transfer_state", "A transfer can only be cancelled before pickup.", { status: current.status });
      const stock = await transferStock(transaction, current.lines);
      const now = new Date().toISOString();
      for (const line of current.lines) {
        const record = stock.get(line);
        const balances = { ...record.balances };
        const source = normalizeBalance(balances[current.sourceLocationId] || {});
        balances[current.sourceLocationId] = { ...source, reserved: roundQuantity(Math.max(0, source.reserved - quantityForKind(line.requestedQuantity, quantityKind(record), { field: "requestedQuantity" }))) };
        const rollPatch = rollMutation(record, "cancel", { locationId: current.sourceLocationId, quantity: line.requestedQuantity,
          rollId: line.rollId, reservationId: transferId });
        stock.stage(record, balances, rollPatch);
      }
      stock.commit(actor, now);
      transfer = { ...current, status: "cancelled", cancelledAt: now, cancelledById: actor.uid, cancelledByName: actor.name, cancellationReason: cleanText(data.reason, 1000) || "Cancelled before pickup", updatedAt: now };
      transaction.set(transferRef, transfer, { merge: true });
    });
    return { success: true, version: INVENTORY_API_VERSION, transfer };
  }

  async function addToolToVan(data, actor) {
    const allowedFields = new Set([
      "requestId", "vanId", "toolCatalogId", "newCatalog", "condition", "purchaseCost", "quantity", "notes",
      "photoUrl", "photoStoragePath", "thumbnailUrl", "thumbnailStoragePath",
    ]);
    const unexpectedFields = Object.keys(data || {}).filter((field) => !allowedFields.has(field));
    if (unexpectedFields.length) {
      throw new InventoryAuthorityError("invalid_request", "Unsupported add-tool fields were provided.", { fields: unexpectedFields });
    }

    const stable = requestId(data.requestId);
    const vanId = requiredText(data.vanId, "vanId", "Van", 160);
    const suppliedCatalogId = hasOwn(data, "toolCatalogId");
    const suppliedNewCatalog = hasOwn(data, "newCatalog");
    if (suppliedCatalogId === suppliedNewCatalog) {
      throw new InventoryAuthorityError("invalid_request", "Provide exactly one existing toolCatalogId or newCatalog definition.", { fields: ["toolCatalogId", "newCatalog"] });
    }
    const condition = cleanText(data.condition, 80);
    if (!TOOL_CONDITIONS.includes(condition)) {
      throw new InventoryAuthorityError("invalid_request", "Tool condition is not supported.", { field: "condition", condition, allowed: TOOL_CONDITIONS });
    }
    const quantity = positiveToolInt(data.quantity, "quantity");
    const purchaseCost = hasOwn(data, "purchaseCost") ? nonNegativeToolNumber(data.purchaseCost, "purchaseCost") : undefined;
    const notes = hasOwn(data, "notes") ? cleanText(data.notes, 1_500) : undefined;
    const { photoUrl, photoStoragePath } = toolPhotoReference(data.photoUrl, data.photoStoragePath);
    const suppliedThumbnailUrl = hasOwn(data, "thumbnailUrl");
    const suppliedThumbnailStoragePath = hasOwn(data, "thumbnailStoragePath");
    if (suppliedThumbnailUrl !== suppliedThumbnailStoragePath) {
      throw new InventoryAuthorityError("invalid_request", "Tool thumbnail URL and storage path must be provided together.", { fields: ["thumbnailUrl", "thumbnailStoragePath"] });
    }
    const thumbnail = suppliedThumbnailUrl
      ? toolPhotoReference(data.thumbnailUrl, data.thumbnailStoragePath, { urlField: "thumbnailUrl", pathField: "thumbnailStoragePath", label: "Tool thumbnail" })
      : undefined;

    let newCatalogDefinition;
    if (suppliedNewCatalog) {
      if (!data.newCatalog || typeof data.newCatalog !== "object" || Array.isArray(data.newCatalog)) {
        throw new InventoryAuthorityError("invalid_request", "newCatalog must be an object.", { field: "newCatalog" });
      }
      const catalogFields = new Set(["name", "description", "category", "standardCost", "trackingMode", "recommendedQuantity"]);
      const unexpectedCatalogFields = Object.keys(data.newCatalog).filter((field) => !catalogFields.has(field));
      if (unexpectedCatalogFields.length) {
        throw new InventoryAuthorityError("invalid_request", "Unsupported new-catalog fields were provided.", { fields: unexpectedCatalogFields });
      }
      newCatalogDefinition = {
        name: requiredText(data.newCatalog.name, "newCatalog.name", "Tool name", 240),
        description: cleanText(data.newCatalog.description, 1_000),
        category: requiredText(data.newCatalog.category, "newCatalog.category", "Tool category", 160),
        standardCost: nonNegativeToolNumber(data.newCatalog.standardCost, "newCatalog.standardCost"),
        trackingMode: normalizeToolTrackingMode(data.newCatalog.trackingMode),
        recommendedQuantity: positiveToolInt(data.newCatalog.recommendedQuantity, "newCatalog.recommendedQuantity"),
      };
    }

    const catalogId = suppliedCatalogId
      ? requiredText(data.toolCatalogId, "toolCatalogId", "Tool catalog id", 180)
      : deterministicId("TC", `${stable}:add-tool-to-van:catalog`);
    const eventId = deterministicId("IM", `${stable}:add-tool-to-van`);
    const catalogRows = newCatalogDefinition ? snapshotItems(await db.collection("toolCatalog").get()) : [];
    const duplicateCatalog = newCatalogDefinition
      ? catalogRows.find((catalog) => (
        catalog.active !== false
        && catalog.id !== catalogId
        && cleanText(catalog.name, 240).toLocaleLowerCase("en") === newCatalogDefinition.name.toLocaleLowerCase("en")
      ))
      : undefined;
    const nextCatalogSequence = newCatalogDefinition
      ? Math.max(0, ...catalogRows.map((catalog) => nonNegativeInt(catalog.sequence))) + 1
      : 0;
    const assetRows = snapshotItems(await db.collection("vanToolAssets").get());
    const nextIndividualUnitNumber = Math.max(0, ...assetRows
      .filter((asset) => asset.toolCatalogId === catalogId && cleanText(asset.trackingMode, 40).toLowerCase() !== "quantity")
      .map((asset) => {
        const explicit = Number(asset.unitNumber);
        if (Number.isInteger(explicit) && explicit > 0) return explicit;
        const suffix = cleanText(asset.assetCode, 160).match(/-(\d+)$/)?.[1];
        const inferred = Number(suffix);
        return Number.isInteger(inferred) && inferred > 0 ? inferred : 0;
      })) + 1;
    const possibleQuantityGroups = assetRows.filter((asset) => (
      asset.toolCatalogId === catalogId
      && cleanText(asset.trackingMode, 40).toLowerCase() === "quantity"
      && normalizeToolLocation(asset) === vanId
    ));

    let result;
    await db.runTransaction(async (transaction) => {
      const eventSnapshot = await transaction.get(movementRef(eventId));
      if (eventSnapshot.exists) {
        const existingMovement = { id: eventSnapshot.id, ...eventSnapshot.data() };
        const replayAssetId = requiredText(existingMovement.toolAssetId || existingMovement.itemId, "itemId", "Audited tool asset id", 180);
        const replayCatalogId = requiredText(existingMovement.toolCatalogId || catalogId, "toolCatalogId", "Audited tool catalog id", 180);
        const [assetSnapshot, catalogSnapshot] = await Promise.all([
          transaction.get(db.collection("vanToolAssets").doc(replayAssetId)),
          transaction.get(db.collection("toolCatalog").doc(replayCatalogId)),
        ]);
        if (!assetSnapshot.exists || !catalogSnapshot.exists) {
          throw new InventoryAuthorityError("inventory_integrity_error", "The audited Tool registration is missing its canonical records.", { assetId: replayAssetId, toolCatalogId: replayCatalogId });
        }
        result = {
          replayed: true,
          catalog: { id: catalogSnapshot.id, ...catalogSnapshot.data() },
          asset: { id: assetSnapshot.id, ...assetSnapshot.data() },
          movement: existingMovement,
        };
        return;
      }

      if (duplicateCatalog) {
        throw new InventoryAuthorityError("duplicate_tool_catalog", "An active Tool catalog item already uses this name. Reuse the existing catalog instead.", {
          field: "newCatalog.name",
          toolCatalogId: duplicateCatalog.id,
        });
      }

      const vanSnapshot = await transaction.get(db.collection("vans").doc(vanId));
      if (!vanSnapshot.exists || vanSnapshot.data()?.active === false) {
        throw new InventoryAuthorityError("invalid_location", "The selected Van does not exist or is inactive.", { field: "vanId", vanId });
      }

      const catalogRef = db.collection("toolCatalog").doc(catalogId);
      const catalogSnapshot = await transaction.get(catalogRef);
      let catalog;
      let catalogCreated = false;
      if (newCatalogDefinition) {
        if (catalogSnapshot.exists) {
          throw new InventoryAuthorityError("request_conflict", "This request already owns a Tool catalog record without its audit event.", { requestId: stable, toolCatalogId: catalogId });
        }
        const now = new Date().toISOString();
        catalog = {
          id: catalogId,
          sequence: nextCatalogSequence,
          ...newCatalogDefinition,
          active: true,
          createdAt: now,
          updatedAt: now,
          createdByUserId: actor.uid,
          createdByName: actor.name,
        };
        catalogCreated = true;
      } else {
        if (!catalogSnapshot.exists || catalogSnapshot.data()?.active === false) {
          throw new InventoryAuthorityError("item_not_found", "The selected Tool catalog item does not exist or is inactive.", { toolCatalogId: catalogId });
        }
        catalog = { id: catalogSnapshot.id, ...catalogSnapshot.data() };
      }

      const trackingMode = normalizeToolTrackingMode(catalog.trackingMode || "individual");
      if (trackingMode === "individual" && quantity !== 1) {
        throw new InventoryAuthorityError("invalid_request", "Fast Mode adds exactly one physical asset for individually tracked tools.", { field: "quantity", quantity, trackingMode });
      }
      if (possibleQuantityGroups.length > 1) {
        throw new InventoryAuthorityError("inventory_integrity_error", "More than one quantity group exists for this Tool and Van.", { toolCatalogId: catalogId, vanId });
      }

      const assetId = trackingMode === "individual"
        ? deterministicId("TA", `${stable}:add-tool-to-van:asset`)
        : possibleQuantityGroups[0]?.id || deterministicId("TAG", `${catalogId}:${vanId}:quantity`);
      const assetRef = db.collection("vanToolAssets").doc(assetId);
      const assetSnapshot = await transaction.get(assetRef);
      const now = new Date().toISOString();
      const lifecycleEntry = {
        id: deterministicId("TL", `${stable}:add-tool-to-van:${assetId}`),
        action: "registered",
        occurredAt: now,
        performedByUserId: actor.uid,
        performedByName: actor.name,
        toVanId: vanId,
        quantity,
        reason: trackingMode === "quantity" && assetSnapshot.exists ? "Quantity added to Van Tool inventory" : "Tool added to Van inventory",
        condition,
        photoUrl,
        photoStoragePath,
        ...(thumbnail ? {
          thumbnailUrl: thumbnail.photoUrl,
          thumbnailStoragePath: thumbnail.photoStoragePath,
        } : {}),
        ...(purchaseCost === undefined ? {} : { purchaseCost }),
        ...(notes === undefined ? {} : { notes }),
      };

      let asset;
      if (trackingMode === "quantity" && assetSnapshot.exists) {
        const current = { id: assetSnapshot.id, ...assetSnapshot.data() };
        if (current.toolCatalogId !== catalogId || normalizeToolLocation(current) !== vanId || cleanText(current.trackingMode, 40).toLowerCase() !== "quantity") {
          throw new InventoryAuthorityError("inventory_integrity_error", "The quantity-group identity conflicts with another Tool record.", { assetId, toolCatalogId: catalogId, vanId });
        }
        if (current.active === false || current.retiredAt) {
          throw new InventoryAuthorityError("invalid_tool_state", "A retired or inactive Tool quantity group cannot receive new units.", { assetId });
        }
        const currentExpected = nonNegativeToolNumber(current.quantityExpected ?? 0, "quantityExpected", { integer: true });
        const currentPresent = nonNegativeToolNumber(
          current.quantityPresent ?? (current.present === false ? 0 : currentExpected),
          "quantityPresent",
          { integer: true },
        );
        const updates = {
          quantityExpected: currentExpected + quantity,
          quantityPresent: currentPresent + quantity,
          updatedAt: now,
          updatedById: actor.uid,
          updatedByName: actor.name,
          lifecycleHistory: [...(Array.isArray(current.lifecycleHistory) ? current.lifecycleHistory : []), lifecycleEntry],
        };
        asset = { ...current, ...updates };
        transaction.set(assetRef, updates, { merge: true });
      } else {
        if (assetSnapshot.exists) {
          throw new InventoryAuthorityError("request_conflict", "This request already owns a Tool asset without its audit event.", { requestId: stable, assetId });
        }
        const standardCost = nonNegativeToolNumber(catalog.standardCost ?? 0, "standardCost");
        asset = {
          id: assetId,
          toolCatalogId: catalogId,
          assetCode: toolAssetCode(vanId, catalog, trackingMode, stable),
          vanId,
          assigned: true,
          trackingMode,
          ...(trackingMode === "individual" ? { unitNumber: nextIndividualUnitNumber } : {}),
          quantityExpected: trackingMode === "quantity" ? quantity : 1,
          quantityPresent: trackingMode === "quantity" ? quantity : 1,
          condition,
          operationalStatus: "Disponible",
          purchaseCost: purchaseCost === undefined ? standardCost : purchaseCost,
          present: true,
          active: true,
          locationType: "van",
          locationId: vanId,
          latestPhotoUrl: photoUrl,
          latestPhotoStoragePath: photoStoragePath,
          latestPhotoAt: now,
          ...(thumbnail ? {
            latestThumbnailUrl: thumbnail.photoUrl,
            latestThumbnailStoragePath: thumbnail.photoStoragePath,
            latestThumbnailSourcePhotoPath: photoStoragePath,
          } : {}),
          notes: notes || "",
          lifecycleHistory: [lifecycleEntry],
          createdAt: now,
          updatedAt: now,
          createdById: actor.uid,
          createdByName: actor.name,
          updatedById: actor.uid,
          updatedByName: actor.name,
        };
        transaction.create(assetRef, asset);
      }

      if (catalogCreated) transaction.create(catalogRef, catalog);
      const event = {
        ...movement({
          id: eventId,
          itemKind: "tool_asset",
          itemId: assetId,
          itemName: asset.assetCode || catalog.name || assetId,
          quantity,
          type: "tool_added_to_van",
          destinationLocationId: vanId,
          reason: "Tool added to Van inventory",
          now,
          actor,
        }),
        toolAssetId: assetId,
        toolCatalogId: catalogId,
        trackingMode,
        catalogCreated,
      };
      createMovement(transaction, event);
      result = { replayed: false, catalog, asset, movement: event };
    });
    return { success: true, version: INVENTORY_API_VERSION, ...result };
  }

  async function updateToolAssetDetails(data, actor) {
    const stable = requestId(data.requestId);
    const assetId = requiredText(data.assetId, "assetId", "Tool asset id", 180);
    const allowedFields = new Set([
      "requestId", "assetId", "condition", "notes", "purchaseCost", "quantityExpected", "quantityPresent",
    ]);
    const unexpectedFields = Object.keys(data || {}).filter((field) => !allowedFields.has(field));
    if (unexpectedFields.length) {
      throw new InventoryAuthorityError("invalid_request", "Unsupported tool detail fields were provided.", { fields: unexpectedFields });
    }

    const detailFields = ["condition", "notes", "purchaseCost", "quantityExpected", "quantityPresent"];
    const suppliedFields = detailFields.filter((field) => hasOwn(data, field));
    if (!suppliedFields.length) {
      throw new InventoryAuthorityError("invalid_request", "At least one tool detail is required.", { fields: detailFields });
    }

    const requestedChanges = {};
    if (hasOwn(data, "condition")) {
      const condition = cleanText(data.condition, 80);
      if (!TOOL_CONDITIONS.includes(condition)) {
        throw new InventoryAuthorityError("invalid_request", "Tool condition is not supported.", { field: "condition", condition, allowed: TOOL_CONDITIONS });
      }
      requestedChanges.condition = condition;
    }
    if (hasOwn(data, "notes")) requestedChanges.notes = cleanText(data.notes, 1_500);
    if (hasOwn(data, "purchaseCost")) requestedChanges.purchaseCost = nonNegativeToolNumber(data.purchaseCost, "purchaseCost");
    if (hasOwn(data, "quantityExpected")) requestedChanges.quantityExpected = nonNegativeToolNumber(data.quantityExpected, "quantityExpected", { integer: true });
    if (hasOwn(data, "quantityPresent")) requestedChanges.quantityPresent = nonNegativeToolNumber(data.quantityPresent, "quantityPresent", { integer: true });

    const eventId = deterministicId("IM", `${stable}:tool-details:${assetId}`);
    let result;
    await db.runTransaction(async (transaction) => {
      const ref = db.collection("vanToolAssets").doc(assetId);
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) throw new InventoryAuthorityError("item_not_found", "The tool asset no longer exists.", { assetId });
      const current = { id: snapshot.id, ...snapshot.data() };
      const eventSnapshot = await transaction.get(movementRef(eventId));
      if (eventSnapshot.exists) {
        result = { replayed: true, asset: current, movement: { id: eventSnapshot.id, ...eventSnapshot.data() } };
        return;
      }

      const changesQuantity = hasOwn(requestedChanges, "quantityExpected") || hasOwn(requestedChanges, "quantityPresent");
      if (changesQuantity && cleanText(current.trackingMode, 40).toLowerCase() !== "quantity") {
        throw new InventoryAuthorityError("invalid_request", "Quantity fields can only be edited for quantity-tracked tools.", { assetId, trackingMode: current.trackingMode || "individual" });
      }
      if (changesQuantity) {
        const currentExpected = nonNegativeToolNumber(current.quantityExpected ?? 0, "quantityExpected", { integer: true });
        const currentPresent = nonNegativeToolNumber(current.quantityPresent ?? currentExpected, "quantityPresent", { integer: true });
        const nextExpected = hasOwn(requestedChanges, "quantityExpected") ? requestedChanges.quantityExpected : currentExpected;
        const nextPresent = hasOwn(requestedChanges, "quantityPresent") ? requestedChanges.quantityPresent : currentPresent;
        if (nextPresent > nextExpected) {
          throw new InventoryAuthorityError("invalid_request", "Present quantity cannot exceed expected quantity.", { assetId, quantityExpected: nextExpected, quantityPresent: nextPresent });
        }
      }

      const now = new Date().toISOString();
      const updates = {
        ...requestedChanges,
        updatedAt: now,
        updatedById: actor.uid,
        updatedByName: actor.name,
      };
      const next = { ...current, ...updates };
      const event = {
        ...movement({ id: eventId, itemKind: "tool_asset", itemId: assetId, itemName: current.assetCode || assetId, quantity: 0, type: "tool_asset_details_updated", reason: "Tool asset details updated", now, actor }),
        changedFields: suppliedFields,
        previousDetails: Object.fromEntries(suppliedFields.map((field) => [field, current[field] ?? null])),
        resultingDetails: Object.fromEntries(suppliedFields.map((field) => [field, next[field] ?? null])),
      };
      transaction.set(ref, updates, { merge: true });
      createMovement(transaction, event);
      result = { replayed: false, asset: next, movement: event };
    });
    return { success: true, version: INVENTORY_API_VERSION, ...result };
  }

  async function moveToolAsset(data, actor) {
    const stable = requestId(data.requestId);
    const assetId = requiredText(data.assetId, "assetId", "Tool asset id", 180);
    const destinationLocationId = requiredText(data.destinationLocationId, "destinationLocationId", "Destination location", 160);
    const reason = requiredText(data.reason, "reason", "Movement reason", 800);
    const destination = await assertLocation(destinationLocationId, await inventoryLocations(db), "destinationLocationId");
    const eventId = deterministicId("IM", `${stable}:tool:${assetId}`);
    let result;
    await db.runTransaction(async (transaction) => {
      const eventSnapshot = await transaction.get(movementRef(eventId));
      if (eventSnapshot.exists) { result = { replayed: true, movement: { id: eventSnapshot.id, ...eventSnapshot.data() } }; return; }
      const ref = db.collection("vanToolAssets").doc(assetId);
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) throw new InventoryAuthorityError("item_not_found", "The tool asset no longer exists.", { assetId });
      const current = { id: snapshot.id, ...snapshot.data() };
      if (cleanText(current.trackingMode, 40).toLowerCase() === "quantity") {
        throw new InventoryAuthorityError("invalid_request", "Quantity-tracked tools must be adjusted through their quantity workflow.", { assetId, trackingMode: current.trackingMode });
      }
      const currentStatus = cleanText(current.operationalStatus, 80).toLowerCase();
      if (BLOCKED_TOOL_MOVE_STATUSES.includes(currentStatus)) {
        throw new InventoryAuthorityError("invalid_tool_state", "This tool status requires its dedicated lifecycle workflow before it can move.", { assetId, operationalStatus: current.operationalStatus });
      }
      const sourceLocationId = normalizeToolLocation(current);
      if (sourceLocationId === destinationLocationId) {
        throw new InventoryAuthorityError("invalid_request", "The tool is already assigned to the selected destination.", { assetId, destinationLocationId });
      }
      const now = new Date().toISOString();
      const locationType = destination.type === "warehouse" ? "warehouse" : destination.type === "office" ? "office" : "van";
      const event = movement({ id: eventId, itemKind: "tool_asset", itemId: assetId, itemName: current.assetCode || assetId, quantity: sourceLocationId === destinationLocationId ? 0 : 1, type: "tool_transfer", sourceLocationId, destinationLocationId, reason, now, actor });
      const history = Array.isArray(current.lifecycleHistory) ? current.lifecycleHistory : [];
      const next = {
        ...current, ...(destination.type === "van" ? { vanId: destination.id } : {}),
        locationType, locationId: destination.id, assigned: true, present: true,
        operationalStatus: destination.type === "van" ? "Disponible" : "En depósito",
        updatedAt: now,
        lifecycleHistory: sourceLocationId === destinationLocationId ? history : [...history, { id: deterministicId("TL", `${stable}:${assetId}`), action: "transferred", occurredAt: now, performedByUserId: actor.uid, performedByName: actor.name, fromLocationId: sourceLocationId, toLocationId: destination.id, reason: event.reason }],
      };
      transaction.set(ref, next, { merge: true });
      createMovement(transaction, event);
      result = { replayed: false, asset: next, movement: event };
    });
    return { success: true, version: INVENTORY_API_VERSION, ...result };
  }

  async function issueToWorkOrder(data, actor) {
    const stable = requestId(data.requestId);
    const itemKind = normalizeItemKind(data.itemKind);
    const itemId = requiredText(data.itemId, "itemId", "Item id", 180);
    const locationId = requiredText(data.locationId, "locationId", "Inventory location", 160);
    const workOrderId = requiredText(data.workOrderId, "workOrderId", "Work Order", 180);
    const quantity = quantityForKind(data.quantity, "material", { positive: true, field: "quantity" });
    await assertLocation(locationId, await inventoryLocations(db), "locationId");
    const rollId = requestedRollId(data.rollId);
    const eventId = deterministicId("IM", `${stable}:work-order-issue`);
    let result;
    await db.runTransaction(async (transaction) => {
      const eventSnapshot = await transaction.get(movementRef(eventId));
      if (eventSnapshot.exists) {
        const previous = eventSnapshot.data();
        if (previous.itemId !== itemId || previous.itemKind !== itemKind || previous.sourceLocationId !== locationId ||
            previous.workOrderId !== workOrderId || previous.rollId !== rollId || previous.quantity !== quantity || previous.performedById !== actor.uid ||
            (cleanText(data.reason, 800) && previous.reason !== cleanText(data.reason, 800))) throw new InventoryAuthorityError("idempotency_conflict", "This issue request was already used with different details.");
        result = { replayed: true, movement: { id: eventSnapshot.id, ...previous } };
        return;
      }
      const workOrderSnapshot = await transaction.get(db.collection("workOrders").doc(workOrderId));
      if (!workOrderSnapshot.exists) throw new InventoryAuthorityError("work_order_not_found", "The selected Work Order does not exist.", { workOrderId });
      const [record] = await readStockRecords(transaction, [{ itemKind, itemId }]);
      quantityForKind(quantity, quantityKind(record), { field: "quantity" });
      const balances = { ...record.balances };
      const source = normalizeBalance(balances[locationId] || {});
      if (availableStock(source) < quantity) throw new InventoryAuthorityError("insufficient_stock", `${record.catalog.name} does not have enough available stock at the selected location.`, { available: availableStock(source), quantity });
      balances[locationId] = { ...source, onHand: roundQuantity(source.onHand - quantity) };
      const now = new Date().toISOString();
      const rollPatch = rollMutation(record, "issue", { locationId, quantity, rollId });
      const rollInfo = rollId ? {
        rollId,
        rollCapacity: record.stock.rolls.find(r => r.id === rollId).capacity,
        rollRemaining: rollPatch.rolls.find(r => r.id === rollId)?.remaining ?? 0,
      } : {};
      const event = movement({ id: eventId, itemKind, itemId, itemName: record.catalog.name, ...rollInfo, quantity, type: "issue_to_work_order", sourceLocationId: locationId, workOrderId, reason: cleanText(data.reason, 800) || "Issued to Work Order", now, actor });
      const valuation = await planPhysicalValuation({ db, tx: transaction, stock: record.stock, movement: event, beforeOnHand: source.onHand, inventoryUse: inventoryUse(record) });
      writeValuations(transaction, valuation);
      writeStockRecord(transaction, record, balances, actor, now, rollPatch);
      createMovement(transaction, event);
      result = { replayed: false, movement: event };
    });
    return { success: true, version: INVENTORY_API_VERSION, ...result };
  }

  const incidents = require("./inventoryIncidents").createInventoryIncidents({
    db, enabled: commercialEnabled, roles: INVENTORY_ROLES, ErrorType: InventoryAuthorityError, apiVersion: INVENTORY_API_VERSION,
    readStockRecords, writeStockRecord, inventoryUse, quantityKind, rollMutation, movement, movementRef, normalizeBalance,
  });
  async function execute({ action, data = {}, actor }) {
    if (action === "record_inventory_incident") return incidents.record(data, actor);
    if (action === "lookup_inventory_reference") return incidents.lookup(data, actor);
    if (action === "get_snapshot") return getSnapshot();
    if (action === "set_stock_level") return setStockLevel(data, actor);
    if (action === "set_location_policy") return setLocationPolicy(data, actor);
    if (action === "update_location_inventory_state") return updateLocationInventoryState(data, actor);
    if (action === "allocate_legacy_product_stock") return allocateLegacyProductStock(data, actor);
    if (action === "create_transfer") return createTransfer(data, actor);
    if (action === "pickup_transfer") return pickupTransfer(data, actor);
    if (action === "receive_transfer") return receiveTransfer(data, actor);
    if (action === "cancel_transfer") return cancelTransfer(data, actor);
    if (action === "add_tool_to_van") return addToolToVan(data, actor);
    if (action === "update_tool_asset_details") return updateToolAssetDetails(data, actor);
    if (action === "move_tool_asset") return moveToolAsset(data, actor);
    if (action === "issue_to_work_order") return issueToWorkOrder(data, actor);
    throw new InventoryAuthorityError("invalid_request", "Unsupported Inventory Authority action.", { action: cleanText(action, 120) });
  }
  async function handle(request) {
    if (request.method === "OPTIONS") return { status: 204, body: null };
    if (request.method !== "POST") return { status: 405, body: { success: false, error: { code: "method_not_allowed", message: "POST is required.", details: {} } } };
    try {
      const actor = await authenticate(request);
      return { status: 200, body: await execute({ action: cleanText(request.body?.action, 120), data: request.body?.data || {}, actor }) };
    } catch (error) { return apiError(error); }
  }
  return { version: INVENTORY_API_VERSION, authenticate, execute, handle, getSnapshot, setStockLevel, setLocationPolicy, updateLocationInventoryState, allocateLegacyProductStock, createTransfer, pickupTransfer, receiveTransfer, cancelTransfer, addToolToVan, updateToolAssetDetails, moveToolAsset, issueToWorkOrder };
}

let defaultApi;
function getDefaultApi() {
  if (!defaultApi) defaultApi = createInventoryApi({ db: getFirestore(), verifyIdToken: (token) => getAuth().verifyIdToken(token) });
  return defaultApi;
}
exports.inventoryAuthority = onRequest({ region: "us-central1", memory: "256MiB", timeoutSeconds: 60 }, async (request, response) => {
  response.set("Access-Control-Allow-Origin", "*");
  response.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  response.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  const result = await getDefaultApi().handle(request);
  if (result.status === 204) { response.status(204).send(""); return; }
  response.status(result.status).json(result.body);
});

module.exports.INVENTORY_API_VERSION = INVENTORY_API_VERSION;
module.exports.INVENTORY_ROLES = INVENTORY_ROLES;
module.exports.FIXED_LOCATIONS = FIXED_LOCATIONS;
module.exports.WAREHOUSE_LOCATION_ID = WAREHOUSE_LOCATION_ID;
module.exports.OFFICE_LOCATION_ID = OFFICE_LOCATION_ID;
module.exports.LEGACY_UNASSIGNED_LOCATION_ID = LEGACY_UNASSIGNED_LOCATION_ID;
module.exports.InventoryAuthorityError = InventoryAuthorityError;
module.exports.availableStock = availableStock;
module.exports.buildReplenishment = buildReplenishment;
module.exports.createInventoryApi = createInventoryApi;
module.exports.materialBalanceMap = materialBalanceMap;
module.exports.normalizeBalance = normalizeBalance;
module.exports.normalizedTransferLines = normalizedTransferLines;
module.exports.productBalanceMap = productBalanceMap;

module.exports.stockRecordAccess = stockRecordAccess;
