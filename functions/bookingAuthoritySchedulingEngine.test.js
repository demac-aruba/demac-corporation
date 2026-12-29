const test = require("node:test");
const assert = require("node:assert/strict");
const { BOOKING_ERROR_CODES } = require("./bookingAuthorityCore");
const { normalizeRouteConfig } = require("./bookingSchedulingPrimitives");
const {
  CANONICAL_SCHEDULING_ENGINE_VERSION,
  buildAllocationPlan,
  exactPreset,
  generateCanonicalOptions,
  parseStructuredTimeConstraint,
  resolveWorkScope,
  serviceIdForRequest,
  singleWork,
  supportStartTimes,
  timeAllowed,
} = require("./bookingAuthoritySchedulingEngine");

const legacyStandardPreset = {
  id: "standard_service",
  label: "Servicio estándar",
  kind: "service",
  durationMinutesPerUnit: 60,
};

const canonicalStandardService = {
  id: "s1",
  name: "Servicio estándar",
  itemType: "Servicio",
  active: true,
  featured: true,
  durationMinutes: 60,
  serviceDefinition: {
    version: 1,
    bookingCode: "standard_service",
    duration: { minutes: 60 },
  },
};

const canonicalInstallation = {
  id: "s-install",
  name: "Standard Installation",
  itemType: "Servicio",
  active: true,
  featured: true,
  durationMinutes: 120,
  serviceDefinition: {
    version: 1,
    bookingCode: "standard_installation",
    duration: { minutes: 120 },
  },
};

const workshopCoating = {
  id: "s-coating",
  name: "Workshop coating",
  itemType: "Servicio",
  active: true,
  durationMinutes: 0,
  basePrice: 55,
  serviceDefinition: { version: 1, bookingCode: "coat_workshop", workshopOnly: true, duration: { minutes: 0 } },
};

const canonicalOther = {
  id: "s-other",
  name: "Other",
  itemType: "Servicio",
  active: true,
  featured: true,
  durationMinutes: 60,
  serviceDefinition: {
    version: 1,
    bookingCode: "other",
    duration: { minutes: 60 },
  },
};

function bookingRequest(overrides = {}) {
  return {
    customerId: "c1",
    propertyId: "p1",
    workLines: [{
      id: "w1",
      presetId: "standard_service",
      serviceId: "s1",
      quantity: 2,
    }],
    constraints: {},
    ...overrides,
  };
}

function schedulingData({ canonical = true } = {}) {
  return {
    workOrders: [],
    services: canonical ? [canonicalStandardService, canonicalInstallation, canonicalOther] : [{ id: "s1", name: "Servicio estándar" }],
    properties: [{ id: "p1", clientId: "c1", address: "Wayaca 217", operationalZone: "Oranjestad Este" }],
    clients: [{ id: "c1", name: "Test Customer" }],
    vans: [
      { id: "VAN-1", name: "Van 1", active: true, responsibleStaffId: "driver-1" },
      { id: "VAN-2", name: "Van 2", active: true, responsibleStaffId: "driver-2" },
      { id: "VAN-3", name: "Van 3", active: true, responsibleStaffId: "driver-3" },
    ],
    staffProfiles: [
      { id: "driver-1", active: true, availability: "Disponible", canDriveVan: true },
      { id: "driver-2", active: true, availability: "Disponible", canDriveVan: true },
      { id: "driver-3", active: true, availability: "Disponible", canDriveVan: true },
    ],
    dailyVanAssignments: [],
    staffAbsences: [],
    calendarClosures: [],
    vanHalfDaySchedules: [],
    businessSettings: [{
      id: "appointment-work-presets",
      presets: [
        { ...legacyStandardPreset },
        {
          id: "deep_cleaning",
          label: "Deep cleaning",
          kind: "service",
          durationMinutesPerUnit: 120,
        },
      ],
    }, {
      id: "business-calendar",
      closedWeekdays: [0],
    }],
  };
}

function fourVanSchedulingData() {
  const data = schedulingData();
  data.vans.push({
    id: "VAN-4",
    name: "Van 4",
    active: true,
    responsibleStaffId: "driver-4",
  });
  data.staffProfiles.push({
    id: "driver-4",
    active: true,
    availability: "Disponible",
    canDriveVan: true,
  });
  return data;
}

function sixInstallationRequest() {
  return bookingRequest({
    workLines: [{
      id: "installation",
      presetId: "standard_installation",
      serviceId: "s-install",
      quantity: 6,
    }],
    constraints: { requestedDate: "2098-12-22" },
  });
}

function assignmentPair(option) {
  const primary = option.assignments.find((assignment) => assignment.role === "primary");
  const support = option.assignments.find((assignment) => assignment.role === "support");
  return `${primary?.vanId || ""}+${support?.vanId || ""}`;
}

function exactTargetRequest(quantity) {
  return bookingRequest({
    workLines: [{ id: "w1", presetId: "standard_service", serviceId: "s1", quantity }],
    constraints: { requestedDate: "2098-12-22", requestedTime: "08:30" },
  });
}

function supportTimes(result) {
  return new Set(result.options.map((option) => option.assignments.find((assignment) => assignment.role === "support")?.time).filter(Boolean));
}

test("canonical scheduling engine has an explicit version", () => {
  assert.equal(CANONICAL_SCHEDULING_ENGINE_VERSION, 10);
});

test("same-day past targets remain unavailable unless backdating was explicitly acknowledged", () => {
  const data = schedulingData();
  const request = bookingRequest({
    workLines: [{ id: "w1", presetId: "standard_service", serviceId: "s1", quantity: 3 }],
    constraints: { requestedDate: "2026-09-01", requestedTime: "08:30" },
  });
  const args = {
    request,
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2026-09-01",
    currentTime: "12:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
  };

  assert.equal(generateCanonicalOptions(args).options.length, 0);
  const backdated = generateCanonicalOptions({ ...args, allowBackdating: true });
  assert.equal(backdated.options.length, 1);
  assert.equal(backdated.options[0].date, "2026-09-01");
  assert.equal(backdated.options[0].time, "08:30");
  assert.equal(backdated.options[0].assignments[0].slots, 3);
});

test("exact required target evaluates tomorrow without a search-horizon dependency", () => {
  const data = schedulingData();
  const requestedDate = "2026-09-02";
  const result = generateCanonicalOptions({
    request: bookingRequest({
      constraints: { requestedDate, requestedTime: "08:30" },
    }),
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2026-09-01",
    currentTime: "12:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
  });

  assert.equal(result.options.length, 1, JSON.stringify(result));
  assert.equal(result.options[0].date, requestedDate);
  assert.equal(result.options[0].time, "08:30");
  assert.equal(result.options[0].assignments[0].vanId, "VAN-1");
});

test("acknowledged backdating searches the exact prior date and still rejects historical conflicts", () => {
  const data = schedulingData();
  const request = bookingRequest({
    workLines: [{ id: "w1", presetId: "standard_service", serviceId: "s1", quantity: 3 }],
    constraints: { requestedDate: "2026-08-31", requestedTime: "08:30" },
  });
  const args = {
    request,
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2026-09-01",
    currentTime: "12:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
    allowBackdating: true,
  };

  const available = generateCanonicalOptions(args);
  assert.equal(available.options.length, 1);
  assert.equal(available.options[0].date, "2026-08-31");

  const conflicting = generateCanonicalOptions({
    ...args,
    data: {
      ...data,
      workOrders: [{
        id: "WO-HISTORICAL",
        date: "2026-08-31",
        time: "09:30",
        vanId: "VAN-1",
        status: "Confirmada",
        scheduledSlots: 1,
      }],
    },
  });
  assert.equal(conflicting.options.length, 0);
});

test("backdating does not override canonical calendar closures", () => {
  const data = schedulingData();
  const request = bookingRequest({
    constraints: { requestedDate: "2026-08-31", requestedTime: "08:30" },
  });
  data.businessSettings = data.businessSettings.map((setting) => setting.id === "business-calendar"
    ? { ...setting, closedWeekdays: [1] }
    : setting);
  const result = generateCanonicalOptions({
    request,
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2026-09-01",
    currentTime: "12:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
    allowBackdating: true,
  });
  assert.equal(result.options.length, 0);
});

test("single-work helper still rejects mixed work for operations that require one work type", () => {
  assert.throws(
    () => singleWork({
      ...bookingRequest(),
      workLines: [
        ...bookingRequest().workLines,
        { presetId: "standard_installation", serviceId: "s-install", quantity: 1 },
      ],
    }),
    (error) => error.code === BOOKING_ERROR_CODES.INVALID_REQUEST,
  );
});

test("mixed appointment work resolves into one trusted combined workload", () => {
  const data = schedulingData();
  const request = bookingRequest({
    workLines: [
      { id: "service", presetId: "standard_service", serviceId: "s1", quantity: 2 },
      { id: "install", presetId: "standard_installation", serviceId: "s-install", quantity: 1 },
    ],
    constraints: { requestedDate: "2098-12-22", requestedTime: "08:30" },
  });
  const scope = resolveWorkScope(request, data);
  assert.equal(scope.items.length, 2);
  assert.equal(scope.totalQuantity, 3);
  assert.equal(scope.totalDurationMinutes, 240);
  assert.equal(scope.singleType, false);

  const result = generateCanonicalOptions({
    request,
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2098-12-21",
    currentTime: "07:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
  });
  assert.equal(result.reason, "available");
  assert.equal(result.options.length, 1);
  assert.equal(result.options[0].assignments.length, 1);
  assert.equal(result.options[0].assignments[0].durationMinutes, 240);
  assert.equal(result.options[0].workItems.length, 2);
  assert.equal(result.options[0].durationMode, "mixed");
});

test("Other requires and uses a manual scheduled duration without changing the catalog duration", () => {
  const data = schedulingData();
  const request = bookingRequest({
    workLines: [{ id: "other-work", presetId: "other", serviceId: "s-other", quantity: 1, manualDurationMinutes: 210 }],
  });
  const scope = resolveWorkScope(request, data);
  assert.equal(scope.totalDurationMinutes, 210);
  assert.equal(scope.workItems[0].durationMode, "manual");
  assert.equal(scope.workItems[0].durationMinutes, 210);
  assert.equal(data.services.find((item) => item.id === "s-other").durationMinutes, 60);

  assert.throws(
    () => resolveWorkScope(bookingRequest({ workLines: [{ id: "other", presetId: "other", serviceId: "s-other", quantity: 1 }] }), data),
    (error) => error.code === BOOKING_ERROR_CODES.INVALID_REQUEST,
  );
  assert.throws(
    () => resolveWorkScope(bookingRequest({ workLines: [{ id: "service", presetId: "standard_service", serviceId: "s1", quantity: 1, manualDurationMinutes: 90 }] }), data),
    (error) => error.code === BOOKING_ERROR_CODES.INVALID_REQUEST,
  );
});

test("canonical service catalog overrides legacy duration while Scheduling owns allocation", () => {
  const data = schedulingData();
  data.businessSettings[0].presets[0].durationMinutesPerUnit = 90;
  const preset = exactPreset(data, { presetId: "standard_service", serviceId: "s1" });
  assert.equal(preset.source, "service_catalog");
  assert.equal(preset.serviceId, "s1");
  assert.equal(preset.durationMinutesPerUnit, 60);
  assert.equal(preset.durationMode, "per_unit");
  assert.equal(preset.allocation, undefined);
});

test("stale allocation metadata on a service cannot override Scheduling policy", () => {
  const data = schedulingData();
  data.services[0] = {
    ...data.services[0],
    serviceDefinition: {
      ...data.services[0].serviceDefinition,
      quantityUnit: "ac_unit",
      duration: { mode: "fixed", minutes: 60 },
      allocation: { mode: "single_van", supportSelection: "none" },
    },
  };
  const preset = exactPreset(data, { presetId: "standard_service", serviceId: "s1" });
  const plan = buildAllocationPlan(8, preset.durationMinutesPerUnit, 4, preset, {});
  assert.equal(preset.durationMode, "per_unit");
  assert.equal(preset.allocation, undefined);
  assert.equal(plan.length, 2);
  assert.equal(plan[0].quantity, 7);
  assert.equal(plan[1].quantity, 1);
});

test("legacy appointment presets remain a temporary fallback for unmigrated services", () => {
  const preset = exactPreset(schedulingData({ canonical: false }), { presetId: "standard_service", serviceId: "s1" });
  assert.equal(preset.source, "appointment_work_presets");
  assert.equal(preset.durationMinutesPerUnit, 60);
  assert.throws(
    () => exactPreset(schedulingData({ canonical: false }), { presetId: "not-configured", serviceId: "missing" }),
    (error) => error.code === BOOKING_ERROR_CODES.INVALID_REQUEST,
  );
});

test("workshop charges cannot reserve time through an explicit service, code or legacy lookup", () => {
  const data = schedulingData();
  data.services.push(workshopCoating);
  data.businessSettings[0].presets.push(
    { id: "coat_workshop", label: "Legacy preset" },
    { id: "legacy_id", serviceId: workshopCoating.id },
    { id: "legacy_label", label: workshopCoating.name },
  );
  for (const line of [
    { serviceId: workshopCoating.id, presetId: "standard_service" },
    { serviceId: workshopCoating.id, presetId: "coat_workshop" },
    { serviceId: "coat_workshop", presetId: "standard_service" },
    { serviceId: "missing", presetId: "legacy_id" },
    { presetId: "coat_workshop" }, { presetId: "legacy_id" }, { presetId: "legacy_label" },
  ]) {
    assert.throws(() => resolveWorkScope(bookingRequest({ workLines: [
      { presetId: "standard_installation", quantity: 1 }, { ...line, quantity: 1 },
    ] }), data), { code: BOOKING_ERROR_CODES.INVALID_REQUEST });
  }
  assert.equal(serviceIdForRequest({ workLines: [{ serviceId: workshopCoating.id }] }, {}, data.services), "");
});

test("exact visit IDs survive workshop code and label collisions in legacy scheduling and operational moves", () => {
  const line = { serviceId: "maintenance", presetId: "regular_inspection", quantity: 1 };
  const request = bookingRequest({ workLines: [line] });
  const legacy = { id: line.serviceId, name: "Inspection" };
  const scheduled = { ...canonicalStandardService, ...legacy, serviceDefinition: {
    ...canonicalStandardService.serviceDefinition, bookingCode: "maint_visit",
  } };
  const businessSettings = [{ id: "appointment-work-presets", presets: [
    { id: line.presetId, label: legacy.name, durationMinutesPerUnit: 90 },
  ] }];
  for (const active of [true, false]) for (const bookingCode of [line.serviceId, line.presetId]) {
    const coating = { ...workshopCoating, active, name: legacy.name,
      serviceDefinition: { ...workshopCoating.serviceDefinition, bookingCode } };
    for (const visit of [legacy, scheduled]) for (const services of [[coating, visit], [visit, coating]]) {
      const scope = resolveWorkScope(request, { services, businessSettings });
      assert.equal(scope.workItems[0].serviceId, line.serviceId);
      assert.equal(scope.totalDurationMinutes, visit === legacy ? 90 : 60);
      assert.equal(serviceIdForRequest(request, scope.singlePreset, services), line.serviceId);
      assert.equal(serviceIdForRequest(request, {}, services), line.serviceId);
      assert.throws(() => exactPreset({ services, businessSettings }, { ...line, serviceId: coating.id }),
        { code: BOOKING_ERROR_CODES.INVALID_REQUEST });
    }
  }
});

test("an independent Scheduling Work Type keeps its own time and never inherits a workshop service by name", () => {
  const data = schedulingData();
  data.services.push(workshopCoating);
  data.businessSettings[0].workTypesVersion = 2;
  data.businessSettings[0].presets.push({ id: "coat_workshop", label: workshopCoating.name, durationMinutesPerUnit: 90 });
  const request = bookingRequest({ workLines: [{ presetId: "coat_workshop", quantity: 1 }] });
  const scope = resolveWorkScope(request, data);
  assert.equal(scope.totalDurationMinutes, 90);
  assert.equal(scope.singlePreset.source, "scheduling_work_types");
  assert.equal(scope.workItems[0].serviceId, "");
  assert.equal(serviceIdForRequest(request, scope.singlePreset, data.services), "");
});

test("a two-hour installation keeps two slots when charging for a workshop service separately", async () => {
  const data = schedulingData();
  data.services.push(workshopCoating);
  const result = generateCanonicalOptions({
    request: bookingRequest({
      workLines: [{ presetId: "standard_installation", quantity: 1 }],
      constraints: { requestedDate: "2026-09-02", requestedTime: "08:30" },
    }),
    property: data.properties[0], data, routeConfig: normalizeRouteConfig(),
    today: "2026-09-01", requiredPrimaryVanId: "VAN-1", requireRequestedTarget: true,
  });
  const [option] = result.options;
  assert.equal(option.assignments[0].slots, 2);
  assert.equal(option.endTime, "10:30");
  await confirmSeparateCharge(option, workshopCoating, 2, 11000);
});

async function confirmSeparateCharge(option, service, quantity, expectedCents) {
  const { TransactionalFirestore } = require("./test-support/transactionalFirestore");
  const { createAppointmentCharges } = require("./appointmentCharges");
  const now = new Date("2026-09-02T14:30:00Z");
  const workOrder = { status: "Confirmada", scheduledSlots: option.assignments[0].slots, appointmentWorkItems: option.workItems };
  const db = new TransactionalFirestore({
    "users/office": { active: true, role: "office" },
    ["services/" + service.id]: service,
    "appointments/apt": { customerId: "c1", propertyId: "p1", status: "confirmed", workOrderIds: ["wo"], assignments: option.assignments },
    "workOrders/wo": workOrder,
    "appointments/apt/chargeEditing/current": {
      ownerId: "office", sessionId: "fixture-session-0000000001", token: "fixture-token", expiresAtMs: now.getTime() + 90000,
    },
  });
  const charges = createAppointmentCharges({ db, clock: () => now });
  const lines = [{ id: "extra-line", serviceId: service.id, quantity }];
  const { quote } = await charges.execute({ action: "quote_appointment_charges", uid: "office", data: { lines } });
  assert.equal(quote.totalCents, expectedCents);
  await charges.execute({ action: "finalize_appointment_charges", uid: "office", data: {
    appointmentId: "apt", editSessionId: "fixture-session-0000000001", editToken: "fixture-token",
    expectedVersion: 0, requestId: "installation-extra-charge-test", scopeReviewed: true, lines, quoteToken: quote.quoteToken,
  } });
  assert.equal(db.read("appointments/apt").jobCharges.final.totalCents, expectedCents);
  assert.deepEqual(db.read("appointments/apt").assignments, option.assignments);
  assert.deepEqual(db.read("workOrders/wo"), workOrder);
}

test("separately priced removal preserves standard and elevated installation slots", async () => {
  const data = schedulingData();
  const removal = {
    id: "s-removal", name: "Old AC Removal", itemType: "Servicio", active: true, featured: false,
    basePrice: 75, durationMinutes: 0,
    serviceDefinition: { version: 1, bookingCode: "old_ac_removal", includedInInstallation: true, duration: { minutes: 0 } },
  };
  data.services.push(removal);
  assert.throws(() => exactPreset(data, { serviceId: removal.id, presetId: "standard_service" }),
    { code: BOOKING_ERROR_CODES.INVALID_REQUEST });
  for (const [presetId, slots, price] of [
    ["standard_installation", 2, 75], ["second_floor_installation", 3, 100],
    ["third_floor_installation", 3, 125], ["rooftop_installation", 3, 100],
  ]) {
    const request = bookingRequest({
      workLines: [{ presetId, quantity: 1 }],
      constraints: { requestedDate: "2026-09-02", requestedTime: "08:30" },
    });
    const { options: [option] } = generateCanonicalOptions({
      request, property: data.properties[0], data, routeConfig: normalizeRouteConfig(),
      today: "2026-09-01", requiredPrimaryVanId: "VAN-1", requireRequestedTarget: true,
    });
    assert.equal(option.assignments[0].slots, slots);
    assert.equal(option.endTime, slots === 2 ? "10:30" : "11:30");
    await confirmSeparateCharge(option, { ...removal, basePrice: price }, 1, price * 100);
  }
});

test("support start candidates are broad and physical capacity decides which ones actually fit", () => {
  assert.deepEqual(
    supportStartTimes(1),
    ["08:30", "09:30", "10:30", "11:30", "13:30", "14:30", "15:30"],
  );
  assert.deepEqual(
    supportStartTimes(4),
    ["08:30", "09:30", "10:30", "11:30", "13:30", "14:30", "15:30"],
  );
  assert.deepEqual(supportStartTimes(7), []);
});

test("Scheduling policy uses one primary van through seven Standard Services and one support van above seven", () => {
  const preset = exactPreset(schedulingData(), { presetId: "standard_service", serviceId: "s1" });

  assert.deepEqual(
    buildAllocationPlan(2, 60, 4, preset, {}),
    [{
      quantity: 2,
      durationMinutes: 120,
      slots: 2,
      fullDay: false,
      role: "primary",
      timePolicy: "candidate",
    }],
  );

  const six = buildAllocationPlan(6, 60, 4, preset, {});
  assert.equal(six.length, 1);
  assert.equal(six[0].quantity, 6);
  assert.equal(six[0].slots, 6);
  assert.equal(six[0].durationMinutes, 360);
  assert.equal(six[0].fullDay, false);

  const seven = buildAllocationPlan(7, 60, 4, preset, {});
  assert.equal(seven.length, 1);
  assert.equal(seven[0].quantity, 7);
  assert.equal(seven[0].fullDay, true);
  assert.equal(seven[0].fixedTime, "08:30");

  for (const quantity of [8, 9, 10, 11, 12, 13]) {
    const plan = buildAllocationPlan(quantity, 60, 4, preset, {});
    assert.equal(plan.length, 2, `expected ${quantity} units to use primary + support`);
    assert.equal(plan[0].quantity, 7);
    assert.equal(plan[0].role, "primary");
    assert.equal(plan[1].quantity, quantity - 7);
    assert.equal(plan[1].role, "support");
  }

  assert.deepEqual(
    buildAllocationPlan(14, 60, 4, preset, {}),
    [],
    "one support van cannot physically absorb seven additional one-hour executions in the six-slot operating day",
  );
});

test("a seven-unit same-property booking keeps the office-selected van as the full-day primary", () => {
  const data = schedulingData();
  const result = generateCanonicalOptions({
    request: exactTargetRequest(7),
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2098-12-21",
    currentTime: "07:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
  });

  assert.equal(result.reason, "available");
  assert.equal(result.options.length, 1);
  assert.equal(result.options[0].date, "2098-12-22");
  assert.equal(result.options[0].time, "08:30");
  assert.equal(result.options[0].assignments.length, 1);
  assert.equal(result.options[0].assignments[0].vanId, "VAN-1");
  assert.equal(result.options[0].assignments[0].quantity, 7);
  assert.equal(result.options[0].assignments[0].fullDay, true);
  assert.equal(result.options[0].endTime, "15:30");
  assert.equal(result.options[0].capacityEndTime, "16:30");
  assert.equal(result.options[0].assignments[0].endTime, "15:30");
  assert.equal(result.options[0].assignments[0].capacityEndTime, "16:30");
});

test("eight-unit support can arrive in any one-hour opening that actually exists", () => {
  const data = schedulingData();
  const result = generateCanonicalOptions({
    request: exactTargetRequest(8),
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2098-12-21",
    currentTime: "07:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
  });

  assert.equal(result.reason, "available");
  const times = supportTimes(result);
  assert.equal(times.has("08:30"), true);
  assert.equal(times.has("09:30"), true);
  assert.equal(times.has("10:30"), true);
  assert.equal(times.has("13:30"), true);
  assert.equal(times.has("14:30"), true);
  assert.equal(times.has("15:30"), true);
  assert.equal(times.has("11:30"), false, "11:30 is only an operational slot for a half-day van");
  const optionsBySupportVan = new Map();
  for (const option of result.options) {
    const support = option.assignments.find((assignment) => assignment.role === "support");
    if (!support) continue;
    const current = optionsBySupportVan.get(support.vanId) || [];
    current.push({ optionId: option.id, start: support.time, end: support.endTime });
    optionsBySupportVan.set(support.vanId, current);
  }
  const repeatedVanWindows = [...optionsBySupportVan.values()].find((windows) => windows.length > 1);
  assert.ok(repeatedVanWindows, "at least one support Van must expose multiple independently selectable windows");
  assert.equal(new Set(repeatedVanWindows.map((window) => window.optionId)).size, repeatedVanWindows.length);
  assert.equal(new Set(repeatedVanWindows.map((window) => `${window.start}|${window.end}`)).size, repeatedVanWindows.length);
});

test("fixed office target offers selectable support spots while preserving the eight-unit total", () => {
  const data = schedulingData();
  const result = generateCanonicalOptions({
    request: exactTargetRequest(8),
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2098-12-21",
    currentTime: "07:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
  });

  const splits = new Set();
  for (const option of result.options) {
    const primary = option.assignments.find((assignment) => assignment.role === "primary");
    const support = option.assignments.find((assignment) => assignment.role === "support");
    assert.ok(primary);
    assert.ok(support);
    assert.equal(primary.vanId, "VAN-1");
    assert.notEqual(support.vanId, "VAN-1");
    assert.equal(primary.quantity + support.quantity, 8);
    assert.equal(support.slots, support.quantity, "one-hour Standard Service support must reserve one canonical spot per unit");
    splits.add(`${primary.quantity}+${support.quantity}`);
  }

  assert.equal(splits.has("7+1"), true, "the current default allocation remains available");
  assert.equal(splits.has("6+2"), true, "the operator can reserve two support spots");
  assert.equal(splits.has("5+3"), true, "the operator can reserve three support spots when capacity allows");
});

test("eleven-unit Standard Service is not rejected by an arbitrary ten-unit ceiling", () => {
  const data = schedulingData();
  const result = generateCanonicalOptions({
    request: exactTargetRequest(11),
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2098-12-21",
    currentTime: "07:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
  });

  assert.equal(result.reason, "available");
  assert.ok(result.options.length > 0);
  for (const option of result.options) {
    assert.equal(option.assignments[0].vanId, "VAN-1");
    assert.equal(option.assignments[0].quantity, 7);
    const support = option.assignments.find((assignment) => assignment.role === "support");
    assert.ok(support);
    assert.equal(support.quantity, 4);
    assert.notEqual(support.vanId, "VAN-1");
  }
});

test("support alternatives skip occupied windows but preserve a later valid arrival", () => {
  const data = schedulingData();
  data.workOrders.push({
    id: "existing-v2-am",
    appointmentId: "appt-existing-v2-am",
    date: "2098-12-22",
    time: "08:30",
    vanId: "VAN-2",
    propertyId: "p1",
    status: "Confirmada",
    scheduledSlots: 1,
  });
  const result = generateCanonicalOptions({
    request: exactTargetRequest(9),
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2098-12-21",
    currentTime: "07:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
  });

  assert.equal(result.reason, "available");
  assert.equal(result.options.some((option) => option.assignments[1]?.vanId === "VAN-2" && option.assignments[1]?.time === "08:30"), false);
  assert.equal(result.options.some((option) => option.assignments[1]?.vanId === "VAN-2" && option.assignments[1]?.time === "09:30"), true);
});

test("explicit requested-date alternatives expose valid primary and support Van combinations for rescheduling", () => {
  const data = fourVanSchedulingData();
  const result = generateCanonicalOptions({
    request: sixInstallationRequest(),
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2098-12-21",
    currentTime: "07:00",
    includeRequestedDateAlternatives: true,
  });

  assert.equal(result.reason, "available");
  assert.equal(result.options.length, 12, "four available Vans must expose every ordered primary/support pair");
  assert.equal(result.options.every((option) => option.date === "2098-12-22"), true);
  assert.deepEqual(
    new Set(result.options.map((option) => option.assignments.find((assignment) => assignment.role === "primary")?.vanId)),
    new Set(["VAN-1", "VAN-2", "VAN-3", "VAN-4"]),
    "every operational Van must remain available as the primary assignment",
  );
  assert.deepEqual(
    new Set(result.options.map(assignmentPair)),
    new Set([
      "VAN-1+VAN-2", "VAN-1+VAN-3", "VAN-1+VAN-4",
      "VAN-2+VAN-1", "VAN-2+VAN-3", "VAN-2+VAN-4",
      "VAN-3+VAN-1", "VAN-3+VAN-2", "VAN-3+VAN-4",
      "VAN-4+VAN-1", "VAN-4+VAN-2", "VAN-4+VAN-3",
    ]),
    "rescheduling must preserve every viable ordered primary/support combination",
  );
  assert.equal(
    result.options.some((option) => assignmentPair(option) === "VAN-2+VAN-4"),
    true,
    "Van 2 primary with Van 4 support is a valid complete allocation and must remain selectable",
  );
  assert.equal(
    result.options.some((option) => assignmentPair(option) === "VAN-4+VAN-2"),
    true,
    "Van 4 must remain selectable as the primary assignment",
  );
});

test("normal option selection keeps the existing two-option client shortlist", () => {
  const data = fourVanSchedulingData();
  const result = generateCanonicalOptions({
    request: sixInstallationRequest(),
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2098-12-21",
    currentTime: "07:00",
  });

  assert.equal(result.options.length, 2);
  assert.equal(result.options.filter((option) => option.date === "2098-12-22").length, 1);
  assert.equal(assignmentPair(result.options[0]), "VAN-1+VAN-2");
  assert.notEqual(result.options[1].date, result.options[0].date);
});

test("required primary Van remains fixed when requested-date alternatives are enabled", () => {
  const data = fourVanSchedulingData();
  const result = generateCanonicalOptions({
    request: sixInstallationRequest(),
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2098-12-21",
    currentTime: "07:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
    includeRequestedDateAlternatives: true,
  });

  assert.equal(result.reason, "available");
  assert.ok(result.options.length > 1);
  assert.equal(
    result.options.every((option) => option.assignments.find((assignment) => assignment.role === "primary")?.vanId === "VAN-1"),
    true,
  );
  assert.deepEqual(
    new Set(result.options.map((option) => option.assignments.find((assignment) => assignment.role === "support")?.vanId)),
    new Set(["VAN-2", "VAN-3", "VAN-4"]),
  );
});

test("large fixed-primary booking fails cleanly when no support van is operationally available", () => {
  const data = schedulingData();
  data.vans = [data.vans[0]];
  data.staffProfiles = [data.staffProfiles[0]];
  const result = generateCanonicalOptions({
    request: exactTargetRequest(11),
    property: data.properties[0],
    data,
    routeConfig: normalizeRouteConfig(),
    today: "2098-12-21",
    currentTime: "07:00",
    requiredPrimaryVanId: "VAN-1",
    requireRequestedTarget: true,
  });
  assert.equal(result.options.length, 0);
  assert.equal(result.reason, "capacity");
});

test("time constraints accept canonical internal forms rather than customer-language parsing", () => {
  assert.deepEqual(
    parseStructuredTimeConstraint({ requestedTime: "14:30" }),
    { kind: "exact", time: "14:30" },
  );
  assert.deepEqual(
    parseStructuredTimeConstraint({ preferredTime: "afternoon" }),
    { kind: "afternoon", time: "" },
  );
  assert.deepEqual(
    parseStructuredTimeConstraint({ preferredTime: "from 13:00" }),
    { kind: "from", time: "13:00" },
  );
  assert.deepEqual(
    parseStructuredTimeConstraint({ preferredTime: "cliente dijo despues de almuerzo por favor" }),
    { kind: "", time: "" },
  );
  assert.equal(timeAllowed("13:30", { kind: "from", time: "13:00" }), true);
  assert.equal(timeAllowed("10:30", { kind: "from", time: "13:00" }), false);
});
