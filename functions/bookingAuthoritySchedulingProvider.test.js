const test = require("node:test");
const assert = require("node:assert/strict");
const { BOOKING_ERROR_CODES } = require("./bookingAuthorityCore");
const { CANONICAL_SCHEDULING_ENGINE_VERSION } = require("./bookingAuthoritySchedulingEngine");
const {
  BACKDATED_BOOKING_MODE,
  SCHEDULING_PROVIDER_VERSION,
  backdatingConfirmationRequired,
  backdatingIntent,
  buildCapacityLocks,
  buildWorkOrders,
  createSchedulingProvider,
  exactCustomerProperty,
  explicitOfficeRoutePolicy,
  operationalMoveDateAllowed,
  operationalMoveResult,
  routeConfigForPolicy,
  routeConfigFromSettings,
  requestedTargetPassed,
} = require("./bookingAuthoritySchedulingProvider");

function request() {
  return {
    customerId: "c1",
    propertyId: "p1",
    workLines: [{ id: "w1", presetId: "standard_service", serviceId: "s1", quantity: 2 }],
    constraints: { preferredTime: "afternoon" },
  };
}

function option() {
  return {
    id: "o1",
    date: "2098-12-20",
    time: "13:30",
    endTime: "15:30",
    address: "Wayaca 217",
    zone: "Oranjestad",
    presetId: "standard_service",
    presetLabel: "Servicio estándar",
    serviceId: "s1",
    durationMinutesPerUnit: 60,
    durationMode: "per_unit",
    serviceDefinitionVersion: 1,
    workItems: [{
      id: "w1",
      presetId: "standard_service",
      serviceId: "s1",
      label: "Servicio estándar",
      quantity: 2,
      durationMinutes: 120,
      durationMinutesPerUnit: 60,
      durationMode: "per_unit",
      serviceDefinitionVersion: 1,
    }],
    assignments: [{
      vanId: "V2",
      technicianIds: ["t1", "t2"],
      quantity: 2,
      durationMinutes: 120,
      slots: 2,
      fullDay: false,
    }],
  };
}

function operationalData(overrides = {}) {
  return {
    workOrders: [],
    services: [{ id: "s1", name: "Servicio estándar", durationMinutes: 60 }],
    properties: [{ id: "p1", clientId: "c1", address: "Wayaca 217", operationalZone: "Oranjestad" }],
    clients: [{ id: "c1", name: "Test Customer" }],
    vans: [{ id: "VAN-2", name: "Van 2", active: true }],
    staffProfiles: [],
    dailyVanAssignments: [],
    staffAbsences: [],
    calendarClosures: [],
    vanHalfDaySchedules: [],
    businessSettings: [{
      id: "appointment-work-presets",
      presets: [{ id: "standard_service", label: "Servicio estándar", durationMinutesPerUnit: 60, active: true }],
    }],
    ...overrides,
  };
}

function multiSupportData() {
  return operationalData({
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
    businessSettings: [{
      id: "appointment-work-presets",
      presets: [{ id: "standard_service", label: "Servicio estándar", durationMinutesPerUnit: 60, active: true }],
    }, {
      id: "business-calendar",
      closedWeekdays: [0],
    }],
  });
}

function schedulingDb(data, whereCalls = []) {
  const snapshot = (records = []) => ({
    docs: records.map(({ id, ...record }) => ({ id, data: () => record })),
  });
  return {
    collection(name) {
      const query = {
        doc(id) {
          return { async get() {
            const record = data[name]?.find(row => row.id === id);
            return { id, exists: Boolean(record), data: () => record };
          } };
        },
        where(field, operator, value) {
          whereCalls.push({ collection: name, field, operator, value });
          return query;
        },
        async get() { return snapshot(data[name]); },
      };
      return query;
    },
  };
}

const currentSchedule = { date: "2098-12-20", time: "08:30" };

test('transaction rejects a regular offer with crew captured before an atomic fleet move', async () => {
  const data = operationalData({
    vans: [{ id: 'legacy-2', name: 'Van 2', active: true, crewRevision: 'transfer', responsibleStaffId: 't1', regularHelperId: 'new-helper' }],
    staffProfiles: [{ id: 't1', active: true, canDriveVan: true }, { id: 'new-helper', active: true }],
  });
  const db = schedulingDb(data), provider = createSchedulingProvider({ db });
  const transaction = { get: ref => ref.get() };
  assert.deepEqual(await provider.validateTransaction({ transaction, db, request: request(), option: option(), appointmentId: 'new-booking' }), { available: false, reason: 'regular-crew-changed' });
  const refreshed = option();
  refreshed.assignments[0].technicianIds = ['t1', 'new-helper'];
  assert.equal((await provider.validateTransaction({ transaction, db, request: request(), option: refreshed, appointmentId: 'new-booking' })).available, true);
  data.staffAbsences = [{ id: 'absent', staffId: 'new-helper', fromDate: refreshed.date, toDate: refreshed.date }];
  assert.deepEqual(await provider.validateTransaction({ transaction, db, request: request(), option: refreshed, appointmentId: 'new-booking' }), { available: false, reason: 'regular-crew-changed' });
});

test("provider exposes canonical provider v16", () => {
  assert.equal(SCHEDULING_PROVIDER_VERSION, "erp-booking-scheduling-provider-v16");
});

test("canonical scheduling engine is versioned independently", () => {
  assert.equal(CANONICAL_SCHEDULING_ENGINE_VERSION, 10);
});

test("large exact office booking exposes individually selectable support capacity slots", async () => {
  const data = multiSupportData();
  const provider = createSchedulingProvider({ db: schedulingDb(data) });
  const result = await provider.checkAvailability({
    request: {
      ...request(),
      workLines: [{ id: "w1", presetId: "standard_service", serviceId: "s1", quantity: 8 }],
      constraints: { requestedDate: "2098-12-22", requestedTime: "08:30" },
    },
    context: { channel: "office", requiredPrimaryVanId: "VAN-1" },
    now: new Date("2098-12-20T11:00:00.000Z"),
  });

  assert.ok(result.options.length > 0, JSON.stringify(result));
  assert.equal(result.metadata.supportMinSlots, 1);
  assert.equal(result.metadata.supportMaxSlots, 3);
  assert.ok(Array.isArray(result.metadata.supportSlotCandidates));
  assert.equal(result.metadata.supportSlotCandidates.some((item) => item.vanId === "VAN-2" && item.time === "09:30"), true);
  assert.equal(result.metadata.supportSlotCandidates.some((item) => item.vanId === "VAN-2" && item.time === "10:30"), true);
  assert.equal(result.metadata.supportSlotCandidates.some((item) => item.vanId === "VAN-3" && item.time === "13:30"), true);
});

test("two consecutive selected support slots become one two-hour support assignment", async () => {
  const data = multiSupportData();
  const provider = createSchedulingProvider({ db: schedulingDb(data) });
  const bookingRequest = {
    ...request(),
    workLines: [{ id: "w1", presetId: "standard_service", serviceId: "s1", quantity: 8 }],
    constraints: { requestedDate: "2098-12-22", requestedTime: "08:30" },
  };
  const initial = await provider.checkAvailability({
    request: bookingRequest,
    context: { channel: "office", requiredPrimaryVanId: "VAN-1" },
    now: new Date("2098-12-20T11:00:00.000Z"),
  });
  const morning = initial.metadata.supportSlotCandidates
    .filter((item) => item.vanId === "VAN-2" && ["09:30", "10:30"].includes(item.time))
    .sort((a, b) => a.time.localeCompare(b.time));
  assert.equal(morning.length, 2);

  const selected = await provider.checkAvailability({
    request: bookingRequest,
    context: {
      channel: "office",
      requiredPrimaryVanId: "VAN-1",
      requestedSupportSlotIds: morning.map((item) => item.id),
    },
    now: new Date("2098-12-20T11:00:00.000Z"),
  });
  assert.equal(selected.options.length, 1, JSON.stringify(selected));
  const assignments = selected.options[0].assignments;
  const primary = assignments.find((item) => item.role === "primary");
  const support = assignments.find((item) => item.role === "support");
  assert.equal(primary.quantity, 6);
  assert.equal(support.vanId, "VAN-2");
  assert.equal(support.time, "09:30");
  assert.equal(support.quantity, 2);
  assert.equal(support.slots, 2);
  assert.equal(support.endTime, "11:30");
});

test("non-consecutive and cross-van support selections remain separate chronological support blocks", async () => {
  const data = multiSupportData();
  const provider = createSchedulingProvider({ db: schedulingDb(data) });
  const bookingRequest = {
    ...request(),
    workLines: [{ id: "w1", presetId: "standard_service", serviceId: "s1", quantity: 8 }],
    constraints: { requestedDate: "2098-12-22", requestedTime: "08:30" },
  };
  const initial = await provider.checkAvailability({
    request: bookingRequest,
    context: { channel: "office", requiredPrimaryVanId: "VAN-1" },
    now: new Date("2098-12-20T11:00:00.000Z"),
  });
  const findSlot = (vanId, time) => initial.metadata.supportSlotCandidates.find((item) => item.vanId === vanId && item.time === time);
  const selectedSlots = [findSlot("VAN-2", "09:30"), findSlot("VAN-2", "10:30"), findSlot("VAN-3", "13:30")];
  assert.equal(selectedSlots.every(Boolean), true, JSON.stringify(initial.metadata.supportSlotCandidates));

  const selected = await provider.checkAvailability({
    request: bookingRequest,
    context: {
      channel: "office",
      requiredPrimaryVanId: "VAN-1",
      requestedSupportSlotIds: selectedSlots.map((item) => item.id),
    },
    now: new Date("2098-12-20T11:00:00.000Z"),
  });
  assert.equal(selected.options.length, 1, JSON.stringify(selected));
  const assignments = selected.options[0].assignments;
  const primary = assignments.find((item) => item.role === "primary");
  const support = assignments.filter((item) => item.role === "support");
  assert.equal(primary.quantity, 5);
  assert.equal(support.length, 2);
  assert.deepEqual(support.map((item) => [item.vanId, item.time, item.quantity]), [
    ["VAN-2", "09:30", 2],
    ["VAN-3", "13:30", 1],
  ]);
  assert.equal(assignments.reduce((sum, item) => sum + item.quantity, 0), 8);
});

test("backdating intent requires the authenticated office channel and explicit acknowledgement", () => {
  assert.equal(BACKDATED_BOOKING_MODE, "backdated");
  assert.equal(backdatingIntent({
    context: { channel: "office", bookingMode: "backdated", backdatingAcknowledged: true },
  }), true);
  assert.equal(backdatingIntent({
    context: { channel: "office", bookingMode: "backdated", backdatingAcknowledged: false },
  }), false);
  assert.equal(backdatingIntent({
    context: { channel: "customer_agent", bookingMode: "backdated", backdatingAcknowledged: true },
  }), false);
  assert.equal(backdatingIntent({
    context: { channel: "office" },
    offer: { metadata: { bookingMode: "backdated", backdatingAcknowledged: true } },
  }), true);
});

test("confirm-time revalidation accepts the persisted offer for acknowledged backdated work", async () => {
  const provider = createSchedulingProvider({
    db: schedulingDb(operationalData({
      vans: [{ id: "VAN-2", name: "Van 2", active: true, responsibleStaffId: "driver-2" }],
      staffProfiles: [{ id: "driver-2", active: true, availability: "Disponible", canDriveVan: true }],
    })),
  });
  const selected = {
    ...option(),
    date: "2026-09-01",
    time: "08:30",
    endTime: "10:30",
    requestedDateMatch: true,
    requestedTimeMatch: true,
    assignments: [{
      ...option().assignments[0],
      vanId: "VAN-2",
      time: "08:30",
    }],
  };
  const result = await provider.revalidateSelection({
    request: {
      ...request(),
      constraints: { requestedDate: "2026-09-01", requestedTime: "08:30" },
    },
    offer: {
      metadata: { bookingMode: "backdated", backdatingAcknowledged: true },
    },
    option: selected,
    context: { channel: "office", bookingMode: "backdated", backdatingAcknowledged: true },
    now: new Date("2026-09-01T16:00:00.000Z"),
  });

  assert.equal(result.available, true, JSON.stringify(result));
  assert.equal(result.option.date, "2026-09-01");
  assert.equal(result.option.time, "08:30");
  assert.equal(result.option.assignments[0].vanId, "VAN-2");
});

test("confirm-time revalidation still accepts normal future bookings", async () => {
  const provider = createSchedulingProvider({
    db: schedulingDb(operationalData({
      vans: [{ id: "VAN-2", name: "Van 2", active: true, responsibleStaffId: "driver-2" }],
      staffProfiles: [{ id: "driver-2", active: true, availability: "Disponible", canDriveVan: true }],
    })),
  });
  const selected = {
    ...option(),
    requestedDateMatch: true,
    requestedTimeMatch: true,
    assignments: [{ ...option().assignments[0], vanId: "VAN-2", time: "13:30" }],
  };
  const result = await provider.revalidateSelection({
    request: {
      ...request(),
      constraints: { requestedDate: selected.date, requestedTime: selected.time },
    },
    offer: { metadata: {} },
    option: selected,
    context: { channel: "office" },
    now: new Date("2098-12-01T16:00:00.000Z"),
  });

  assert.equal(result.available, true, JSON.stringify(result));
  assert.equal(result.option.date, selected.date);
  assert.equal(result.option.time, selected.time);
});

test("exact office target loads and evaluates a far-future February date directly", async () => {
  const whereCalls = [];
  const requestedDate = "2027-02-02";
  const provider = createSchedulingProvider({
    db: schedulingDb(operationalData({
      vans: [{ id: "VAN-2", name: "Van 2", active: true, responsibleStaffId: "driver-2" }],
      staffProfiles: [{ id: "driver-2", active: true, availability: "Disponible", canDriveVan: true }],
    }), whereCalls),
  });

  const result = await provider.checkAvailability({
    request: {
      ...request(),
      constraints: { requestedDate, requestedTime: "08:30" },
    },
    context: { channel: "office", requiredPrimaryVanId: "VAN-2" },
    now: new Date("2026-09-01T16:00:00.000Z"),
  });

  assert.equal(result.options.length, 1, JSON.stringify(result));
  assert.equal(result.options[0].date, requestedDate);
  assert.equal(result.options[0].time, "08:30");
  assert.equal(result.options[0].assignments[0].vanId, "VAN-2");
  assert.deepEqual(
    whereCalls.filter((call) => call.collection === "workOrders"),
    [
      { collection: "workOrders", field: "date", operator: ">=", value: requestedDate },
      { collection: "workOrders", field: "date", operator: "<=", value: requestedDate },
    ],
  );

  whereCalls.length = 0;
  const revalidated = await provider.revalidateSelection({
    request: {
      ...request(),
      constraints: { requestedDate, requestedTime: "08:30" },
    },
    offer: { metadata: {} },
    option: result.options[0],
    context: { channel: "office" },
    now: new Date("2026-09-01T16:00:00.000Z"),
  });

  assert.equal(revalidated.available, true, JSON.stringify(revalidated));
  assert.deepEqual(
    whereCalls.filter((call) => call.collection === "workOrders"),
    [
      { collection: "workOrders", field: "date", operator: ">=", value: requestedDate },
      { collection: "workOrders", field: "date", operator: "<=", value: requestedDate },
    ],
  );
});

test("past-target detection covers earlier today and prior dates without affecting future targets", () => {
  assert.equal(requestedTargetPassed({ requestedDate: "2026-09-01", requestedTime: "08:30", today: "2026-09-01", currentTime: "12:00" }), true);
  assert.equal(requestedTargetPassed({ requestedDate: "2026-08-31", requestedTime: "15:30", today: "2026-09-01", currentTime: "12:00" }), true);
  assert.equal(requestedTargetPassed({ requestedDate: "2026-09-01", requestedTime: "13:30", today: "2026-09-01", currentTime: "12:00" }), false);
});

test("the past-target confirmation guard does not intercept existing operational moves", () => {
  assert.equal(backdatingConfirmationRequired({ targetPassed: true, backdated: false, operationalMove: false }), true);
  assert.equal(backdatingConfirmationRequired({ targetPassed: true, backdated: true, operationalMove: false }), false);
  assert.equal(backdatingConfirmationRequired({ targetPassed: true, backdated: false, operationalMove: true }), false);
});

test("explicit office van/date/time selection makes routing advisory only", () => {
  const exactRequest = {
    ...request(),
    constraints: { requestedDate: "2098-12-20", requestedTime: "09:30" },
  };
  assert.equal(explicitOfficeRoutePolicy({
    context: { channel: "office", requiredPrimaryVanId: "VAN-2" },
    request: exactRequest,
  }), "advisory");
  assert.equal(explicitOfficeRoutePolicy({
    context: { channel: "customer_agent", requiredPrimaryVanId: "VAN-2" },
    request: exactRequest,
  }), "enforced");
  assert.equal(explicitOfficeRoutePolicy({
    context: { channel: "office", changeKind: "operational_move", requiredPrimaryVanId: "VAN-2" },
    request: exactRequest,
  }), "enforced");
});

test("explicit office policy survives confirm-time revalidation through option intent", () => {
  const exactOption = { ...option(), requestedDateMatch: true, requestedTimeMatch: true };
  assert.equal(explicitOfficeRoutePolicy({
    context: { channel: "office" },
    request: request(),
    option: exactOption,
  }), "advisory");
  assert.equal(routeConfigForPolicy([], "advisory").routePolicy, "advisory");
  assert.equal(routeConfigForPolicy([], "enforced").routePolicy, "enforced");
});

test("office reschedule offers both half-day spots across Aruba with a warning and rechecks the route at commit", async () => {
  const date = "2026-12-09";
  const data = multiSupportData();
  data.properties = [{ id: "p1", clientId: "c1", address: "Noord" }, { id: "anchor", address: "San Nicolas" }];
  data.vanHalfDaySchedules = [{ id: "half3", vanId: "VAN-3", weekday: 3, active: true }];
  data.workOrders = [{ id: "prior", appointmentId: "other", vanId: "VAN-3", date, time: "08:30",
    propertyId: "anchor", status: "Confirmada", scheduledSlots: 1 }];
  const db = schedulingDb(data);
  const provider = createSchedulingProvider({ db });
  const input = { request: { ...request(), constraints: { requestedDate: date } },
    context: { channel: "office", changeKind: "customer_reschedule", excludeAppointmentId: "original", includeRequestedDateAlternatives: true },
    now: new Date("2026-12-08T14:00:00Z") };
  const offered = await provider.checkAvailability(input);
  const van3 = result => result.options.find(opt => opt.assignments[0].vanId === "VAN-3" && opt.time === "09:30");
  const selected = van3(offered);
  assert.equal(selected.endTime, "11:30");
  assert.deepEqual(selected.assignments[0].routeWarning,
    { fromZone: "San Nicolas", fromTime: "08:30", toZone: "Noord / Palm Beach" });
  assert.equal(offered.metadata.routeRescheduleAppointmentId, "original");
  assert.deepEqual(offered.metadata.internalBlockedSlots, []);
  assert.equal(offered.options.find(opt => opt.assignments[0].vanId === "VAN-2").assignments[0].routeWarning, undefined);
  const query = { ...input, offer: { metadata: offered.metadata }, option: selected };
  assert.equal((await provider.revalidateSelection(query)).available, true);
  const tx = { ...query, transaction: { get: ref => ref.get() }, db, appointmentId: "original" };
  assert.equal((await provider.validateTransaction(tx)).available, true);
  for (const context of [{ channel: "office" }, { ...input.context, excludeAppointmentId: "other" }]) {
    assert.equal((await provider.revalidateSelection({ ...query, context })).reason, "reschedule-offer-mismatch");
    assert.equal((await provider.validateTransaction({ ...tx, context })).reason, "reschedule-offer-mismatch");
  }
  data.properties[1].address = "Seroe Colorado";
  assert.equal((await provider.revalidateSelection(query)).option.assignments[0].routeWarning.fromZone, "Seroe Colorado");
  assert.equal((await provider.validateTransaction(tx)).reason, "route-warning-changed");
  data.calendarClosures = [{ id: "dated-closure", active: true, date }];
  assert.equal((await provider.revalidateSelection(query)).reason, "company-calendar-closed");
  assert.equal((await provider.validateTransaction(tx)).reason, "company-calendar-closed");
  data.calendarClosures = [];
  data.properties[1].address = "Noord";
  assert.equal(van3(await provider.checkAvailability(input)).assignments[0].routeWarning, undefined);
  data.bookingCapacityLocks = [{ id: "internal", kind: "internal", active: true, date, slot: "10:30", vanId: "VAN-3",
    internalSlotDate: date, reason: "private internal detail" }];
  const blocked = await provider.checkAvailability(input);
  assert.deepEqual(blocked.metadata.internalBlockedSlots, [{ vanId: "VAN-3", time: "10:30" }]);
  assert.equal(van3(blocked), undefined);
  assert.equal((await provider.revalidateSelection(query)).available, false);
});

test("provider verifies the exact ERP customer/property relationship", () => {
  const pair = exactCustomerProperty({
    clients: [{ id: "c1" }],
    properties: [{ id: "p1", clientId: "c1" }],
  }, request());
  assert.equal(pair.property.id, "p1");

  assert.throws(
    () => exactCustomerProperty({
      clients: [{ id: "c1" }],
      properties: [{ id: "p1", clientId: "other" }],
    }, request()),
    (error) => error.code === BOOKING_ERROR_CODES.PROPERTY_CUSTOMER_MISMATCH,
  );
});

test("capacity locks preserve owned slot count independently from continuous elapsed time", () => {
  const locks = buildCapacityLocks(option(), []);
  assert.equal(locks.length, 2);
  assert.deepEqual(locks.map((item) => item.slot), ["13:30", "14:30"]);
  assert.equal(new Set(locks.map((item) => item.id)).size, 2);

  const lunchSpanning = {
    ...option(),
    time: "10:30",
    endTime: "13:30",
    assignments: [{
      ...option().assignments[0],
      time: "10:30",
      durationMinutes: 180,
      slots: 3,
    }],
  };
  const lunchLocks = buildCapacityLocks(lunchSpanning, []);
  assert.deepEqual(lunchLocks.map((item) => item.slot), ["10:30", "13:30", "14:30"]);
});

test("six-service allocation locks the complete normal Van day without full-day timing metadata", () => {
  const sixServices = {
    ...option(),
    time: "08:30",
    endTime: "14:30",
    assignments: [{
      ...option().assignments[0],
      time: "08:30",
      quantity: 6,
      durationMinutes: 360,
      slots: 6,
      fullDay: false,
    }],
  };
  assert.deepEqual(
    buildCapacityLocks(sixServices, []).map((item) => item.slot),
    ["08:30", "09:30", "10:30", "13:30", "14:30", "15:30"],
  );
});

test("full-day policy still locks every regular sellable start", () => {
  const fullDay = {
    ...option(),
    time: "08:30",
    endTime: "15:30",
    assignments: [{
      ...option().assignments[0],
      time: "08:30",
      durationMinutes: 420,
      slots: 6,
      fullDay: true,
    }],
  };
  assert.deepEqual(
    buildCapacityLocks(fullDay, []).map((item) => item.slot),
    ["08:30", "09:30", "10:30", "13:30", "14:30", "15:30"],
  );
});

test("work orders link to canonical appointment and only the primary order notifies client", () => {
  const selected = {
    ...option(),
    assignments: [
      ...option().assignments,
      { vanId: "V3", technicianIds: ["t3"], quantity: 1, durationMinutes: 60, slots: 1, fullDay: false },
    ],
  };
  const orders = buildWorkOrders({
    appointment: { appointmentId: "APT-1" },
    option: selected,
    request: request(),
    customer: { id: "c1", name: "Richard", whatsapp: "+2975600000" },
    property: { id: "p1", address: "Wayaca 217" },
    now: new Date("2098-12-01T12:00:00Z"),
  });
  assert.equal(orders.length, 2);
  assert.equal(orders[0].appointmentId, "APT-1");
  assert.equal(orders[0].appointmentWorkItems[0].quantity, 2);
  assert.equal(orders[1].appointmentWorkItems[0].quantity, 1);
  assert.equal(orders[0].appointmentAssignmentRole, "primary");
  assert.equal(orders[0].whatsappNotificationsEnabled, true);
  assert.equal(orders[1].appointmentAssignmentRole, "support");
  assert.equal(orders[1].whatsappNotificationsEnabled, false);
  assert.equal(orders[1].parentWorkOrderId, "WO-APT-1-1");
});

test("mixed work remains one appointment Work Order with every selected line", () => {
  const mixedRequest = {
    customerId: "c1",
    propertyId: "p1",
    workLines: [
      { id: "service", presetId: "standard_service", serviceId: "s1", quantity: 2 },
      { id: "install", presetId: "standard_installation", serviceId: "s2", quantity: 1 },
    ],
  };
  const mixedOption = {
    id: "mixed",
    date: "2098-12-20",
    time: "08:30",
    endTime: "12:30",
    address: "Wayaca 217",
    zone: "Oranjestad",
    presetId: "multiple_services",
    presetLabel: "Multiple services",
    durationMinutesPerUnit: 240,
    durationMode: "mixed",
    workItems: [
      { id: "service", presetId: "standard_service", serviceId: "s1", label: "Standard Service", quantity: 2, durationMinutes: 120, durationMinutesPerUnit: 60, durationMode: "per_unit", serviceDefinitionVersion: 1 },
      { id: "install", presetId: "standard_installation", serviceId: "s2", label: "Standard Installation", quantity: 1, durationMinutes: 120, durationMinutesPerUnit: 120, durationMode: "per_unit", serviceDefinitionVersion: 1 },
    ],
    assignments: [{ vanId: "VAN-1", technicianIds: ["t1"], quantity: 3, durationMinutes: 240, slots: 4, fullDay: false }],
  };
  const orders = buildWorkOrders({
    appointment: { appointmentId: "APT-MIXED" },
    option: mixedOption,
    request: mixedRequest,
    customer: { id: "c1", name: "Richard", whatsapp: "+2975600000" },
    property: { id: "p1", address: "Wayaca 217" },
    now: new Date("2098-12-01T12:00:00Z"),
  });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].appointmentWorkType, "multiple_services");
  assert.equal(orders[0].appointmentWorkItems.length, 2);
  assert.equal(orders[0].appointmentDurationMinutes, 240);
  assert.match(orders[0].problem, /Standard Service × 2/);
  assert.match(orders[0].problem, /Standard Installation × 1/);
});

test("manual operator drag can place work on an active van before a driver is assigned", () => {
  const data = operationalData();
  const result = operationalMoveResult({
    request: request(),
    property: data.properties[0],
    data,
    routeConfig: routeConfigFromSettings(data.businessSettings),
    date: "2098-12-20",
    time: "13:30",
    vanId: "VAN-2",
    currentSchedule,
  });
  assert.equal(result.reason, "available");
  assert.equal(result.option.assignments[0].vanId, "VAN-2");
  assert.equal(result.option.assignments[0].technicianIds.length, 0);
  assert.equal(result.option.time, "13:30");
});

test("manual operational drag may change to any physically valid time on the canonical appointment date", () => {
  assert.equal(operationalMoveDateAllowed({ date: "2098-12-20", currentSchedule }), true);

  const data = operationalData();
  const result = operationalMoveResult({
    request: request(),
    property: data.properties[0],
    data,
    routeConfig: routeConfigFromSettings(data.businessSettings),
    date: "2098-12-20",
    time: "09:30",
    vanId: "VAN-2",
    currentSchedule,
  });
  assert.equal(result.reason, "available");
  assert.equal(result.option.time, "09:30");
  assert.equal(result.option.assignments[0].vanId, "VAN-2");
});

test("manual operational drag cannot silently move an appointment to a different date", () => {
  assert.equal(operationalMoveDateAllowed({ date: "2098-12-21", currentSchedule }), false);
  assert.equal(operationalMoveDateAllowed({ date: "2098-12-20", currentSchedule: null }), false);

  const data = operationalData();
  const result = operationalMoveResult({
    request: request(),
    property: data.properties[0],
    data,
    routeConfig: routeConfigFromSettings(data.businessSettings),
    date: "2098-12-21",
    time: "09:30",
    vanId: "VAN-2",
    currentSchedule,
  });
  assert.equal(result.option, null);
  assert.equal(result.reason, "operational-move-date-mismatch");
});

test("manual operator drag ignores legacy unlinked work orders that are not visible in LIVE Booking Authority schedule", () => {
  const data = operationalData({
    workOrders: [{
      id: "WO-LEGACY",
      date: "2098-12-20",
      time: "13:30",
      status: "Pendiente",
      vanId: "VAN-2",
      scheduledSlots: 2,
      propertyId: "p1",
      zone: "Oranjestad",
    }],
  });
  const result = operationalMoveResult({
    request: request(),
    property: data.properties[0],
    data,
    routeConfig: routeConfigFromSettings(data.businessSettings),
    date: "2098-12-20",
    time: "13:30",
    vanId: "VAN-2",
    currentSchedule,
  });
  assert.equal(result.reason, "available");
  assert.equal(result.option.assignments[0].vanId, "VAN-2");
});

test("manual operator drag still refuses a real canonical occupied-capacity conflict", () => {
  const data = operationalData({
    workOrders: [{
      id: "WO-OTHER",
      appointmentId: "APT-OTHER",
      date: "2098-12-20",
      time: "13:30",
      status: "Confirmada",
      vanId: "VAN-2",
      scheduledSlots: 2,
      propertyId: "p1",
      zone: "Oranjestad",
    }],
  });
  const result = operationalMoveResult({
    request: request(),
    property: data.properties[0],
    data,
    routeConfig: routeConfigFromSettings(data.businessSettings),
    date: "2098-12-20",
    time: "13:30",
    vanId: "VAN-2",
    currentSchedule,
  });
  assert.equal(result.option, null);
  assert.equal(result.reason, "operational-target-unavailable");
});

test("manual operator drag refuses a van that is actually out of service or in maintenance", () => {
  const data = operationalData({
    vans: [{ id: "VAN-2", name: "Van 2", active: true, status: "Mantenimiento" }],
  });
  const result = operationalMoveResult({
    request: request(),
    property: data.properties[0],
    data,
    routeConfig: routeConfigFromSettings(data.businessSettings),
    date: "2098-12-20",
    time: "13:30",
    vanId: "VAN-2",
    currentSchedule,
  });
  assert.equal(result.option, null);
  assert.equal(result.reason, "operational-target-unavailable");
});

test('dated half-day revalidates every selected Van even if the change was saved after a reschedule offer', async () => {
  const date = '2026-12-19';
  const data = multiSupportData();
  const rule = { id: 'r3', vanId: 'VAN-3', active: true, weekday: 1 };
  data.vanHalfDaySchedules = [rule];
  const db = schedulingDb(data), provider = createSchedulingProvider({ db });
  const input = {
    request: { ...request(), constraints: { requestedDate: date } },
    context: { channel: 'office', changeKind: 'customer_reschedule', excludeAppointmentId: 'original', includeRequestedDateAlternatives: true },
    now: new Date('2026-12-14T14:00:00Z'),
  };
  const offered = await provider.checkAvailability(input);
  const vanTime = (result, time) => result.options.find(opt => opt.date === date && opt.assignments[0].vanId === 'VAN-3' && opt.time === time);
  const select = option => ({ ...input, offer: { metadata: offered.metadata }, option });
  const commit = option => provider.validateTransaction({ ...select(option), transaction: { get: ref => ref.get() }, db, appointmentId: 'original' });
  const afternoon = vanTime(offered, '13:30'), morning = vanTime(offered, '08:30');
  for (const selection of [afternoon, morning]) assert.equal((await commit(selection)).available, true);
  rule.scheduleHistory = [{ effectiveFrom: date, value: { active: true, weekday: 6, workdayStart: '09:00', workdayEnd: '12:00' } }];
  for (const selection of [afternoon, morning]) {
    assert.equal((await provider.revalidateSelection(select(selection))).available, false);
    assert.equal((await commit(selection)).available, false);
  }
  const refreshed = await provider.checkAvailability(input);
  for (const time of ['08:30', '10:30', '13:30']) assert.equal(vanTime(refreshed, time), undefined);
  assert.deepEqual((await commit(vanTime(refreshed, '09:30'))).capacityLocks.map(lock => lock.slot), ['09:30', '10:30']);
  assert.ok(refreshed.options.some(opt => opt.time === '13:30' && opt.assignments[0].vanId === 'VAN-2'));
});

test('changing lunch anchors during commit rejects stale capacity ends in both directions', async () => {
  const date = '2026-12-19';
  const data = multiSupportData();
  const rule = { id: 'r3', vanId: 'VAN-3', weekday: 1, scheduleHistory: [] };
  data.vanHalfDaySchedules = [rule];
  const db = schedulingDb(data), provider = createSchedulingProvider({ db });
  const input = {
    request: { ...request(), constraints: { requestedDate: date } },
    context: { channel: 'office', changeKind: 'customer_reschedule', excludeAppointmentId: 'original', includeRequestedDateAlternatives: true },
    now: new Date('2026-12-14T14:00:00Z'),
  };
  const offered = await provider.checkAvailability(input);
  let selected = offered.options.find(opt => opt.date === date && opt.assignments[0].vanId === 'VAN-3' && opt.time === '10:30');
  const commit = () => provider.validateTransaction({ ...input, option: selected, transaction: { get: ref => ref.get() }, db, appointmentId: 'original' });
  assert.equal(selected.capacityEndTime, '14:30');
  for (const [weekday, capacityEnd, lastSlot] of [[6, '12:30', '11:30'], [1, '14:30', '13:30']]) {
    rule.scheduleHistory.push({ effectiveFrom: date, value: { active: true, weekday, workdayStart: '08:00', workdayEnd: '13:00' } });
    assert.equal((await commit()).reason, 'capacity-window-changed');
    selected = (await provider.revalidateSelection({ ...input, option: selected })).option;
    assert.equal(selected.capacityEndTime, capacityEnd);
    assert.equal(selected.assignments[0].capacityEndTime, capacityEnd);
    assert.equal((await commit()).capacityLocks.at(-1).slot, lastSlot);
  }
});
