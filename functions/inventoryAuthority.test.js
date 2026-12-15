const test = require("node:test");
const assert = require("node:assert/strict");
const {
  LEGACY_UNASSIGNED_LOCATION_ID,
  OFFICE_LOCATION_ID,
  WAREHOUSE_LOCATION_ID,
  buildReplenishment,
  createInventoryApi,
  materialBalanceMap,
  productBalanceMap,
} = require("./inventoryAuthority");

function makeDb(seed = {}) {
  const stores = new Map();
  for (const [collection, values] of Object.entries(seed)) stores.set(collection, new Map(Object.entries(values)));
  const ensureStore = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  const ref = (collection, id) => ({ collection, id, path: `${collection}/${id}` });
  const snapshot = (reference, sourceStores = stores) => {
    const store = sourceStores.get(reference.collection) || new Map();
    const exists = store.has(reference.id);
    return {
      id: reference.id,
      exists,
      ref: reference,
      data: () => exists ? structuredClone(store.get(reference.id)) : undefined,
    };
  };
  const collectionSnapshot = (name, sourceStores = stores) => ({
    docs: [...(sourceStores.get(name) || new Map()).entries()].map(([id]) => snapshot(ref(name, id), sourceStores)),
  });
  const cloneStores = () => new Map([...stores.entries()].map(([name, values]) => [name, new Map([...values.entries()].map(([id, value]) => [id, structuredClone(value)]))]));

  const db = {
    stores,
    collection(name) {
      return {
        doc(id) {
          const reference = ref(name, id);
          return {
            ...reference,
            async get() { return snapshot(reference); },
            async set(value, options = {}) {
              const store = ensureStore(name);
              store.set(id, options.merge ? { ...(store.get(id) || {}), ...structuredClone(value) } : structuredClone(value));
            },
          };
        },
        async get() { return collectionSnapshot(name); },
        orderBy() {
          return {
            limit() { return { async get() { return collectionSnapshot(name); } }; },
            async get() { return collectionSnapshot(name); },
          };
        },
      };
    },
    async runTransaction(callback) {
      const working = cloneStores();
      const tx = {
        async get(reference) { return snapshot(reference, working); },
        set(reference, value, options = {}) {
          if (!working.has(reference.collection)) working.set(reference.collection, new Map());
          const store = working.get(reference.collection);
          store.set(reference.id, options.merge ? { ...(store.get(reference.id) || {}), ...structuredClone(value) } : structuredClone(value));
        },
        create(reference, value) {
          if (!working.has(reference.collection)) working.set(reference.collection, new Map());
          const store = working.get(reference.collection);
          if (store.has(reference.id)) throw new Error(`already exists: ${reference.path}`);
          store.set(reference.id, structuredClone(value));
        },
      };
      const result = await callback(tx);
      stores.clear();
      for (const [name, values] of working.entries()) stores.set(name, values);
      return result;
    },
  };
  return db;
}

const actor = { uid: "office-1", name: "Office Operator", role: "office" };
function productSeed(onHandWarehouse = 80, onHandOffice = 10) {
  return {
    users: { "office-1": { role: "office", active: true, name: "Office Operator" } },
    vans: {
      "VAN-1": { name: "Van 1", active: true },
      "VAN-2": { name: "Van 2", active: true },
      "VAN-3": { name: "Van 3", active: true },
      "VAN-4": { name: "Van 4", active: true },
    },
    services: {
      "prod-12k": { itemType: "Producto", name: "Adina Optima 12K", sku: "AD-12K", basePrice: 699, active: true },
      "service-1": { itemType: "Servicio", name: "Standard Service", active: true },
    },
    commercialProductStock: {
      "prod-12k": {
        productId: "prod-12k",
        version: 2,
        balances: {
          [WAREHOUSE_LOCATION_ID]: { onHand: onHandWarehouse, reserved: 0, minimum: 5, target: 20 },
          [OFFICE_LOCATION_ID]: { onHand: onHandOffice, reserved: 0, minimum: 3, target: 15 },
        },
      },
    },
    warehouseInventory: {},
    toolCatalog: {},
    vanToolAssets: {},
    inventoryTransfers: {},
    inventoryMovements: {},
    workOrders: { "WO-1": { status: "Confirmada", vanId: "VAN-1" } },
  };
}

function toolSeed(overrides = {}) {
  const seed = productSeed();
  seed.toolCatalog["tool-drill"] = {
    name: "Makita Impact Driver",
    category: "Power Tools",
    trackingMode: overrides.trackingMode || "individual",
    standardCost: 225,
    active: true,
  };
  seed.vanToolAssets["asset-drill-1"] = {
    toolCatalogId: "tool-drill",
    assetCode: "V1-H001-01",
    vanId: "VAN-1",
    locationType: "van",
    locationId: "VAN-1",
    assigned: true,
    trackingMode: "individual",
    quantityExpected: 1,
    quantityPresent: 1,
    condition: "Poco uso",
    operationalStatus: "Disponible",
    purchaseCost: 225,
    present: true,
    notes: "Original note",
    ...overrides,
  };
  return seed;
}

function apiFor(db) {
  return createInventoryApi({ db, verifyIdToken: async () => ({ uid: "office-1", email: "office@example.com" }) });
}
function stock(db, itemId = "prod-12k") {
  return db.stores.get("commercialProductStock").get(itemId);
}
function balance(db, locationId, itemId = "prod-12k") {
  return stock(db, itemId).balances[locationId];
}

test("legacy warehouse material quantity is interpreted as Main Warehouse stock, not a new catalog", () => {
  const balances = materialBalanceMap({ quantity: 14, minimum: 3, target: 8 });
  assert.equal(balances[WAREHOUSE_LOCATION_ID].onHand, 14);
  assert.equal(balances[WAREHOUSE_LOCATION_ID].minimum, 3);
  assert.equal(balances[WAREHOUSE_LOCATION_ID].target, 8);
});

test("legacy global Product stock remains unassigned instead of being guessed as Warehouse or Office", () => {
  const balances = productBalanceMap({ onHand: 90, reserved: 0 });
  assert.equal(balances[LEGACY_UNASSIGNED_LOCATION_ID].onHand, 90);
  assert.equal(balances[WAREHOUSE_LOCATION_ID], undefined);
  assert.equal(balances[OFFICE_LOCATION_ID], undefined);
});

test("legacy Product stock can be allocated once across Warehouse and Office without changing company total", async () => {
  const db = makeDb({
    ...productSeed(),
    commercialProductStock: { "prod-12k": { productId: "prod-12k", onHand: 90, reserved: 0 } },
  });
  const api = apiFor(db);
  const result = await api.allocateLegacyProductStock({
    requestId: "legacy-stock-12k-001",
    itemId: "prod-12k",
    allocations: [
      { locationId: WAREHOUSE_LOCATION_ID, quantity: 80 },
      { locationId: OFFICE_LOCATION_ID, quantity: 10 },
    ],
  }, actor);
  assert.equal(result.success, true);
  assert.equal(balance(db, WAREHOUSE_LOCATION_ID).onHand, 80);
  assert.equal(balance(db, OFFICE_LOCATION_ID).onHand, 10);
  assert.equal(stock(db).onHand, 90);
  assert.equal(stock(db).balances[LEGACY_UNASSIGNED_LOCATION_ID], undefined);

  const replay = await api.allocateLegacyProductStock({
    requestId: "legacy-stock-12k-001",
    itemId: "prod-12k",
    allocations: [{ locationId: WAREHOUSE_LOCATION_ID, quantity: 90 }],
  }, actor);
  assert.equal(replay.replayed, true);
  assert.equal(balance(db, WAREHOUSE_LOCATION_ID).onHand, 80);
  assert.equal(balance(db, OFFICE_LOCATION_ID).onHand, 10);
});

test("Warehouse to Office transfer reserves, picks up and receives the same physical stock", async () => {
  const db = makeDb(productSeed());
  const api = apiFor(db);
  const created = await api.createTransfer({
    requestId: "warehouse-office-12k-001",
    sourceLocationId: WAREHOUSE_LOCATION_ID,
    destinationLocationId: OFFICE_LOCATION_ID,
    assignedPickupStaffId: "staff-authorized-1",
    assignedPickupName: "Authorized Staff",
    lines: [{ itemKind: "product", itemId: "prod-12k", quantity: 10 }],
  }, actor);
  assert.equal(created.transfer.status, "requested");
  assert.equal(balance(db, WAREHOUSE_LOCATION_ID).onHand, 80);
  assert.equal(balance(db, WAREHOUSE_LOCATION_ID).reserved, 10);
  assert.equal(balance(db, OFFICE_LOCATION_ID).onHand, 10);

  const duplicate = await api.createTransfer({
    requestId: "warehouse-office-12k-001",
    sourceLocationId: WAREHOUSE_LOCATION_ID,
    destinationLocationId: OFFICE_LOCATION_ID,
    lines: [{ itemKind: "product", itemId: "prod-12k", quantity: 10 }],
  }, actor);
  assert.equal(duplicate.replayed, true);
  assert.equal(balance(db, WAREHOUSE_LOCATION_ID).reserved, 10, "replay must not reserve twice");

  const picked = await api.pickupTransfer({
    requestId: "pickup-warehouse-office-001",
    transferId: created.transfer.id,
    lines: [{ lineId: "product:prod-12k", pickedQuantity: 10 }],
  }, actor);
  assert.equal(picked.transfer.status, "in_transit");
  assert.equal(balance(db, WAREHOUSE_LOCATION_ID).onHand, 70);
  assert.equal(balance(db, WAREHOUSE_LOCATION_ID).reserved, 0);
  assert.equal(balance(db, OFFICE_LOCATION_ID).onHand, 10, "Office stock changes only after receipt");

  const received = await api.receiveTransfer({
    requestId: "receive-warehouse-office-001",
    transferId: created.transfer.id,
    lines: [{ lineId: "product:prod-12k", receivedQuantity: 10 }],
  }, actor);
  assert.equal(received.transfer.status, "completed");
  assert.equal(balance(db, WAREHOUSE_LOCATION_ID).onHand, 70);
  assert.equal(balance(db, OFFICE_LOCATION_ID).onHand, 20);
  assert.equal(stock(db).onHand, 90, "internal transfer must conserve total company stock");
});

test("transfer discrepancy requires an operator note and records the missing in-transit quantity", async () => {
  const db = makeDb(productSeed(20, 0));
  const api = apiFor(db);
  const created = await api.createTransfer({
    requestId: "warehouse-office-discrepancy-001",
    sourceLocationId: WAREHOUSE_LOCATION_ID,
    destinationLocationId: OFFICE_LOCATION_ID,
    lines: [{ itemKind: "product", itemId: "prod-12k", quantity: 5 }],
  }, actor);
  await api.pickupTransfer({ requestId: "pickup-discrepancy-001", transferId: created.transfer.id }, actor);
  await assert.rejects(
    () => api.receiveTransfer({ requestId: "receive-discrepancy-001", transferId: created.transfer.id, lines: [{ lineId: "product:prod-12k", receivedQuantity: 4 }] }, actor),
    /discrepancy note is required/i,
  );
  assert.equal(balance(db, OFFICE_LOCATION_ID).onHand, 0, "failed receipt must not partially write inventory");

  const received = await api.receiveTransfer({
    requestId: "receive-discrepancy-002",
    transferId: created.transfer.id,
    lines: [{ lineId: "product:prod-12k", receivedQuantity: 4 }],
    discrepancyNote: "One unit did not arrive at the office; supervisor review required.",
  }, actor);
  assert.equal(received.transfer.hasDiscrepancy, true);
  assert.equal(balance(db, WAREHOUSE_LOCATION_ID).onHand, 15);
  assert.equal(balance(db, OFFICE_LOCATION_ID).onHand, 4);
  assert.equal(stock(db).onHand, 19);
  const variance = [...db.stores.get("inventoryMovements").values()].find((row) => row.type === "transfer_variance");
  assert.equal(variance.quantity, 1);
});

test("van replenishment is derived from the same location balance and target", () => {
  const items = [{
    id: "cable-hold", itemKind: "product", name: "Cable Conduit", balances: {
      "VAN-2": { onHand: 1, reserved: 0, minimum: 1, target: 2 },
      [WAREHOUSE_LOCATION_ID]: { onHand: 40, reserved: 0, minimum: 5, target: 20 },
    },
  }];
  const locations = [{ id: "VAN-2", name: "Van 2", type: "van", active: true }, ...[]];
  const rows = buildReplenishment(items, locations);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].locationId, "VAN-2");
  assert.equal(rows[0].needed, 1);
});

test("location inventory state updates count, minimum and target atomically and replays once", async () => {
  const db = makeDb(productSeed());
  const api = apiFor(db);
  const input = {
    requestId: "warehouse-location-state-001",
    itemKind: "product",
    itemId: "prod-12k",
    locationId: WAREHOUSE_LOCATION_ID,
    onHand: 75,
    minimum: 8,
    target: 24,
    reason: "Verified warehouse cycle count",
  };

  const updated = await api.execute({ action: "update_location_inventory_state", data: input, actor });
  assert.equal(updated.replayed, false);
  assert.deepEqual(balance(db, WAREHOUSE_LOCATION_ID), { onHand: 75, reserved: 0, minimum: 8, target: 24 });
  assert.equal(stock(db).onHand, 85, "aggregate on-hand must remain derived from location balances");
  assert.equal(db.stores.get("inventoryMovements").size, 1);
  assert.equal(updated.movement.type, "stock_count_adjustment");
  assert.equal(updated.movement.previousOnHand, 80);
  assert.equal(updated.movement.resultingOnHand, 75);
  assert.equal(updated.movement.previousMinimum, 5);
  assert.equal(updated.movement.resultingMinimum, 8);
  assert.equal(updated.movement.previousTarget, 20);
  assert.equal(updated.movement.resultingTarget, 24);

  const replay = await api.execute({ action: "update_location_inventory_state", data: input, actor });
  assert.equal(replay.replayed, true);
  assert.deepEqual(balance(db, WAREHOUSE_LOCATION_ID), { onHand: 75, reserved: 0, minimum: 8, target: 24 });
  assert.equal(db.stores.get("inventoryMovements").size, 1, "replay must not create a second movement");
});

test("location inventory state rolls back count and policy when count is below reserved stock", async () => {
  const seed = productSeed();
  seed.commercialProductStock["prod-12k"].balances[WAREHOUSE_LOCATION_ID].reserved = 6;
  const db = makeDb(seed);
  const api = apiFor(db);

  await assert.rejects(
    () => api.updateLocationInventoryState({
      requestId: "warehouse-location-state-reserved-001",
      itemKind: "product",
      itemId: "prod-12k",
      locationId: WAREHOUSE_LOCATION_ID,
      onHand: 5,
      minimum: 1,
      target: 2,
    }, actor),
    /cannot be lower than stock already reserved/i,
  );

  assert.deepEqual(balance(db, WAREHOUSE_LOCATION_ID), { onHand: 80, reserved: 6, minimum: 5, target: 20 });
  assert.equal(db.stores.get("inventoryMovements").size, 0, "failed atomic update must not write its movement");
});

test("location inventory state rejects a target below minimum without changing stock", async () => {
  const db = makeDb(productSeed());
  const api = apiFor(db);

  await assert.rejects(
    () => api.updateLocationInventoryState({
      requestId: "warehouse-location-state-policy-001",
      itemKind: "product",
      itemId: "prod-12k",
      locationId: WAREHOUSE_LOCATION_ID,
      onHand: 70,
      minimum: 10,
      target: 9,
    }, actor),
    /target quantity must be greater than or equal to minimum/i,
  );

  assert.deepEqual(balance(db, WAREHOUSE_LOCATION_ID), { onHand: 80, reserved: 0, minimum: 5, target: 20 });
  assert.equal(db.stores.get("inventoryMovements").size, 0);
});

test("Work Order issue reduces only the source location and is idempotent", async () => {
  const seed = productSeed(80, 10);
  seed.commercialProductStock["prod-12k"].balances["VAN-1"] = { onHand: 2, reserved: 0, minimum: 1, target: 2 };
  const db = makeDb(seed);
  const api = apiFor(db);
  const first = await api.issueToWorkOrder({
    requestId: "wo-van-sale-001",
    itemKind: "product",
    itemId: "prod-12k",
    locationId: "VAN-1",
    workOrderId: "WO-1",
    quantity: 1,
    reason: "Technician used van backup stock",
  }, actor);
  assert.equal(first.replayed, false);
  assert.equal(balance(db, "VAN-1").onHand, 1);

  const replay = await api.issueToWorkOrder({
    requestId: "wo-van-sale-001",
    itemKind: "product",
    itemId: "prod-12k",
    locationId: "VAN-1",
    workOrderId: "WO-1",
    quantity: 1,
  }, actor);
  assert.equal(replay.replayed, true);
  assert.equal(balance(db, "VAN-1").onHand, 1, "retry must not consume stock twice");
});

test("measured material quantities preserve decimals through transfer and Work Order issue", async () => {
  const seed = productSeed();
  seed.warehouseInventory.refrigerant = { name: "R410A Refrigerant", category: "Refrigerant", unit: "lb", quantity: 12.5, minimum: 5, target: 15, active: true };
  const db = makeDb(seed);
  const api = apiFor(db);

  const created = await api.createTransfer({
    requestId: "refrigerant-transfer-decimal-001",
    sourceLocationId: WAREHOUSE_LOCATION_ID,
    destinationLocationId: "VAN-1",
    lines: [{ itemKind: "material", itemId: "refrigerant", quantity: 2.75 }],
  }, actor);
  let material = db.stores.get("warehouseInventory").get("refrigerant");
  assert.equal(material.stockByLocation[WAREHOUSE_LOCATION_ID].onHand, 12.5);
  assert.equal(material.stockByLocation[WAREHOUSE_LOCATION_ID].reserved, 2.75);

  await api.pickupTransfer({ requestId: "refrigerant-pickup-decimal-001", transferId: created.transfer.id }, actor);
  material = db.stores.get("warehouseInventory").get("refrigerant");
  assert.equal(material.stockByLocation[WAREHOUSE_LOCATION_ID].onHand, 9.75);

  await api.receiveTransfer({ requestId: "refrigerant-receive-decimal-001", transferId: created.transfer.id }, actor);
  material = db.stores.get("warehouseInventory").get("refrigerant");
  assert.equal(material.stockByLocation["VAN-1"].onHand, 2.75);

  await api.issueToWorkOrder({
    requestId: "refrigerant-workorder-decimal-001",
    itemKind: "material",
    itemId: "refrigerant",
    locationId: "VAN-1",
    workOrderId: "WO-1",
    quantity: 0.5,
    reason: "Measured refrigerant used on job",
  }, actor);
  material = db.stores.get("warehouseInventory").get("refrigerant");
  assert.equal(material.stockByLocation["VAN-1"].onHand, 2.25);
});

test("fractional Product quantities are rejected instead of silently rounded", async () => {
  const db = makeDb(productSeed());
  const api = apiFor(db);
  await assert.rejects(
    () => api.createTransfer({
      requestId: "fractional-product-transfer-001",
      sourceLocationId: WAREHOUSE_LOCATION_ID,
      destinationLocationId: OFFICE_LOCATION_ID,
      lines: [{ itemKind: "product", itemId: "prod-12k", quantity: 1.5 }],
    }, actor),
    /whole units/i,
  );
});

test("add tool to Van creates one fresh physical asset from an existing individual catalog", async () => {
  const seed = toolSeed();
  seed.vanToolAssets["asset-drill-1"].maintenanceDueAt = "2030-01-01T00:00:00.000Z";
  const db = makeDb(seed);
  const api = apiFor(db);
  const result = await api.execute({
    action: "add_tool_to_van",
    data: {
      requestId: "add-existing-individual-001",
      vanId: "VAN-2",
      toolCatalogId: "tool-drill",
      condition: "Poco uso",
      purchaseCost: 210,
      quantity: 1,
      notes: "Dedicated to the second crew",
      photoUrl: "https://example.com/inventory/drill-new.jpg",
      photoStoragePath: "inventory/van-tool/add-existing-individual-001.jpg",
      thumbnailUrl: "https://example.com/inventory/drill-new-thumb.jpg",
      thumbnailStoragePath: "inventory/van-tool/add-existing-individual-001-thumb.jpg",
    },
    actor,
  });

  assert.equal(result.success, true);
  assert.equal(result.replayed, false);
  assert.equal(result.catalog.id, "tool-drill");
  assert.notEqual(result.asset.id, "asset-drill-1");
  assert.notEqual(result.asset.assetCode, seed.vanToolAssets["asset-drill-1"].assetCode);
  assert.equal(result.asset.vanId, "VAN-2");
  assert.equal(result.asset.trackingMode, "individual");
  assert.equal(result.asset.quantityExpected, 1);
  assert.equal(result.asset.quantityPresent, 1);
  assert.equal(result.asset.latestPhotoStoragePath, "inventory/van-tool/add-existing-individual-001.jpg");
  assert.equal(result.asset.latestThumbnailStoragePath, "inventory/van-tool/add-existing-individual-001-thumb.jpg");
  assert.equal(result.asset.latestThumbnailSourcePhotoPath, result.asset.latestPhotoStoragePath);
  assert.equal(result.asset.unitNumber, 2);
  assert.equal(result.asset.maintenanceDueAt, undefined, "a new physical asset must not clone fields from an existing asset");
  assert.equal(result.asset.lifecycleHistory.length, 1);
  assert.equal(db.stores.get("vanToolAssets").size, 2);
  assert.equal(db.stores.get("inventoryMovements").size, 1);
  assert.equal(result.movement.type, "tool_added_to_van");
  assert.equal(Object.hasOwn(result.movement, "previousOnHand"), false, "non-count movements must omit previousOnHand instead of writing undefined");
  assert.equal(Object.hasOwn(result.movement, "resultingOnHand"), false, "non-count movements must omit resultingOnHand instead of writing undefined");
});

test("add tool to Van atomically creates a new catalog and its first asset", async () => {
  const db = makeDb(productSeed());
  const api = apiFor(db);
  const result = await api.addToolToVan({
    requestId: "add-new-catalog-tool-001",
    vanId: "VAN-1",
    newCatalog: {
      name: "Milwaukee Inspection Camera",
      description: "Flexible inspection camera for confined equipment spaces.",
      category: "Inspection Tools",
      standardCost: 399.95,
      trackingMode: "individual",
      recommendedQuantity: 1,
    },
    condition: "Nueva",
    quantity: 1,
    notes: "Initial registration",
    photoUrl: "https://example.com/inventory/inspection-camera.jpg",
    photoStoragePath: "inventory/van-tool/add-new-catalog-tool-001.jpg",
  }, actor);

  assert.equal(result.replayed, false);
  assert.equal(result.catalog.name, "Milwaukee Inspection Camera");
  assert.equal(result.catalog.description, "Flexible inspection camera for confined equipment spaces.");
  assert.equal(result.catalog.sequence, 1);
  assert.equal(result.asset.toolCatalogId, result.catalog.id);
  assert.equal(result.asset.purchaseCost, 399.95);
  assert.equal(db.stores.get("toolCatalog").size, 1);
  assert.equal(db.stores.get("vanToolAssets").size, 1);
  assert.equal(db.stores.get("inventoryMovements").size, 1);
});

test("add tool to Van rejects a duplicate active catalog name and identifies the reusable catalog", async () => {
  const seed = productSeed();
  seed.toolCatalog["tool-camera"] = {
    name: "Milwaukee Inspection Camera",
    category: "Inspection Tools",
    standardCost: 399.95,
    trackingMode: "individual",
    active: true,
  };
  const db = makeDb(seed);
  const api = apiFor(db);
  await assert.rejects(
    () => api.addToolToVan({
      requestId: "add-duplicate-catalog-001",
      vanId: "VAN-1",
      newCatalog: {
        name: "  milwaukee   inspection camera  ",
        description: "Duplicate template attempt",
        category: "Tools",
        standardCost: 400,
        trackingMode: "individual",
        recommendedQuantity: 1,
      },
      condition: "Nueva",
      quantity: 1,
      photoUrl: "https://example.com/inventory/duplicate-camera.jpg",
      photoStoragePath: "inventory/van-tool/add-duplicate-catalog-001.jpg",
    }, actor),
    (error) => {
      assert.equal(error.code, "duplicate_tool_catalog");
      assert.equal(error.details.toolCatalogId, "tool-camera");
      return true;
    },
  );
  assert.equal(db.stores.get("toolCatalog").size, 1);
  assert.equal(db.stores.get("vanToolAssets").size, 0);
  assert.equal(db.stores.get("inventoryMovements").size, 0);
});

test("add tool to Van increments a quantity group without erasing its missing state or representative metadata", async () => {
  const db = makeDb(toolSeed({
    trackingMode: "quantity",
    quantityExpected: 4,
    quantityPresent: 3,
    condition: "Muy usada",
    operationalStatus: "Faltante",
    present: false,
    purchaseCost: 175,
    notes: "Representative group metadata",
    latestPhotoUrl: "https://example.com/inventory/old-drill.jpg",
    latestPhotoStoragePath: "inventory/van-tool/old-drill.jpg",
    latestThumbnailUrl: "https://example.com/inventory/old-drill-thumb.jpg",
    latestThumbnailStoragePath: "inventory/van-tool/old-drill-thumb.jpg",
    latestThumbnailSourcePhotoPath: "inventory/van-tool/old-drill.jpg",
    lifecycleHistory: [{ id: "initial", action: "registered", occurredAt: "2026-01-01T00:00:00.000Z" }],
  }));
  const api = apiFor(db);
  const result = await api.addToolToVan({
    requestId: "add-quantity-group-001",
    vanId: "VAN-1",
    toolCatalogId: "tool-drill",
    condition: "Uso medio",
    purchaseCost: 99,
    quantity: 3,
    notes: "Evidence for only the newly added units",
    photoUrl: "https://example.com/inventory/drill-bits.jpg",
    photoStoragePath: "inventory/van-tool/add-quantity-group-001.jpg",
  }, actor);

  assert.equal(result.asset.id, "asset-drill-1");
  assert.equal(result.asset.quantityExpected, 7);
  assert.equal(result.asset.quantityPresent, 6);
  assert.equal(result.asset.present, false);
  assert.equal(result.asset.operationalStatus, "Faltante");
  assert.equal(result.asset.condition, "Muy usada");
  assert.equal(result.asset.purchaseCost, 175);
  assert.equal(result.asset.notes, "Representative group metadata");
  assert.equal(result.asset.latestPhotoStoragePath, "inventory/van-tool/old-drill.jpg");
  assert.equal(result.asset.latestThumbnailUrl, "https://example.com/inventory/old-drill-thumb.jpg");
  assert.equal(result.asset.lifecycleHistory.length, 2);
  assert.equal(result.asset.lifecycleHistory.at(-1).action, "registered");
  assert.equal(result.asset.lifecycleHistory.at(-1).condition, "Uso medio");
  assert.equal(result.asset.lifecycleHistory.at(-1).purchaseCost, 99);
  assert.equal(result.asset.lifecycleHistory.at(-1).notes, "Evidence for only the newly added units");
  assert.equal(result.asset.lifecycleHistory.at(-1).photoStoragePath, "inventory/van-tool/add-quantity-group-001.jpg");
  assert.equal(db.stores.get("vanToolAssets").size, 1);
  assert.equal(db.stores.get("inventoryMovements").size, 1);
});

test("add tool to Van replays deterministically without duplicating catalog, asset, quantity or movement", async () => {
  const db = makeDb(productSeed());
  const api = apiFor(db);
  const input = {
    requestId: "add-tool-replay-001",
    vanId: "VAN-3",
    newCatalog: {
      name: "Klein Fish Tape",
      category: "Hand Tools",
      standardCost: 75,
      trackingMode: "quantity",
      recommendedQuantity: 4,
    },
    condition: "Nueva",
    quantity: 2,
    photoUrl: "https://example.com/inventory/fish-tape.jpg",
    photoStoragePath: "inventory/van-tool/add-tool-replay-001.jpg",
  };

  const created = await api.addToolToVan(input, actor);
  const replay = await api.addToolToVan({ ...input, quantity: 5, condition: "Muy usada" }, actor);
  assert.equal(replay.replayed, true);
  assert.equal(replay.catalog.id, created.catalog.id);
  assert.equal(replay.asset.id, created.asset.id);
  assert.equal(replay.asset.quantityExpected, 2);
  assert.equal(replay.asset.condition, "Nueva");
  assert.equal(db.stores.get("toolCatalog").size, 1);
  assert.equal(db.stores.get("vanToolAssets").size, 1);
  assert.equal(db.stores.get("inventoryMovements").size, 1);
});

test("add tool to Van rejects missing or fake photo references and an unavailable Van without partial writes", async () => {
  const seed = toolSeed();
  seed.vans["VAN-2"].active = false;
  const db = makeDb(seed);
  const api = apiFor(db);
  const base = {
    requestId: "add-tool-invalid-001",
    vanId: "VAN-1",
    toolCatalogId: "tool-drill",
    condition: "Nueva",
    quantity: 1,
    photoUrl: "https://example.com/inventory/tool.jpg",
    photoStoragePath: "inventory/van-tool/add-tool-invalid-001.jpg",
  };

  await assert.rejects(
    () => api.addToolToVan({ ...base, requestId: "add-tool-no-photo-001", photoUrl: "" }, actor),
    /photo URL is required/i,
  );
  await assert.rejects(
    () => api.addToolToVan({ ...base, requestId: "add-tool-fake-photo-001", photoUrl: "data:image/jpeg;base64,abc" }, actor),
    /valid HTTPS URL/i,
  );
  await assert.rejects(
    () => api.addToolToVan({ ...base, requestId: "add-tool-wrong-path-001", photoStoragePath: "temporary/tool.jpg" }, actor),
    /uploaded Van Tool photo/i,
  );
  await assert.rejects(
    () => api.addToolToVan({ ...base, requestId: "add-tool-half-thumbnail-001", thumbnailUrl: "https://example.com/inventory/tool-thumb.jpg" }, actor),
    /thumbnail URL and storage path must be provided together/i,
  );
  await assert.rejects(
    () => api.addToolToVan({
      requestId: "add-tool-inactive-van-001",
      vanId: "VAN-2",
      newCatalog: {
        name: "Inactive Van Test Tool",
        category: "Test Tools",
        standardCost: 10,
        trackingMode: "individual",
        recommendedQuantity: 1,
      },
      condition: "Nueva",
      quantity: 1,
      photoUrl: base.photoUrl,
      photoStoragePath: base.photoStoragePath,
    }, actor),
    /does not exist or is inactive/i,
  );
  assert.equal(db.stores.get("toolCatalog").size, 1);
  assert.equal(db.stores.get("vanToolAssets").size, 1);
  assert.equal(db.stores.get("inventoryMovements").size, 0);
});

test("add tool to Van validates supported fields, condition, costs and Fast Mode quantities", async () => {
  const db = makeDb(toolSeed());
  const api = apiFor(db);
  const base = {
    requestId: "add-tool-validation-001",
    vanId: "VAN-1",
    toolCatalogId: "tool-drill",
    condition: "Nueva",
    quantity: 1,
    photoUrl: "https://example.com/inventory/tool.jpg",
    photoStoragePath: "inventory/van-tool/add-tool-validation-001.jpg",
  };
  await assert.rejects(
    () => api.addToolToVan({ ...base, requestId: "add-tool-unsupported-001", operationalStatus: "Disponible" }, actor),
    /unsupported add-tool fields/i,
  );
  await assert.rejects(
    () => api.addToolToVan({ ...base, requestId: "add-tool-condition-001", condition: "Destroyed" }, actor),
    /condition is not supported/i,
  );
  await assert.rejects(
    () => api.addToolToVan({ ...base, requestId: "add-tool-cost-001", purchaseCost: -1 }, actor),
    /purchaseCost must be a non-negative/i,
  );
  await assert.rejects(
    () => api.addToolToVan({ ...base, requestId: "add-tool-individual-quantity-001", quantity: 2 }, actor),
    /exactly one physical asset/i,
  );
  await assert.rejects(
    () => api.addToolToVan({ ...base, requestId: "add-tool-fractional-quantity-001", quantity: 1.5 }, actor),
    /positive whole number/i,
  );
  assert.equal(db.stores.get("inventoryMovements").size, 0);
});

test("tool details update condition, notes, value and quantity atomically and replay once", async () => {
  const db = makeDb(toolSeed({ trackingMode: "quantity", quantityExpected: 4, quantityPresent: 3 }));
  const api = apiFor(db);
  const input = {
    requestId: "tool-details-update-001",
    assetId: "asset-drill-1",
    condition: "Uso medio",
    notes: "  Battery   housing scratched  ",
    purchaseCost: 245.5,
    quantityExpected: 5,
    quantityPresent: 4,
  };

  const updated = await api.execute({ action: "update_tool_asset_details", data: input, actor });
  assert.equal(updated.success, true);
  assert.equal(updated.replayed, false);
  assert.equal(updated.asset.condition, "Uso medio");
  assert.equal(updated.asset.notes, "Battery housing scratched");
  assert.equal(updated.asset.purchaseCost, 245.5);
  assert.equal(updated.asset.quantityExpected, 5);
  assert.equal(updated.asset.quantityPresent, 4);
  assert.equal(updated.asset.updatedById, actor.uid);
  assert.equal(db.stores.get("inventoryMovements").size, 1);

  const replay = await api.updateToolAssetDetails({ ...input, condition: "Nueva", purchaseCost: 999 }, actor);
  assert.equal(replay.replayed, true);
  assert.equal(replay.asset.condition, "Uso medio");
  assert.equal(replay.asset.purchaseCost, 245.5);
  assert.equal(db.stores.get("inventoryMovements").size, 1, "replay must not write the asset or audit event twice");
});

test("tool details reject unsupported conditions, negative values and impossible quantities", async () => {
  const db = makeDb(toolSeed({ trackingMode: "quantity", quantityExpected: 4, quantityPresent: 3 }));
  const api = apiFor(db);

  await assert.rejects(
    () => api.updateToolAssetDetails({ requestId: "tool-invalid-condition-001", assetId: "asset-drill-1", condition: "Destroyed" }, actor),
    /condition is not supported/i,
  );
  await assert.rejects(
    () => api.updateToolAssetDetails({ requestId: "tool-negative-cost-001", assetId: "asset-drill-1", purchaseCost: -1 }, actor),
    /purchaseCost must be a non-negative/i,
  );
  await assert.rejects(
    () => api.updateToolAssetDetails({ requestId: "tool-negative-quantity-001", assetId: "asset-drill-1", quantityExpected: -1 }, actor),
    /quantityExpected must be a non-negative whole number/i,
  );
  await assert.rejects(
    () => api.updateToolAssetDetails({ requestId: "tool-impossible-quantity-001", assetId: "asset-drill-1", quantityExpected: 2, quantityPresent: 3 }, actor),
    /present quantity cannot exceed expected quantity/i,
  );
  assert.equal(db.stores.get("vanToolAssets").get("asset-drill-1").condition, "Poco uso");
  assert.equal(db.stores.get("inventoryMovements").size, 0, "rejected edits must not create audit events");
});

test("tool details reject quantity edits for individually tracked assets", async () => {
  const db = makeDb(toolSeed());
  const api = apiFor(db);
  await assert.rejects(
    () => api.updateToolAssetDetails({ requestId: "tool-individual-quantity-001", assetId: "asset-drill-1", quantityExpected: 2, quantityPresent: 2 }, actor),
    /only be edited for quantity-tracked tools/i,
  );
  assert.equal(db.stores.get("vanToolAssets").get("asset-drill-1").quantityExpected, 1);
});

test("tool move requires a reason and moves an eligible individual asset idempotently", async () => {
  const db = makeDb(toolSeed());
  const api = apiFor(db);
  await assert.rejects(
    () => api.moveToolAsset({ requestId: "tool-move-no-reason-001", assetId: "asset-drill-1", destinationLocationId: "VAN-2" }, actor),
    /movement reason is required/i,
  );
  await assert.rejects(
    () => api.moveToolAsset({ requestId: "tool-move-same-location-001", assetId: "asset-drill-1", destinationLocationId: "VAN-1", reason: "No physical change" }, actor),
    /already assigned to the selected destination/i,
  );

  const input = { requestId: "tool-move-valid-001", assetId: "asset-drill-1", destinationLocationId: "VAN-2", reason: "Custody reassigned after supervisor review" };
  const moved = await api.moveToolAsset(input, actor);
  assert.equal(moved.replayed, false);
  assert.equal(moved.asset.locationId, "VAN-2");
  assert.equal(moved.asset.vanId, "VAN-2");
  assert.equal(moved.movement.reason, input.reason);
  assert.equal(moved.asset.lifecycleHistory.length, 1);

  const replay = await api.moveToolAsset(input, actor);
  assert.equal(replay.replayed, true);
  assert.equal(db.stores.get("inventoryMovements").size, 1);
  assert.equal(db.stores.get("vanToolAssets").get("asset-drill-1").lifecycleHistory.length, 1);
});

test("tool move rejects quantity tracking and lifecycle-blocked statuses", async () => {
  const quantityDb = makeDb(toolSeed({ trackingMode: "quantity", quantityExpected: 4, quantityPresent: 4 }));
  await assert.rejects(
    () => apiFor(quantityDb).moveToolAsset({ requestId: "tool-move-quantity-001", assetId: "asset-drill-1", destinationLocationId: "VAN-2", reason: "Attempted direct transfer" }, actor),
    /quantity-tracked tools must be adjusted/i,
  );

  for (const [index, status] of ["Prestada", "Faltante", "En reparación", "Retirada", "Desechada"].entries()) {
    const db = makeDb(toolSeed({ operationalStatus: status }));
    await assert.rejects(
      () => apiFor(db).moveToolAsset({ requestId: `tool-move-blocked-${index}-001`, assetId: "asset-drill-1", destinationLocationId: "VAN-2", reason: "Attempted direct transfer" }, actor),
      /dedicated lifecycle workflow/i,
    );
    assert.equal(db.stores.get("vanToolAssets").get("asset-drill-1").locationId, "VAN-1");
    assert.equal(db.stores.get("inventoryMovements").size, 0);
  }
});

test("Inventory Authority HTTP boundary requires Firebase authentication", async () => {
  const db = makeDb(productSeed());
  const api = apiFor(db);
  const response = await api.handle({ method: "POST", headers: {}, body: { action: "get_snapshot", data: {} } });
  assert.equal(response.status, 401);
  assert.equal(response.body.error.code, "unauthenticated");
});

test('inventory prices remain unknown for unpriced records while zero stays explicit', async () => {
  for(const value of [null,undefined,'',' ',0,125]) {
    const seed=productSeed();
    if(value===undefined) delete seed.services['prod-12k'].basePrice; else seed.services['prod-12k'].basePrice=value;
    const result=await apiFor(makeDb(seed)).getSnapshot();
    assert.equal(result.items.find(item=>item.id==='prod-12k').price,typeof value==='number'?value:null);
  }
});

test("dispatch funds the actual measured quantity once, preserves company stock in transit, and returns its historical cost", async () => {
  const prefix = "commercialWorkspaces/DEMAC/";
  const seed = productSeed(10, 0);
  const itemId = "prod-12k";
  Object.assign(seed.services[itemId], { inventoryUse: "material", inventoryUnit: "m" });
  seed[prefix + "stockReplacementCosts"] = { ["product-" + itemId]: { unitCostCents: 1200, bucket: "materials" } };
  const db = makeDb(seed);
  const api = apiFor(db);
  const amounts = () => [...(db.stores.get(prefix + "stockReplenishmentEvents") || new Map()).values()].map(e => e.amountCents);
  async function pickup(sourceLocationId, destinationLocationId, quantity, key) {
    const result = await api.createTransfer({ requestId: key, sourceLocationId, destinationLocationId,
      lines: [{ itemKind: "product", itemId, quantity }] }, actor);
    const transferId = result.transfer.id;
    const args = { requestId: key + "-pickup", transferId };
    await api.pickupTransfer(args, actor);
    await api.pickupTransfer(args, actor);
    return { requestId: key + "-receive", transferId };
  }
  const outbound = await pickup("WH-MAIN", "VAN-1", 3.25, "priced-outbound");
  assert.deepEqual(amounts(), [3900]);
  const snapshot = await api.getSnapshot();
  const item = snapshot.items.find(value => value.id === itemId);
  assert.deepEqual([item.inTransit, item.companyOnHand, item.balances["WH-MAIN"].onHand], [3.25, 10, 6.75]);
  assert.ok(snapshot.movements.every(value => !("amountCents" in value)));
  await api.receiveTransfer(outbound, actor);
  await api.receiveTransfer(outbound, actor);
  const onward = await pickup("VAN-1", "VAN-2", 1.75, "priced-van-move");
  await api.receiveTransfer(onward, actor);
  const consume = { requestId: "priced-van-consumption", itemKind: "product", itemId,
    workOrderId: "WO-1", locationId: "VAN-2", quantity: 0.5 };
  await api.issueToWorkOrder(consume, actor);
  await api.issueToWorkOrder(consume, actor);
  await assert.rejects(api.issueToWorkOrder({ ...consume, quantity: 1 }, actor), e => e.code === "idempotency_conflict");
  assert.deepEqual(amounts(), [3900]);
  await db.collection(prefix + "stockReplacementCosts").doc("product-" + itemId).set({ unitCostCents: 3000, bucket: "materials" });
  const back = await pickup("VAN-2", "WH-MAIN", 1.25, "priced-material-return");
  assert.deepEqual(amounts(), [3900]);
  await api.receiveTransfer({ ...back, lines: [{ itemKind: "product", itemId, receivedQuantity: 1 }], discrepancyNote: "0.25 m perdido en tránsito" }, actor);
  assert.deepEqual(amounts(), [3900, -1200]);
  assert.equal((await api.getSnapshot()).items.find(value => value.id === itemId).companyOnHand, 9.25);
  await api.issueToWorkOrder({ ...consume, locationId: "WH-MAIN", requestId: "priced-direct-consumption" }, actor);
  assert.deepEqual(amounts(), [3900, -1200, 1500]);
});

test("legacy or unpriced issues are identified for reconciliation and cannot supply invented return credits", async () => {
  const seed = productSeed();
  seed.warehouseInventory.glue = { name: "Glue", inventoryUse: "internal", unit: "L", quantity: 2 };
  const db = makeDb(seed);
  const api = apiFor(db);
  await api.issueToWorkOrder({ workOrderId: "WO-1", itemKind: "material", itemId: "glue",
    quantity: 0.125, locationId: "WH-MAIN", requestId: "glue-missing-landed-cost" }, actor);
  const [event] = [...db.stores.get("commercialWorkspaces/DEMAC/stockReplenishmentEvents").values()];
  assert.equal(event.amountCents, null);
  assert.equal(event.bucket, "consumables");
  assert.match(event.date, /^\d{4}-\d{2}-\d{2}$/);
  await assert.rejects(api.updateLocationInventoryState({ requestId: "stale-physical-count", itemKind: "material", itemId: "glue",
    locationId: "WH-MAIN", expectedOnHand: 2, onHand: 1.5, minimum: 0, target: 2 }, actor), e => e.code === "stock_changed");
});

test("active inventory role names from the ERP can reach the governed inventory actions", async () => {
  for (const role of ["warehouse", "operations"]) {
    const seed = productSeed();
    seed.users["office-1"].role = role;
    const api = apiFor(makeDb(seed));
    const profile = await api.authenticate({ headers: { authorization: "Bearer test-token" } });
    assert.equal(profile.role, role);
  }
});

test("opening stock uses its approved per-unit catalog basis including explicit zero, and flags ambiguous or unreceived costs", async () => {
  const itemId = "prod-12k";
  const prefix = "commercialWorkspaces/DEMAC/";
  const approved = { catalogItemId: itemId, presetId: "", version: 1, unitEquipmentCostCents: 42500,
    unitMaterialsCostCents: 0, unitConsumablesCostCents: 0, marketingBps: 500, profitBps: 2000,
    approvedAt: "2026-01-16T12:00:00.000Z", approvedBy: "finance-1", reason: "Costo de apertura aprobado" };
  for (const [policy, expected] of [[approved, 85000], [{ ...approved, unitEquipmentCostCents: 0 }, 0],
    [{ ...approved, unitMaterialsCostCents: 7 }, null], [{ ...approved, supplierExpenseId: "pending" }, null]]) {
    const seed = productSeed(0, 0);
    seed[prefix + "allocationPolicies"] = { ["item-" + itemId]: policy };
    const db = makeDb(seed);
    const api = apiFor(db);
    await api.setStockLevel({ requestId: "opening-equipment-count", itemId, itemKind: "product", locationId: "WH-MAIN", onHand: 3 }, actor);
    await api.issueToWorkOrder({ requestId: "opening-equipment-issued", itemId, itemKind: "product", locationId: "WH-MAIN",
      quantity: 2, workOrderId: "WO-1" }, actor);
    const [event] = [...db.stores.get(prefix + "stockReplenishmentEvents").values()];
    assert.equal(event.amountCents, expected);
    if (expected !== null) assert.equal(event.costEvidence.policyVersion, 1);
  }
});

function cableFixture(warehouse = 0) {
  const itemId = "prod-12k";
  const cable = { itemKind: "product", itemId };
  const seed = productSeed(warehouse, 0);
  Object.assign(seed.services[itemId], { inventoryUse: "material", inventoryUnit: "m", name: "Cable de señal", basePrice: 10 });
  seed.workOrders["WO-2"] = { status: "Confirmada", vanId: "VAN-1" };
  const db = makeDb(seed);
  const api = createInventoryApi({ db, commercialEnabled: true, verifyIdToken: async () => ({ uid: "office-1", email: "office@example.com" }) });
  const count = (rollCounts, onHand, requestId = "add-rolls") => api.setStockLevel({
    requestId, ...cable, locationId: WAREHOUSE_LOCATION_ID, onHand, rollCounts,
  }, actor);
  const move = (rollId, quantity, requestId, sourceLocationId = "WH-MAIN", destinationLocationId = "VAN-1") =>
    api.createTransfer({ requestId, sourceLocationId, destinationLocationId, lines: [{ ...cable, rollId, quantity }] }, actor);
  const ship = async (rollId, quantity, requestId, from, to) => {
    const { transfer } = await move(rollId, quantity, requestId, from, to);
    await api.pickupTransfer({ requestId: requestId + "-out", transferId: transfer.id }, actor);
    await api.receiveTransfer({ requestId: requestId + "-in", transferId: transfer.id }, actor);
    return transfer;
  };
  const issue = (rollId, quantity, requestId, workOrderId = "WO-1", locationId = "VAN-1") =>
    api.issueToWorkOrder({ requestId, ...cable, rollId, quantity, workOrderId, locationId }, actor);
  const item = async () => (await api.getSnapshot()).items.find(value => value.id === itemId);
  return { db, api, cable, count, move, ship, issue, item };
}

test("disabled commerce blocks both roll opening paths without interrupting loose counts or replay", async () => {
  const { db, cable, api: active } = cableFixture();
  const inactive = createInventoryApi({ db, commercialEnabled: false, verifyIdToken: async () => ({ uid: "office-1" }) });
  const data = { ...cable, locationId: "WH-MAIN", requestId: "roll-gated", onHand: 50, rollCounts: [50], minimum: 0, target: 0 };
  for (const action of ["set_stock_level", "update_location_inventory_state"]) {
    await assert.rejects(inactive.execute({ action, data, actor }), { code: "module_disabled" });
    assert.equal(balance(db, "WH-MAIN").onHand, 0);
    assert.equal(stock(db).rolls, undefined);
  }
  await inactive.setStockLevel({ ...cable, locationId: "WH-MAIN", onHand: 2, requestId: "loose-baseline" }, actor);
  const opening = { ...data, onHand: 52 };
  await active.setStockLevel(opening, actor);
  assert.equal((await inactive.setStockLevel(opening, actor)).replayed, true);
  assert.equal(balance(db, "WH-MAIN").onHand, 52);
  assert.equal(stock(db).rolls.length, 1);
});

test("50 m and 100 m rolls of one SKU keep independent van balances after customer use", async () => {
  const { db, api, count, ship, issue, item } = cableFixture();
  await count([50,100],150);
  const start = await item();
  assert.equal(start.companyOnHand,150);
  assert.equal(start.price,10);
  const [small, large] = start.rolls;
  assert.notEqual(small.id,large.id);
  assert.deepEqual([small.capacity,large.capacity],[50,100]);
  assert.equal((await count([50,100],150)).replayed,true);
  await assert.rejects(count([100,50],150), {code:"idempotency_conflict"});
  assert.equal(stock(db).rolls.length,2);

  const one = await ship(small.id,50,"ship-50m");
  const two = await ship(large.id,100,"ship-100m");
  assert.equal(one.lines[0].rollCapacity,50);
  assert.equal(two.lines[0].rollCapacity,100);
  assert.equal(balance(db,"WH-MAIN").onHand,0);
  assert.equal(balance(db,"VAN-1").onHand,150);
  assert.equal((await item()).companyOnHand,150);

  const use = await issue(small.id,10,"customer-one");
  assert.equal(use.movement.quantity*start.price,100);
  assert.equal(use.movement.rollId,small.id);
  assert.equal(use.movement.rollRemaining,40);
  assert.equal((await issue(small.id,10,"customer-one")).replayed,true);
  await assert.rejects(issue(large.id,10,"customer-one"),{code:"idempotency_conflict"});
  assert.equal(balance(db,"VAN-1").onHand,140);
  await assert.rejects(issue(small.id,41,"short-roll"),{code:"insufficient_stock"});
  await assert.rejects(issue(undefined,10,"bypass-id"),{code:"insufficient_stock"});
  await assert.rejects(issue(small.id,1.0001,"precision"),{code:"invalid_request"});
  const second = await issue(small.id,2.125,"customer-two","WO-2");
  assert.equal(second.movement.rollRemaining,37.875);
  assert.deepEqual((await item()).rolls.map(r=>r.remaining),[37.875,100]);
  assert.equal((await item()).companyOnHand,137.875);

  await ship(small.id,37.875,"return-small","VAN-1","WH-MAIN");
  assert.equal(balance(db,"VAN-1").onHand,100);
  assert.equal(balance(db,"WH-MAIN").onHand,37.875);
  assert.deepEqual((await item()).rolls.find(r=>r.id===small.id),
    {...small,remaining:37.875});
  await assert.rejects(issue(small.id,5,"wrong-van"),{code:"invalid_request"});
  assert.equal((await issue(large.id,100,"finish-roll")).movement.rollRemaining,0);
  assert.equal((await item()).rolls.length,1);
  assert.equal((await item()).companyOnHand,37.875);
  assert.equal((await api.getSnapshot()).movements.filter(e => e.type === "issue_to_work_order").length,3);
});

test("dispatch reserves exactly one selected roll, supports cancellation and keeps it whole in transit", async () => {
  const { db, api, cable, count, move, item } = cableFixture();
  await count([50,100],150);
  const [small, large] = (await item()).rolls;
  const invalid = {code:"invalid_request"};
  await assert.rejects(move(small.id,10,"cut-transfer"),invalid);
  await assert.rejects(move(undefined,10,"no-source"),{code:"insufficient_stock"});
  await assert.rejects(api.createTransfer({requestId:"two-lines", sourceLocationId:"WH-MAIN",destinationLocationId:"VAN-1",
    lines:[small,large].map(r=>({...cable,rollId:r.id,quantity:r.capacity}))},actor), invalid);
  const {transfer} = await move(small.id,50,"reserve-roll");
  assert.equal((await move(small.id,50,"reserve-roll")).replayed,true);
  await assert.rejects(move(large.id,100,"reserve-roll"),{code:"idempotency_conflict"});
  await assert.rejects(move(small.id,50,"on-hold-2"),{code:"insufficient_stock"});
  const held = (await item()).rolls[0];
  assert.equal(held.reservationId,transfer.id);
  assert.equal(held.reservedQuantity,50);
  await api.cancelTransfer({requestId:"cancel-roll",transferId:transfer.id},actor);
  assert.deepEqual((await item()).rolls[0],small);
  assert.equal(balance(db,"WH-MAIN").reserved,0);
  const sale = (await move(small.id,50,"reserve-again")).transfer;
  const args = { requestId:"pickup-roll", transferId:sale.id };
  await assert.rejects(api.pickupTransfer({...args,lines:[{...cable,pickedQuantity:30}]},actor),invalid);
  assert.equal(balance(db,"WH-MAIN").onHand,150);
  await api.pickupTransfer(args,actor);
  assert.equal((await api.pickupTransfer(args,actor)).replayed,true);
  const transit = await item();
  assert.deepEqual([transit.companyOnHand, transit.inTransit, transit.rolls.length],[150,50,1]);
  assert.equal(transit.rolls[0].id,large.id);
  const claim = { ...args, requestId:"receive-roll" };
  await assert.rejects(api.receiveTransfer({...claim,lines:[{...cable,receivedQuantity:49}],discrepancyNote:"short"},actor),invalid);
  assert.equal((await item()).inTransit,50);
  await api.receiveTransfer(claim,actor);
  assert.equal((await api.receiveTransfer(claim,actor)).replayed,true);
  assert.equal((await item()).rolls.find(r=>r.id===small.id).locationId,"VAN-1");
  assert.equal((await item()).companyOnHand,150);
});

test("roll opening is additive, keeps loose stock distinct and blocks counts that erase identified metres",async()=>{
  const {db,api,cable,count,item,issue,move}=cableFixture(5.5);
  await assert.rejects(count([50],50),{code:"invalid_request"});
  await assert.rejects(count([50.5],56),{code:"invalid_request"});
  const data={...cable,requestId:"open-roll",locationId:"WH-MAIN",onHand:55.5,rollCounts:[50],minimum:0,target:0};
  await api.updateLocationInventoryState(data,actor);
  assert.equal((await api.updateLocationInventoryState(data,actor)).replayed,true);
  await assert.rejects(api.updateLocationInventoryState({...data,requestId:"bad-count",onHand:49,rollCounts:undefined},actor),
    {code:"invalid_request"});
  await assert.rejects(count(undefined,30,"bad-count-2"),{code:"invalid_request"});
  await assert.rejects(move(undefined,6,"loose-short"),{code:"insufficient_stock"});
  await issue(undefined,5.5,"loose-use","WO-1","WH-MAIN");
  assert.equal(balance(db,"WH-MAIN").onHand,50);
  assert.equal((await item()).rolls[0].remaining,50);
  stock(db).rolls[0].privateCostCents=123456;
  assert.equal("privateCostCents" in (await item()).rolls[0],false);
  const denied = await api.handle({method:"POST",headers:{authorization:"Bearer synthetic"},body:{action:"create_transfer",data:{
    requestId:"loose-no",sourceLocationId:"WH-MAIN",destinationLocationId:"VAN-1",lines:[{...cable,quantity:1}]}}});
  assert.equal(denied.status,409);
  assert.equal(denied.body.error.code,"insufficient_stock");
});

test("bracket quantities are whole units even when sold as materials", async () => {
  const {db,api,cable,count,issue,move} = cableFixture(2);
  Object.assign(db.stores.get("services").get(cable.itemId), {name:"Bracket",inventoryUnit:"unidad"});
  await assert.rejects(count([50],52),{code:"invalid_request"});
  await assert.rejects(move("fake",1,"wrong-unit"),{code:"invalid_request"});
  await assert.rejects(move(undefined,1.5,"fraction-dispatch"),{code:"invalid_request"});
  await assert.rejects(api.createTransfer({requestId:"fractions-merged",sourceLocationId:"WH-MAIN",destinationLocationId:"VAN-1",
    lines:[0.5,0.5].map(quantity=>({...cable,quantity}))},actor),{code:"invalid_request"});
  const {transfer}=await move(undefined,2,"two-brackets");
  await api.pickupTransfer({transferId:transfer.id,requestId:"pickup-brackets"},actor);
  await api.receiveTransfer({transferId:transfer.id,requestId:"receive-brackets"},actor);
  await assert.rejects(issue(undefined,0.5,"half-piece"),{code:"invalid_request"});
  await issue(undefined,1,"use-bracket");
  assert.equal(balance(db,"VAN-1").onHand,1);
});

test("malformed roll scans cannot change a pending transfer or claim another roll", async () => {
  const { api, cable, count, move, item } = cableFixture();
  await count([50,50],100);
  const [first,second] = (await item()).rolls;
  const {transfer} = await move(first.id,50,"request-scan");
  const leg = {requestId:"scan-dispatch",transferId:transfer.id,lines:[{...cable,rollId:second.id,quantity:50}]};
  await assert.rejects(api.pickupTransfer(leg,actor),{code:"invalid_request"});
  assert.equal((await item()).rolls.find(r=>r.id===first.id).reservedQuantity,50);
  await api.pickupTransfer({...leg,lines:[{...leg.lines[0],rollId:first.id}]},actor);
  await assert.rejects(api.receiveTransfer({...leg,requestId:"wrong-claim"},actor),{code:"invalid_request"});
  const transit = await item();
  assert.equal(transit.inTransit,50);
  assert.equal(transit.rolls[0].id,second.id);
  assert.equal("inTransitRollCount" in transit,false);
  assert.equal(transit.companyOnHand,100);
});

test("an inactive operator cannot create a metered transfer via HTTP", async () => {
  const { db, api, cable, count, item } = cableFixture();
  await count([50],50);
  const rollId=(await item()).rolls[0].id;
  db.stores.get("users").get(actor.uid).active=false;
  const reply = await api.handle({method:"POST",headers:{authorization:"Bearer synthetic"},body:{action:"create_transfer",
    data:{requestId:"blocked-dispatch",sourceLocationId:"WH-MAIN",destinationLocationId:"VAN-1",lines:[{...cable,rollId,quantity:50}]}}});
  assert.equal(reply.status,403);
  assert.equal(db.stores.get("inventoryTransfers").size,0);
  assert.equal(balance(db,"WH-MAIN").reserved,0);
});

test("individual roll lines share a single transfer, allow loose metres and retain independent movement identities", async () => {
  const {db,api,cable,count,item,issue} = cableFixture(7.5);
  await count([50,50,100],207.5);
  const [a,b,c] = (await item()).rolls;
  const dispatch = {requestId:"multi-ship",sourceLocationId:"WH-MAIN",destinationLocationId:"VAN-1",rollLineMode:"individual",
    lines:[{...cable,rollId:a.id,quantity:50},{...cable,quantity:2.5},{...cable,rollId:b.id,quantity:50},
      {...cable,rollId:c.id,quantity:100}]};
  const create = patch => api.createTransfer({...dispatch,...patch},actor);
  await assert.rejects(create({lines:[dispatch.lines[0],dispatch.lines[0]]}),{code:"invalid_request"});
  await assert.rejects(create({lines:[dispatch.lines[0],{...dispatch.lines[3],quantity:90}]}),{code:"invalid_request"});
  await assert.rejects(create({lines:[dispatch.lines[0],{...cable,quantity:8}]}),{code:"insufficient_stock"});
  assert.equal(stock(db).reserved,0);
  const cancel = await create({requestId:"cancel-multi"});
  assert.equal(stock(db).reserved,202.5);
  await api.cancelTransfer({requestId:"cancel-pack",transferId:cancel.transfer.id},actor);
  assert.equal(stock(db).reserved,0);
  assert.ok((await item()).rolls.every(r => !r.reservationId));
  const {transfer} = await create();
  assert.equal((await create()).replayed,true);
  await assert.rejects(create({lines:dispatch.lines.slice(0,-1)}),{code:"idempotency_conflict"});
  await assert.rejects(create({assignedPickupName:"Otra persona"}),{code:"idempotency_conflict"});
  assert.equal(new Set(transfer.lines.map(l => l.lineId)).size,4);
  const leg = {requestId:"multi-leg",transferId:transfer.id,
    lines:transfer.lines.map(l => ({lineId:l.lineId,quantity:l.requestedQuantity}))};
  await assert.rejects(api.pickupTransfer({...leg,lines:undefined},actor),{code:"invalid_request"});
  await assert.rejects(api.pickupTransfer({...leg,lines:leg.lines.slice(1)},actor),{code:"invalid_request"});
  await api.pickupTransfer(leg,actor);
  assert.equal((await api.pickupTransfer(leg,actor)).replayed,true);
  assert.equal(stock(db).onHand,5);
  assert.equal(stock(db).inTransitRollCount,3);
  assert.equal((await item()).inTransit,202.5);
  assert.equal((await item()).companyOnHand,207.5);
  await assert.rejects(api.receiveTransfer({...leg,lines:[{...leg.lines[0],quantity:10},...leg.lines.slice(1)]},actor),
    {code:"invalid_request"});
  await api.receiveTransfer(leg,actor);
  assert.equal((await api.receiveTransfer(leg,actor)).replayed,true);
  assert.equal(stock(db).inTransitRollCount,0);
  assert.equal(stock(db).balances["VAN-1"].onHand,202.5);
  assert.deepEqual((await item()).rolls.map(r=>r.id),[a.id,b.id,c.id]);
  assert.equal((await issue(a.id,10,"cut-after-multi")).movement.rollRemaining,40);
  assert.deepEqual((await item()).rolls.map(r=>r.remaining),[40,50,100]);
});

function incidentApi(db, enabled = true) {
  const api = createInventoryApi({ db, commercialEnabled: enabled, verifyIdToken: async () => ({uid:actor.uid}) });
  const send = (data, actorOverride = actor) => api.execute({action:"record_inventory_incident", data, actor:actorOverride});
  const lookup = data => api.execute({action:"lookup_inventory_reference", data, actor});
  return { api, send, lookup };
}
const privateStockLedger = "commercialWorkspaces/DEMAC/stockReplenishmentEvents";
const saleTrace = {
  itemId:"prod-12k", itemKind:"product", locationId:"WH-MAIN", requestId:"incident-test-001",
  quantity:1, expectedOnHand:3, reason:"Daño físico verificado", type:"stock_damage",
};

test("nonbillable incidents check current permissions, expected balances, reasons, units, and exact replay", async () => {
  const seed = productSeed(3, 0);
  seed.commercialProductStock["prod-12k"].balances["WH-MAIN"].reserved = 2;
  const db = makeDb(seed);
  const { send } = incidentApi(db);
  await assert.rejects(incidentApi(db,false).send(saleTrace),{code:"permission_denied"});
  await assert.rejects(send(saleTrace,{...actor, role:"admin"}),{code:"permission_denied"});
  await assert.rejects(send({...saleTrace,expectedOnHand:4}),{code:"stock_changed"});
  await assert.rejects(send({...saleTrace,quantity:2}),{code:"insufficient_stock"});
  await assert.rejects(send({...saleTrace,reason:"  "}),{code:"invalid_request"});
  await assert.rejects(send({...saleTrace,quantity:0.1}),{code:"invalid_request"});
  assert.equal(db.stores.get("inventoryMovements").size,0);
  const {movement} = await send(saleTrace);
  assert.equal(movement.billable,false);
  assert.equal(movement.previousOnHand,3);
  assert.equal(movement.resultingOnHand,2);
  assert.equal(movement.performedById,actor.uid);
  assert.equal((await send(saleTrace)).replayed,true);
  await assert.rejects(send({...saleTrace,type:"stock_waste"}),{code:"idempotency_conflict"});
  await db.collection("users").doc(actor.uid).set({active:false,role:actor.role});
  await assert.rejects(send(saleTrace),{code:"permission_denied"});
  assert.equal(db.stores.get("inventoryMovements").size,1);
  assert.equal(db.stores.get(privateStockLedger).get(movement.id).costCents,null);
  assert.equal(balance(db,WAREHOUSE_LOCATION_ID).onHand,2);
});

test("audited count rejects changed payload and unexplained correction", async () => {
  const db = makeDb(productSeed(3,0));
  const { api } = incidentApi(db);
  const input = { requestId:"verified-count-001",itemKind:"product",itemId:"prod-12k",locationId:"WH-MAIN",
    expectedOnHand:3,onHand:4,minimum:0,target:0 };
  await assert.rejects(api.updateLocationInventoryState(input,actor), {code:"invalid_request"});
  const changed = {...input,reason:"Conteo de control con almacén"};
  const event = (await api.updateLocationInventoryState(changed,actor)).movement;
  assert.equal(event.reason,changed.reason);
  assert.equal((await api.updateLocationInventoryState(changed,actor)).replayed,true);
  await assert.rejects(api.updateLocationInventoryState({...changed,reason:"Otra razón"},actor),{code:"idempotency_conflict"});
  await assert.rejects(api.updateLocationInventoryState({...changed,expectedOnHand:4},actor),{code:"idempotency_conflict"});
});

test("waste is an independent cut, never part of the 8 m customer delivery and never from reserved stock", async () => {
  const { db, count, item, ship, move } = cableFixture();
  await count([50],50);
  const rollId = (await item()).rolls[0].id;
  await move(rollId,50,"hold-test");
  const { send } = incidentApi(db);
  const waste = {...saleTrace,type:"stock_waste",rollId,quantity:2,expectedOnHand:50,reason:"Recorte de cable"};
  await assert.rejects(send(waste),{code:"insufficient_stock"});
  const transfer = [...db.stores.get("inventoryTransfers").values()][0];
  const cancel = apiFor(db);
  await cancel.cancelTransfer({requestId:"release-test",transferId:transfer.id}, actor);
  await ship(rollId,50,"cable-on-van");
  const sku = saleTrace.itemId;
  const stock = db.stores.get("commercialProductStock").get(sku);
  stock.balances["VAN-1"].onHand = stock.onHand = stock.rolls[0].remaining = 42;
  await db.collection("commercialWorkspaces/DEMAC/stockReplacementCosts").doc("product-"+sku).set({unitCostCents:500,bucket:"materials"});
  await db.collection("inventoryMovements").doc("demo-delivery").set({
    type:"commercial_reservation_committed", id:"demo-delivery", itemKind:"product", itemId:sku, rollId,
    sourceLocationId:"VAN-1", quantity:8, saleId:"INV-DEMO", occurredAt:"2026-12-14T14:00:00Z",
  });
  const cut = {...waste,locationId:"VAN-1",originalMovementId:"demo-delivery",expectedOnHand:42};
  await assert.rejects(send({...cut,rollId:"wrong-roll"}),{code:"invalid_request"});
  const {movement} = await send(cut);
  assert.equal(movement.rollRemaining,40);
  assert.equal((await send(cut)).replayed,true);
  assert.equal((await item()).balances["VAN-1"].onHand,40);
  const cost = db.stores.get(privateStockLedger).get(movement.id);
  assert.deepEqual([cost.costCents,cost.amountCents],[1000,1000]);
  assert.equal(movement.originalSaleId,"INV-DEMO");
  assert.equal(db.stores.get("inventoryMovements").get("demo-delivery").quantity,8);
});

test("van losses preserve the dispatch cost without a second funding need", async () => {
  const seed = productSeed(3,0);
  const prefix = "commercialWorkspaces/DEMAC/";
  seed[prefix+"stockReplacementCosts"] = {"product-prod-12k":{bucket:"equipment",unitCostCents:8950}};
  const db = makeDb(seed);
  const { api,send } = incidentApi(db);
  const {transfer} = await api.createTransfer({requestId:"ship-van-001",sourceLocationId:"WH-MAIN",destinationLocationId:"VAN-1",
    lines:[{itemKind:"product",itemId:"prod-12k",quantity:2}]},actor);
  await api.pickupTransfer({requestId:"ship-van-002",transferId:transfer.id},actor);
  await api.receiveTransfer({requestId:"ship-van-003",transferId:transfer.id},actor);
  const loss = await send({...saleTrace,type:"stock_loss",locationId:"VAN-1",expectedOnHand:2});
  const ledger = db.stores.get(privateStockLedger);
  assert.equal(ledger.get(loss.movement.id).costCents,8950);
  assert.equal(ledger.get(loss.movement.id).amountCents,0);
  const use = await api.issueToWorkOrder({requestId:"van-job-001",itemKind:"product",itemId:"prod-12k",locationId:"VAN-1",workOrderId:"WO-1",quantity:1},actor);
  assert.equal(db.stores.get(prefix+"stockTransferValues").get(use.movement.id).costCents,8950);
  assert.equal(ledger.size,2);
  assert.equal([...ledger.values()].reduce((n,row) => n+row.amountCents,0),17900);
});

function traceableDelivery(quantity = 1, total = 10000) {
  const seed = productSeed(3,0);
  const original = {itemId:saleTrace.itemId,itemKind:"product",itemName:"Equipment",quantity,occurredAt:"2026-12-10T10:00:00Z"};
  seed.inventoryMovements = {
    receipt: {...original,id:"receipt",type:"supplier_purchase_receipt",expenseId:"BILL-001"},
    delivery: {...original,id:"delivery",type:"commercial_reservation_committed",saleId:"INV-001",occurredAt:"2026-12-12T10:00:00Z"},
  };
  seed[privateStockLedger] = {delivery:{...original,type:"commercial_reservation_committed",movementId:"delivery",saleId:"INV-001",matchedPhysicalCents:total,bucket:"equipment"}};
  return makeDb(seed);
}
test("equipment receipt, documented warranty, delivery and inspected return preserve the same serial", async () => {
  const db = traceableDelivery();
  const {send,lookup} = incidentApi(db);
  const registration = {...saleTrace,serial:"ABC-001",type:"serial_registration",reason:"Factura proveedor verificada",
    originalMovementId:"receipt",warrantyUntil:"2027-12-10"};
  await assert.rejects(send({...registration,warrantyUntil:"2027-02-29"}), {code:"invalid_request"});
  await send(registration);
  await assert.rejects(send({...registration,requestId:"another-receipt"}), {code:"serial_conflict"});
  const delivered = {...registration,serial:"abc-001",requestId:"serial-demo-delivery",originalMovementId:"delivery",warrantyUntil:"2028-12-12"};
  await send(delivered);
  assert.equal((await lookup({movementId:"delivery"})).movement.registeredSerials,1);
  const traced = (await lookup({itemId:registration.itemId,serial:registration.serial})).serial;
  assert.deepEqual([traced.status,traced.saleId,traced.receiptId,traced.supplierWarrantyUntil,traced.warrantyUntil],
    ["delivered","INV-001","receipt","2027-12-10","2028-12-12"]);
  assert.equal(balance(db,WAREHOUSE_LOCATION_ID).onHand,3);
  const returned = {...saleTrace,requestId:"return-demo-01",type:"customer_return",originalMovementId:"delivery",inspected:true};
  await assert.rejects(send(returned),{code:"quantity_conflict"});
  await assert.rejects(send({...returned,serial:"OTHER"}),{code:"serial_conflict"});
  const serialReturn = {...returned,serial:registration.serial};
  await assert.rejects(send({...serialReturn,inspected:false}),{code:"invalid_request"});
  const saved = await send(serialReturn);
  assert.equal((await send(serialReturn)).replayed,true);
  assert.equal((await lookup({itemId:registration.itemId,serial:registration.serial})).serial.status,"returned");
  assert.equal(db.stores.get(privateStockLedger).get(saved.movement.id).costCents,-10000);
  assert.equal((await lookup({movementId:"delivery"})).movement.lastReturnId,saved.movement.id);
  assert.equal((await lookup({movementId:saved.movement.id})).movement.originalMovementId,"delivery");
  assert.equal(balance(db,WAREHOUSE_LOCATION_ID).onHand,4);
  assert.doesNotMatch(JSON.stringify(saved),/amountCents|costCents|matchedPhysicalCents/);
  await assert.rejects(send({...returned,expectedOnHand:4,requestId:"return-demo-02"}),{code:"quantity_conflict"});
});
test("returns reverse cumulative historical cost to the cent across separate requests",async()=>{
  const db = traceableDelivery(3,100);
  const {send} = incidentApi(db);
  const costs = [];
  for (let index=0;index<3;index++) {
    const row = await send({...saleTrace,expectedOnHand:3+index,requestId:"partial-00"+index,
      type:"customer_return",originalMovementId:"delivery",inspected:true});
    costs.push(db.stores.get(privateStockLedger).get(row.movement.id).amountCents);
  }
  assert.deepEqual(costs,[-33,-34,-33]);
  await assert.rejects(send({...saleTrace,expectedOnHand:6,requestId:"over-return",
    type:"customer_return",originalMovementId:"delivery",inspected:true}),{code:"quantity_conflict"});
});

test("a return cannot recreate a missing card, convert legacy stock or normalize corrupt reservations", async () => {
  for(const broken of [null, {productId:saleTrace.itemId,onHand:3}, {version:2,balances:{"LEGACY-UNASSIGNED":{onHand:3}}},
      {version:2,balances:{"WH-MAIN":{onHand:0,reserved:1}}}]) {
    const db=traceableDelivery();
    const store=db.stores.get("commercialProductStock");
    if (broken) store.set(saleTrace.itemId,broken);
    else store.delete(saleTrace.itemId);
    const {send}=incidentApi(db);
    await assert.rejects(send({...saleTrace,expectedOnHand:0,type:"customer_return",originalMovementId:"delivery",inspected:true}),
      {code:"stock_changed"});
    assert.equal(db.stores.get("inventoryMovements").size,2);
    assert.equal(db.stores.get(privateStockLedger).size,1);
  }
});
