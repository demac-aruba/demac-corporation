const test = require("node:test");
const assert = require("node:assert/strict");

const {
  COMMERCIAL_SALES_ERROR_CODES,
  RESERVATION_POLICY_ID,
  createCommercialSalesAuthority,
} = require("./commercialSalesAuthority");

class FakeSnapshot {
  constructor(id, value) {
    this.id = id;
    this.value = value;
    this.exists = value !== undefined;
  }
  data() { return this.value; }
}

class FakeDoc {
  constructor(db, collectionName, id) {
    this.db = db;
    this.collectionName = collectionName;
    this.id = id;
  }
  async get() { return new FakeSnapshot(this.id, this.db.map(this.collectionName).get(this.id)); }
}

class FakeCollection {
  constructor(db, name) {
    this.db = db;
    this.name = name;
  }
  doc(id) { return new FakeDoc(this.db, this.name, id); }
}

class FakeTransaction {
  constructor(db) {
    this.db = db;
    this.writes = [];
  }
  async get(ref) { return new FakeSnapshot(ref.id, this.db.map(ref.collectionName).get(ref.id)); }
  set(ref, value, options = {}) { this.writes.push({ ref, value, options }); }
  commit() {
    for (const { ref, value, options } of this.writes) {
      const current = this.db.map(ref.collectionName).get(ref.id);
      const next = options.merge && current ? { ...current, ...structuredClone(value) } : structuredClone(value);
      this.db.map(ref.collectionName).set(ref.id, next);
    }
  }
}

class FakeDb {
  constructor(seed = {}) {
    this.collections = new Map();
    for (const [collectionName, items] of Object.entries(seed)) {
      const map = new Map();
      for (const item of items || []) {
        const { id, ...value } = item;
        map.set(id, structuredClone(value));
      }
      this.collections.set(collectionName, map);
    }
  }
  map(name) {
    if (!this.collections.has(name)) this.collections.set(name, new Map());
    return this.collections.get(name);
  }
  collection(name) { return new FakeCollection(this, name); }
  async runTransaction(callback) {
    const transaction = new FakeTransaction(this);
    const result = await callback(transaction);
    transaction.commit();
    return result;
  }
  read(collectionName, id) { return this.map(collectionName).get(id); }
}

function balance(onHand, reserved = 0) {
  return { onHand, reserved, minimum: 0, target: 0 };
}

function seed({
  policy = true,
  warehouse = balance(5, 1),
  office = balance(2, 0),
  aggregateOnly = false,
  verifiedAt = "2026-08-17T12:00:00.000Z",
} = {}) {
  const stock = {
    id: "p12",
    productId: "p12",
    active: true,
    verifiedAt,
    // Deliberately stale. Location balances are the only source of truth.
    onHand: 999,
    reserved: 998,
  };
  if (!aggregateOnly) stock.balances = { "WH-MAIN": warehouse, "OFFICE-MAIN": office, "VAN-1": balance(3, 0) };
  return {
    businessSettings: policy ? [{ id: RESERVATION_POLICY_ID, active: true, mode: "manual_release", version: 1 }] : [],
    services: [{
      id: "p12", itemType: "Producto", name: "Adina Optima 12,000 BTU",
      category: "Aire acondicionado", sku: "AD-12", basePrice: 699, active: true,
    }],
    clients: [{ id: "c1", name: "Maria", active: true }],
    commercialProductStock: [stock],
    vans: [
      { id: "VAN-1", name: "Van 1", active: true },
      { id: "VAN-OFF", name: "Van Off", active: false },
    ],
  };
}

function authority(db, transaction) {
  return createCommercialSalesAuthority({
    db, transaction,
    clock: () => new Date("2026-08-17T12:30:00.000Z"),
    serverTimestamp: () => "SERVER_TS",
  });
}

const actor = { source: "demac-customer-agent", id: "agent", name: "DEMAC Customer Agent" };
const invoiceActor = { source: "native-commercial-invoice", id: "office" };
const invoiceWrite = (db, work) => db.runTransaction(tx => work(authority(db, tx)));
const context = { conversationId: "conv-1", inboundMessageId: "msg-1" };

function reservationArgs(overrides = {}) {
  return {
    productId: "p12",
    customerId: "c1",
    sourceLocationId: "WH-MAIN",
    quantity: 1,
    idempotencyKey: "stable-message",
    actor,
    context,
    ...overrides,
  };
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

test("reservation requires policy and a real source location", async () => {
  const missingSource = new FakeDb(seed());
  await expectCode(
    authority(missingSource).createReservation(reservationArgs({ sourceLocationId: "" })),
    COMMERCIAL_SALES_ERROR_CODES.INVALID_REQUEST,
  );

  const withoutPolicy = new FakeDb(seed({ policy: false }));
  await expectCode(authority(withoutPolicy).createReservation(reservationArgs()), COMMERCIAL_SALES_ERROR_CODES.RESERVATION_POLICY_NOT_CONFIGURED);
  assert.equal(withoutPolicy.map("inventoryMovements").size, 0);

  const inactiveVan = new FakeDb(seed());
  await expectCode(authority(inactiveVan).createReservation(reservationArgs({ sourceLocationId: "VAN-OFF" })), COMMERCIAL_SALES_ERROR_CODES.INVALID_SOURCE_LOCATION);
  assert.equal(inactiveVan.map("commercialProductReservations").size, 0);
});

test("only the authenticated invoice transaction defaults to manual release when no policy exists", async () => {
  const db = new FakeDb(seed({ policy: false }));
  const args = reservationArgs({ actor: invoiceActor, idempotencyKey: "invoice-stock-1" });
  const reserve = () => invoiceWrite(db, sales => sales.createReservation(args));
  const { reservationId, reservation } = await reserve();
  assert.equal(reservation.policyMode, "manual_release");
  assert.equal(reservation.policyOrigin, "native-invoice-default");
  assert.equal((await reserve()).replayed, true);
  assert.equal(db.map("businessSettings").size, 0);
  assert.equal(db.map("commercialProductReservations").size, 0);
  assert.equal(db.map("commercialProductReservationIdempotency").size, 0);
  assert.equal(db.map("inventoryMovements").size, 1);
  assert.equal(db.read("commercialProductStock", "p12").balances["WH-MAIN"].reserved, 2);

  const invalid = COMMERCIAL_SALES_ERROR_CODES.INVALID_REQUEST;
  await expectCode(authority(db).createReservation(args), invalid);
  await expectCode(invoiceWrite(db, sales => sales.createReservation(reservationArgs())), invalid);
  await expectCode(invoiceWrite(db, sales => sales.createReservation({ ...args, actor: { source: invoiceActor.source } })), invalid);
  await expectCode(authority(db).createReservation(reservationArgs({ idempotencyKey: args.idempotencyKey })),
    COMMERCIAL_SALES_ERROR_CODES.RESERVATION_POLICY_NOT_CONFIGURED);
  const agent = authority(db);
  const hidden = COMMERCIAL_SALES_ERROR_CODES.RESERVATION_NOT_FOUND;
  await expectCode(agent.getReservation(reservationId), hidden);
  await expectCode(agent.releaseReservation({ reservationId, actor }), hidden);
  await expectCode(agent.commitReservation({ reservationId, actor, saleId: "other" }), hidden);
  assert.equal(db.map("inventoryMovements").size, 1);
  const release = await invoiceWrite(db, sales => sales.releaseReservation({ reservationId, actor: invoiceActor }));
  assert.equal(release.reservation.status, "released");
  assert.equal(db.read("commercialProductStock", "p12").balances["WH-MAIN"].reserved, 1);
});

test("invoice default never overrides an existing disabled, incomplete or unsupported policy", async () => {
  for (const policy of [{ active: false, mode: "manual_release" }, {}, { active: true, mode: "auto_release" }]) {
    const db = new FakeDb(seed());
    db.map("businessSettings").set(RESERVATION_POLICY_ID, policy);
    await expectCode(invoiceWrite(db, sales => sales.createReservation(reservationArgs({ actor: invoiceActor }))),
      COMMERCIAL_SALES_ERROR_CODES.RESERVATION_POLICY_NOT_CONFIGURED);
    assert.equal(db.map("inventoryMovements").size, 0);
    assert.deepEqual(db.read("businessSettings", RESERVATION_POLICY_ID), policy);
  }
});

test("enabling the agent policy later cannot expose or consume an invoice hold", async () => {
  const db = new FakeDb(seed({ policy: false }));
  const { reservationId } = await invoiceWrite(db, sales => sales.createReservation(
    reservationArgs({ actor: invoiceActor, idempotencyKey: "invoice-stock-2" })));
  db.map("businessSettings").set(RESERVATION_POLICY_ID, { active: true, mode: "manual_release", version: 5 });
  const sales = authority(db);
  const own = await sales.createReservation(reservationArgs());
  assert.equal(own.reservation.policyVersion, 5);
  await expectCode(sales.releaseReservation({ reservationId, actor }), COMMERCIAL_SALES_ERROR_CODES.RESERVATION_NOT_FOUND);
  await expectCode(sales.commitReservation({ reservationId, actor, saleId: "other" }), COMMERCIAL_SALES_ERROR_CODES.RESERVATION_NOT_FOUND);
  await expectCode(invoiceWrite(db, writer => writer.releaseReservation({ reservationId, actor })), COMMERCIAL_SALES_ERROR_CODES.INVALID_REQUEST);
  await sales.releaseReservation({ reservationId: own.reservationId, actor });
  const delivery = await invoiceWrite(db, writer => writer.commitReservation({ reservationId, actor: invoiceActor, saleId: "INV-1" }));
  assert.equal(delivery.reservation.status, "committed");
  assert.equal(db.read("commercialProductStock", "p12").balances["WH-MAIN"].onHand, 4);
  assert.equal(db.read("commercialProductStock", "p12").balances["WH-MAIN"].reserved, 1);
});

test("aggregate-only legacy stock fails closed until location balances exist", async () => {
  const db = new FakeDb(seed({ aggregateOnly: true }));
  await expectCode(authority(db).createReservation(reservationArgs()), COMMERCIAL_SALES_ERROR_CODES.PRODUCT_STOCK_LOCATION_BALANCES_REQUIRED);
  assert.equal(db.read("commercialProductStock", "p12").reserved, 998);
  assert.equal(db.map("inventoryMovements").size, 0);
});

test("reservation refuses unverified stock and source-specific shortages", async () => {
  const unverified = new FakeDb(seed({ verifiedAt: "" }));
  await expectCode(authority(unverified).createReservation(reservationArgs()), COMMERCIAL_SALES_ERROR_CODES.PRODUCT_STOCK_NOT_VERIFIED);

  const shortage = new FakeDb(seed({ warehouse: balance(2, 1), office: balance(100, 0) }));
  await expectCode(authority(shortage).createReservation(reservationArgs({ quantity: 2 })), COMMERCIAL_SALES_ERROR_CODES.INSUFFICIENT_STOCK);
  assert.equal(shortage.read("commercialProductStock", "p12").balances["OFFICE-MAIN"].onHand, 100);
});

test("reservation updates the exact location and writes deterministic linked movement", async () => {
  const db = new FakeDb(seed());
  const result = await authority(db).createReservation(reservationArgs({ quantity: 2 }));
  const stock = db.read("commercialProductStock", "p12");
  const movement = db.read("inventoryMovements", result.movement.id);

  assert.equal(result.success, true);
  assert.equal(result.replayed, false);
  assert.match(result.reservationId, /^RSV-[A-F0-9]{24}$/);
  assert.equal(result.reservation.sourceLocationId, "WH-MAIN");
  assert.equal(stock.balances["WH-MAIN"].reserved, 3);
  assert.equal(stock.balances["OFFICE-MAIN"].reserved, 0);
  assert.equal(stock.onHand, 10);
  assert.equal(stock.reserved, 3);
  assert.equal(result.stock.available, 2);
  assert.equal(result.stock.aggregateAvailable, 7);
  assert.equal(movement.id, result.reservation.inventoryMovementId);
  assert.equal(movement.type, "commercial_reservation_reserved");
  assert.equal(movement.reservationId, result.reservationId);
  assert.equal(movement.customerId, "c1");
  assert.equal(movement.sourceLocationId, "WH-MAIN");
});

test('reservation snapshots preserve unpriced products and explicit zero', async () => {
  for (const value of [null,undefined,'',' ',0,125]) {
    const db = new FakeDb(seed());
    const product = db.map('services').get('p12');
    if(value === undefined) delete product.basePrice; else product.basePrice = value;
    const result = await authority(db).createReservation(reservationArgs({ quantity: 1 }));
    assert.equal(result.reservation.product.basePrice, typeof value === 'number' ? value : null);
  }
});

test("an active canonical Van can be the exact reservation source", async () => {
  const db = new FakeDb(seed());
  const result = await authority(db).createReservation(reservationArgs({ sourceLocationId: "VAN-1" }));
  assert.equal(result.reservation.sourceLocationName, "Van 1");
  assert.equal(db.read("commercialProductStock", "p12").balances["VAN-1"].reserved, 1);
});

test("idempotency replays once and its fingerprint includes sourceLocationId", async () => {
  const db = new FakeDb(seed());
  const sales = authority(db);
  const first = await sales.createReservation(reservationArgs());
  const replay = await sales.createReservation(reservationArgs());
  assert.equal(replay.replayed, true);
  assert.equal(replay.reservationId, first.reservationId);
  assert.equal(db.read("commercialProductStock", "p12").balances["WH-MAIN"].reserved, 2);
  assert.equal(db.map("inventoryMovements").size, 1);

  await expectCode(sales.createReservation(reservationArgs({ sourceLocationId: "OFFICE-MAIN" })), COMMERCIAL_SALES_ERROR_CODES.IDEMPOTENCY_CONFLICT);
});

test("release restores the exact location once and is replay-safe", async () => {
  const db = new FakeDb(seed());
  const sales = authority(db);
  const created = await sales.createReservation(reservationArgs({ quantity: 2, idempotencyKey: "release-me" }));
  const released = await sales.releaseReservation({ reservationId: created.reservationId, actor, reason: "Customer cancelled" });
  assert.equal(released.replayed, false);
  assert.equal(released.reservation.status, "released");
  assert.equal(db.read("commercialProductStock", "p12").balances["WH-MAIN"].reserved, 1);
  assert.equal(released.movement.sourceLocationId, "WH-MAIN");
  assert.equal(released.movement.reservationId, created.reservationId);
  assert.equal(db.map("inventoryMovements").size, 2);

  const replay = await sales.releaseReservation({ reservationId: created.reservationId, actor, reason: "Repeated" });
  assert.equal(replay.replayed, true);
  assert.equal(db.read("commercialProductStock", "p12").balances["WH-MAIN"].reserved, 1);
  assert.equal(db.map("inventoryMovements").size, 2);
});

test("release cannot borrow a reservation from another location", async () => {
  const db = new FakeDb(seed());
  const sales = authority(db);
  const created = await sales.createReservation(reservationArgs({ idempotencyKey: "location-mismatch" }));
  const stock = db.read("commercialProductStock", "p12");
  stock.balances["WH-MAIN"].reserved = 0;
  stock.balances["OFFICE-MAIN"].reserved = 2;
  await expectCode(sales.releaseReservation({ reservationId: created.reservationId, actor }), COMMERCIAL_SALES_ERROR_CODES.STOCK_RESERVATION_MISMATCH);
});

test("commit consumes exact reserved stock once and binds it to one canonical sale", async () => {
  const db = new FakeDb(seed());
  const sales = authority(db);
  const created = await sales.createReservation(reservationArgs({ quantity: 2, idempotencyKey: "commit-me" }));
  const committed = await sales.commitReservation({ reservationId: created.reservationId, saleId: "SALE-100", actor });
  const stock = db.read("commercialProductStock", "p12");

  assert.equal(committed.replayed, false);
  assert.equal(committed.reservation.status, "committed");
  assert.equal(committed.reservation.committedSaleId, "SALE-100");
  assert.equal(stock.balances["WH-MAIN"].onHand, 3);
  assert.equal(stock.balances["WH-MAIN"].reserved, 1);
  assert.equal(stock.onHand, 8);
  assert.equal(stock.reserved, 1);
  assert.equal(committed.movement.saleId, "SALE-100");
  assert.equal(committed.movement.customerId, "c1");
  assert.equal(db.map("inventoryMovements").size, 2);

  const replay = await sales.commitReservation({ reservationId: created.reservationId, saleId: "SALE-100", actor });
  assert.equal(replay.replayed, true);
  assert.equal(db.read("commercialProductStock", "p12").balances["WH-MAIN"].onHand, 3);
  assert.equal(db.map("inventoryMovements").size, 2);

  await expectCode(sales.commitReservation({ reservationId: created.reservationId, saleId: "SALE-OTHER", actor }), COMMERCIAL_SALES_ERROR_CODES.SALE_COMMIT_CONFLICT);
});

test("measured sellable material creates replacement evidence only on physical invoice delivery", async () => {
  const data = seed();
  data.services[0].inventoryUse = "material";
  data.services[0].inventoryUnit = "m";
  data["commercialWorkspaces/DEMAC/stockReplacementCosts"] = [{ id: "product-p12", bucket: "materials", unitCostCents: 247 }];
  const db = new FakeDb(data);
  const sales = authority(db);
  const args = reservationArgs({ quantity: 1.25 });
  const reserve = await sales.createReservation(args);
  const events = db.map("commercialWorkspaces/DEMAC/stockReplenishmentEvents");
  assert.equal(events.size, 0);
  const commit = { reservationId: reserve.reservationId, saleId: "INV-21", actor };
  await sales.commitReservation(commit);
  await sales.commitReservation(commit);
  const [event] = [...events.values()];
  assert.deepEqual([events.size, event.amountCents, event.saleId, event.bucket], [1, 309, "INV-21", "materials"]);
  assert.equal(db.read("commercialProductStock", "p12").balances["WH-MAIN"].onHand, 3.75);
  const second = await sales.createReservation(reservationArgs({ quantity: 0.125, idempotencyKey: "cancel-material" }));
  await sales.releaseReservation({ reservationId: second.reservationId, actor });
  assert.equal(events.size, 1);
  const equipment = new FakeDb(seed());
  await expectCode(authority(equipment).createReservation({ ...args, inventoryUse: "material" }), COMMERCIAL_SALES_ERROR_CODES.INVALID_REQUEST);
});

test("invoice delivery from a previously valued van links its physical cost without adding a second funding need", async () => {
  const { createHash } = require("node:crypto");
  const data = seed();
  const locationId = "VAN-1";
  const traceId = createHash("sha256").update(JSON.stringify(["product", "p12", locationId])).digest("hex");
  data["commercialWorkspaces/DEMAC/stockLocationCoverage"] = [{ id: traceId, millis: 3000, bucket: "equipment", amountCents: 120000 }];
  const db = new FakeDb(data);
  const sales = authority(db);
  const reserved = await sales.createReservation(reservationArgs({ sourceLocationId: locationId }));
  const committed = await sales.commitReservation({ reservationId: reserved.reservationId, saleId: "INV-FROM-VAN", actor });
  const event = db.read("commercialWorkspaces/DEMAC/stockReplenishmentEvents", committed.movement.id);
  assert.deepEqual([event.saleId, event.matchedPhysicalCents, event.amountCents], ["INV-FROM-VAN", 40000, 0]);
  assert.equal(db.read("commercialWorkspaces/DEMAC/stockLocationCoverage", traceId).amountCents, 80000);
});

function vanCableStock(loose = 0) {
  const data = seed({ warehouse: balance(0), office: balance(0) });
  Object.assign(data.services[0], { name: "Cable de señal", basePrice: 10, inventoryUse: "material", inventoryUnit: "m" });
  const locationId = "VAN-1";
  const stock = data.commercialProductStock[0];
  stock.inventoryUse = "material";
  stock.balances[locationId] = balance(150 + loose);
  stock.rolls = [
    { id: "ROLL-50", locationId, capacity: 50, remaining: 50 },
    { id: "ROLL-100", locationId, capacity: 100, remaining: 100 },
  ];
  const traceId = require("node:crypto").createHash("sha256")
    .update(JSON.stringify(["product", "p12", locationId])).digest("hex");
  data["commercialWorkspaces/DEMAC/stockLocationCoverage"] = [{
    id: traceId, millis: loose * 1000, bucket: "materials", amountCents: loose * 300,
  }];
  // An opening count with a documented per-metre cost. Only the loose stock
  // went through the older pooled dispatch calculation.
  data["commercialWorkspaces/DEMAC/stockReplacementCosts"] = [
    { id:"product-p12", bucket:"materials", unitCostCents:300, unit:"m" },
  ];
  const db = new FakeDb(data);
  const sales = authority(db);
  const reserve = (overrides = {}) => sales.createReservation(reservationArgs({
    sourceLocationId: locationId, quantity: 10, rollId: "ROLL-50", ...overrides,
  }));
  return { db, sales, reserve, readStock: () => db.read("commercialProductStock", "p12") };
}

test("roll-backed delivery uses the chosen roll, at the selected van, once per sale", async () => {
  const { db, sales, reserve, readStock } = vanCableStock();
  const first = await reserve();
  assert.equal(first.reservation.rollId, "ROLL-50");
  assert.equal(first.reservation.product.inventoryUnit, "m");
  assert.equal(first.movement.rollId, "ROLL-50");
  assert.equal(readStock().rolls[0].reservationId, first.reservationId);
  assert.equal(readStock().rolls[0].remaining, 50);
  assert.equal(readStock().balances["VAN-1"].reserved, 10);
  assert.equal((await reserve()).replayed, true);
  await expectCode(reserve({ rollId: "ROLL-100" }), COMMERCIAL_SALES_ERROR_CODES.IDEMPOTENCY_CONFLICT);
  const commit = { reservationId: first.reservationId, saleId: "INV-CABLE", actor };
  const result = await sales.commitReservation(commit);
  assert.equal(result.movement.quantity, 10);
  assert.equal(result.movement.rollId, "ROLL-50");
  assert.equal(result.movement.rollRemaining, 40);
  assert.equal(result.movement.unit, "m");
  assert.equal(result.movement.customerId, "c1");
  assert.equal(result.movement.saleId, "INV-CABLE");
  assert.equal(result.reservation.quantity * result.reservation.product.basePrice, 100);
  assert.equal((await sales.commitReservation(commit)).replayed, true);
  assert.equal(db.map("inventoryMovements").size, 2);
  assert.deepEqual(readStock().rolls.map(r => r.remaining), [40, 100]);
  assert.equal(readStock().balances["VAN-1"].onHand, 140);
  assert.equal(readStock().reserved, 0);
  const event = db.read("commercialWorkspaces/DEMAC/stockReplenishmentEvents", result.movement.id);
  assert.deepEqual([event.amountCents, event.matchedPhysicalCents], [3000, 3000]);
  assert.equal(event.rollId, "ROLL-50");
  assert.equal(event.rollRemaining, 40);
  const cut = await reserve({ idempotencyKey: "third", quantity: 0.125 });
  const partial = await sales.commitReservation({ reservationId: cut.reservationId, saleId: "INV-PART", actor });
  assert.equal(partial.movement.rollRemaining, 39.875);
  const rest = await reserve({ idempotencyKey: "finish", quantity: 39.875 });
  const final = await sales.commitReservation({ reservationId: rest.reservationId, saleId: "INV-LAST", actor });
  assert.equal(final.movement.rollRemaining, 0);
  assert.equal(readStock().rolls.length, 1);
  assert.equal(readStock().rolls[0].id, "ROLL-100");
  assert.equal(readStock().balances["VAN-1"].onHand, 100);
  const events = [...db.map("commercialWorkspaces/DEMAC/stockReplenishmentEvents").values()];
  assert.equal(events.reduce((sum, entry) => sum + entry.amountCents, 0), 15000);
});

test("specific roll cannot be overdrawn, cut in another location or spent as loose stock", async () => {
  const { db, sales, reserve, readStock } = vanCableStock(2);
  const before = structuredClone(readStock());
  await expectCode(reserve({ quantity: 50.001 }), COMMERCIAL_SALES_ERROR_CODES.INSUFFICIENT_STOCK);
  await expectCode(reserve({ rollId: "ROLL-MISSING" }), COMMERCIAL_SALES_ERROR_CODES.INVALID_REQUEST);
  await expectCode(reserve({ rollId: undefined, quantity: 2.001 }), COMMERCIAL_SALES_ERROR_CODES.INSUFFICIENT_STOCK);
  await expectCode(reserve({ rollId: ["ROLL-50"] }), COMMERCIAL_SALES_ERROR_CODES.INVALID_REQUEST);
  await expectCode(reserve({ customerId: "unknown" }), COMMERCIAL_SALES_ERROR_CODES.CUSTOMER_NOT_FOUND);
  assert.deepEqual(readStock(), before);
  assert.equal(db.map("inventoryMovements").size, 0);
  readStock().balances["WH-MAIN"] = balance(100);
  await expectCode(reserve({ sourceLocationId: "WH-MAIN" }), COMMERCIAL_SALES_ERROR_CODES.INVALID_REQUEST);
  const locked = await reserve();
  await expectCode(reserve({ idempotencyKey: "second", quantity: 1 }), COMMERCIAL_SALES_ERROR_CODES.INSUFFICIENT_STOCK);
  const loose = await reserve({ rollId: undefined, quantity: 2, idempotencyKey: "loose" });
  await sales.commitReservation({ reservationId: loose.reservationId, saleId: "INV-LOOSE", actor });
  assert.equal(readStock().balances["VAN-1"].onHand, 150);
  assert.equal(readStock().rolls[0].remaining, 50);
  const released = await sales.releaseReservation({ reservationId: locked.reservationId, actor });
  assert.equal(released.movement.rollId, "ROLL-50");
  assert.equal(released.movement.rollRemaining, 50);
  assert.deepEqual(readStock().rolls.map(r => r.remaining), [50, 100]);
  assert.equal(readStock().balances["VAN-1"].reserved, 0);
  await reserve({ idempotencyKey: "after-release", quantity: 50 });
});

test("a changed roll reservation cannot spend a different customer's or loose metres", async () => {
  const { db, sales, reserve, readStock } = vanCableStock(10);
  const { reservationId } = await reserve();
  await reserve({ rollId: undefined, quantity: 10, idempotencyKey: "another-hold" });
  const previous = structuredClone(readStock());
  const stored = db.read("commercialProductReservations", reservationId);
  stored.customerId = "another";
  await expectCode(sales.commitReservation({reservationId, saleId: "INV-WRONG", actor}), COMMERCIAL_SALES_ERROR_CODES.STOCK_RESERVATION_MISMATCH);
  stored.customerId = "c1";
  delete stored.rollId;
  await expectCode(sales.releaseReservation({reservationId, actor}), COMMERCIAL_SALES_ERROR_CODES.STOCK_RESERVATION_MISMATCH);
  assert.deepEqual(readStock(), previous);
  assert.equal(db.map("inventoryMovements").size, 2);
});

test("brackets sold by piece remain whole even when catalogued as materials", async () => {
  const data = seed({warehouse: balance(2)});
  Object.assign(data.services[0], { name: "Bracket", inventoryUse: "material", inventoryUnit: "unidad" });
  const db = new FakeDb(data);
  const sales = authority(db);
  await expectCode(sales.createReservation(reservationArgs({ quantity: 0.5 })), COMMERCIAL_SALES_ERROR_CODES.INVALID_REQUEST);
  await expectCode(sales.createReservation(reservationArgs({ rollId: "ROLL-50" })), COMMERCIAL_SALES_ERROR_CODES.INVALID_REQUEST);
  assert.equal(db.map("inventoryMovements").size, 0);
  const held = await sales.createReservation(reservationArgs());
  await sales.commitReservation({ reservationId: held.reservationId, saleId: "INV-BRACKET", actor });
  assert.equal(db.read("commercialProductStock", "p12").balances["WH-MAIN"].onHand, 1);
});

test("a legacy fractional piece reservation can be released but never delivered as a new sale", async () => {
  const data = seed({ warehouse: balance(2, 0.5) });
  const reservationId = "OLD-PIECE-HOLD";
  data.commercialProductReservations = [{
    id: reservationId, productId: "p12", product: { inventoryUnit: "unidad", inventoryUse: "material" },
    sourceLocationId: "WH-MAIN", customerId: "c1", status: "active", quantity: 0.5,
  }];
  const db = new FakeDb(data);
  const sales = authority(db);
  await expectCode(sales.commitReservation({ reservationId, saleId: "INV-BAD", actor }), COMMERCIAL_SALES_ERROR_CODES.INVALID_REQUEST);
  await sales.releaseReservation({ reservationId, actor });
  assert.deepEqual(db.read("commercialProductStock", "p12").balances["WH-MAIN"], balance(2, 0));
});
