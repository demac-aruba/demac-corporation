const assert = require("node:assert/strict");
const test = require("node:test");
const { ReferenceDb } = require("./test-support/referenceDb.cjs");

const {
  arrivalContact,
  collapseContiguousSupportOrders,
  createTechnicianDailyScheduleService,
  deterministicLunchQueueId,
  deterministicPendingQueueId,
  deterministicQueueId,
  displayedOrderEndTime,
  geographicDistrict,
  geographicZone,
  groupConfigForVan,
  planLunchBreak,
  propertyLocationName,
  renderLunchBreakText,
  renderPendingSlotText,
  renderVanWorkOrderText,
  staffFirstNamesForOrder,
  technicianInstructions,
  workSummary,
} = require("./technicianDailyScheduleService");

const GROUP_JID = "120000000000000002@g.us";
const groupVan = {
  id: "VAN-2",
  name: "Van 2",
  whatsappScheduleGroupName: "Van 2 Group",
  whatsappScheduleGroupJid: GROUP_JID,
  scheduleDeliveryEnabled: true,
};

const order = {
  id: "WO-APT-1-1",
  appointmentId: "APT-1",
  clientId: "client-1",
  propertyId: "property-1",
  status: "Confirmada",
  date: "2026-08-21",
  time: "08:30",
  appointmentEndTime: "10:30",
  vanId: "VAN-2",
  address: "Caya G. F. Betico Croes 42",
  zone: "Oranjestad / Airport",
  technicianIds: ["tech-a", "tech-b"],
  appointmentWorkItems: [
    { label: "Standard Service", quantity: 2 },
  ],
  customerFacingDescription: "Deep service of the two living-room units",
  appointmentAssignmentRole: "primary",
  notificationRecipients: [
    { name: "Owner", role: "Owner", whatsapp: "+2975600000", technicianArrival: false },
    { name: "Site contact", role: "Manager", whatsapp: "+2975611111", technicianArrival: true },
  ],
};

function doc(id, value) {
  return { id, exists: value !== undefined, data: () => value };
}

function createScheduleDb({
  vans = [],
  workOrders = [],
  clients = [],
  properties = [],
  appointments = [],
  staff = [],
  services = [],
  assignments = [],
  absences = [],
  halfDays = [],
} = {}) {
  const collections = {
    vans: new Map(vans.map((item) => [item.id, { ...item }])),
    workOrders: new Map(workOrders.map((item) => [item.id, { ...item }])),
    clients: new Map(clients.map((item) => [item.id, { ...item }])),
    properties: new Map(properties.map((item) => [item.id, { ...item }])),
    appointments: new Map(appointments.map((item) => [item.id, { ...item }])),
    staffProfiles: new Map(staff.map((item) => [item.id, { ...item }])),
    services: new Map(services.map((item) => [item.id, { ...item }])),
    dailyVanAssignments: new Map(assignments.map((item) => [item.id, { ...item }])),
    staffAbsences: new Map(absences.map((item) => [item.id, { ...item }])),
    vanHalfDaySchedules: new Map(halfDays.map((item) => [item.id, { ...item }])),
    businessSettings: new Map(),
    whatsappOutboundQueue: new Map(),
  };
  return {
    collections,
    collection(name) {
      const values = collections[name];
      if (!values) throw new Error(`Unexpected collection ${name}`);
      return {
        async get() {
          return { docs: [...values.entries()].map(([id, value]) => doc(id, value)) };
        },
        where(field, operator, expected) {
          assert.equal(operator, "==");
          return {
            async get() {
              return { docs: [...values.entries()].filter(([, value]) => value[field] === expected).map(([id, value]) => doc(id, value)) };
            },
          };
        },
        doc(id) {
          return {
            async get() {
              return doc(id, values.get(id));
            },
            async create(payload) {
              if (values.has(id)) {
                const error = new Error("already exists");
                error.code = 6;
                throw error;
              }
              values.set(id, payload);
            },
          };
        },
      };
    },
  };
}

test("van group config requires a valid WhatsApp group JID", () => {
  assert.deepEqual(groupConfigForVan(groupVan), {
    enabled: true,
    groupJid: GROUP_JID,
    groupName: "Van 2 Group",
    valid: true,
  });
  assert.equal(groupConfigForVan({ id: "VAN-2", whatsappScheduleGroupName: "Van 2 Group" }).valid, false);
});

test("a real additional property contact is shown without exposing its internal role", () => {
  const contact = arrivalContact(order, { id: "client-1", name: "Customer", whatsapp: "+2975622222" });
  assert.deepEqual(contact, { name: "Site contact", source: "additional-property-contact" });
});

test("the primary customer is never repeated as an additional contact", () => {
  const client = { id: "client-1", name: "Erick Luidens", whatsapp: "+2975622222" };
  const contact = arrivalContact({
    ...order,
    notificationRecipients: [
      {
        recipientType: "client",
        sourceId: "client-1",
        name: "Erick Luidens",
        role: "Customer / owner",
        whatsapp: "+2975622222",
        technicianArrival: true,
      },
    ],
  }, client);
  assert.equal(contact, null);
});

test("unrelated recipients that are not arrival contacts are omitted", () => {
  const contact = arrivalContact({
    ...order,
    notificationRecipients: [
      { name: "Accounting", role: "Accounting", whatsapp: "+2975699999", technicianArrival: false, sendInvoice: true },
    ],
  }, { id: "client-1", name: "Primary Customer", whatsapp: "+2975622222" });
  assert.equal(contact, null);
});

test("staff names are shortened for the van group header", () => {
  const names = staffFirstNamesForOrder(order, new Map([
    ["tech-a", { name: "Miguel Reyes" }],
    ["tech-b", { name: "Alan Baquero" }],
  ]));
  assert.deepEqual(names, ["Miguel", "Alan"]);
});

test("geographic labels come from the property and never from the Work Order routing bucket", () => {
  const property = { operationalZone: "Oranjestad Centro", neighborhood: "Playa" };
  assert.equal(geographicDistrict(property), "Oranjestad");
  assert.equal(geographicZone(property), "Playa");
  assert.notEqual(geographicZone(property), order.zone);
});

test("property location name only exposes a real user-defined property name", () => {
  assert.equal(propertyLocationName({ name: "Pastechi House Building" }), "Pastechi House Building");
  assert.equal(propertyLocationName({ name: "" }), "");
  assert.equal(propertyLocationName({ name: "Primary Property" }), "");
  assert.equal(propertyLocationName({ name: "Property" }), "");
  assert.equal(propertyLocationName({ name: "Property 2" }), "");
});

test("technician instructions come from the canonical appointment work lines", () => {
  const text = technicianInstructions({
    workLines: [
      { technicianInstructions: "Bring tall ladder" },
      { technicianInstructions: "Check condensate line" },
      { technicianInstructions: "Bring tall ladder" },
    ],
  }, order);
  assert.equal(text, "Bring tall ladder\nCheck condensate line");
});

test("work summary remains available as a description fallback", () => {
  assert.equal(workSummary({
    appointmentWorkItems: [
      { label: "Standard Service", quantity: 2 },
      { label: "Leak Repair", quantity: 1 },
    ],
  }), "Standard Service × 2; Leak Repair × 1");
});

test("one work order renders without redundant client/contact or work/description lines", () => {
  const text = renderVanWorkOrderText({
    van: { ...groupVan, id: "VAN-1", name: "Van 1" },
    order: { ...order, vanId: "VAN-1" },
    client: { id: "client-1", name: "Izaira Mansur", whatsapp: "+2975622222" },
    property: {
      name: "Pastechi House Building",
      operationalZone: "Oranjestad Centro",
      neighborhood: "Playa",
      accessInstructions: "Use side gate",
    },
    appointment: { workLines: [{ technicianInstructions: "Bring coil cleaner" }] },
    staffById: new Map([
      ["tech-a", { name: "Miguel Reyes" }],
      ["tech-b", { name: "Alan Baquero" }],
    ]),
    sequence: 1,
  });

  assert.match(text, /^\*DEMAC · Van 1 · Miguel y Alan\*\n\*Trabajo 1 ·/);
  assert.match(text, /\n\n\*Hora:\* 8:30 AM – 10:30 AM\n\*Cliente:\* Izaira Mansur\n\*Contacto:\* Site contact/);
  assert.doesNotMatch(text, /Site contact · Manager/);
  assert.match(text, /\n\n\*Location:\* Pastechi House Building\n\*Dirección:\* Caya G\. F\. Betico Croes 42\n\*Distrito:\* Oranjestad\n\*Zona:\* Playa\n\*Acceso:\* Use side gate/);
  assert.match(text, /\n\n\*Descripción:\* Deep service of the two living-room units/);
  assert.doesNotMatch(text, /\n\*Trabajo:\*/);
  assert.match(text, /\n\n\*Instrucciones técnico:\* Bring coil cleaner$/);
  assert.doesNotMatch(text, /Tel\/WhatsApp|\+29756/);
  assert.doesNotMatch(text, /\*Equipo:\*/);
  assert.doesNotMatch(text, /\*Asignación:\*/);
  assert.doesNotMatch(text, /Oranjestad \/ Airport/);
});

test("same customer marked for technician arrival does not create a Contacto line", () => {
  const client = { id: "client-1", name: "Erick Luidens", whatsapp: "+2975622222" };
  const text = renderVanWorkOrderText({
    van: groupVan,
    order: {
      ...order,
      appointmentWorkItems: [{ label: "Standard Service", quantity: 1 }],
      customerFacingDescription: "Scheduled work: 1 × Standard Service.",
      notificationRecipients: [{
        recipientType: "client",
        sourceId: "client-1",
        name: "Erick Luidens",
        role: "Customer / owner",
        whatsapp: "+2975622222",
        technicianArrival: true,
      }],
    },
    client,
    property: { operationalZone: "Paradera", neighborhood: "Paradera" },
    appointment: {},
    staffById: new Map(),
    sequence: 1,
  });
  assert.match(text, /\*Cliente:\* Erick Luidens/);
  assert.doesNotMatch(text, /\*Contacto:\*/);
  assert.doesNotMatch(text, /Customer \/ owner/);
  assert.match(text, /\*Descripción:\* Scheduled work: 1 × Standard Service\./);
  assert.doesNotMatch(text, /\n\*Trabajo:\*/);
});

test("blank or legacy generated property names do not create a Location line", () => {
  for (const name of ["", "Primary Property", "Property", "Property 3"]) {
    const text = renderVanWorkOrderText({
      van: groupVan,
      order,
      client: { id: "client-1", name: "Customer" },
      property: { name, operationalZone: "Oranjestad Centro", neighborhood: "Playa" },
      appointment: {},
      staffById: new Map(),
      sequence: 1,
    });
    assert.doesNotMatch(text, /\*Location:\*/);
    assert.match(text, /\*Dirección:\* Caya G\. F\. Betico Croes 42/);
  }
});

test("support Work Order identifies the primary Van without exposing internal assignment jargon", () => {
  const text = renderVanWorkOrderText({
    van: { ...groupVan, id: "VAN-4", name: "Van 4" },
    order: {
      ...order,
      vanId: "VAN-4",
      appointmentAssignmentRole: "support",
      appointmentDurationMinutes: 120,
      appointmentEndTime: "11:30",
      time: "09:30",
      scheduledSlots: 2,
      appointmentWorkItems: [{ label: "Standard Service", quantity: 2, durationMinutes: 120 }],
    },
    client: { id: "client-1", name: "Customer" },
    property: { operationalZone: "Santa Cruz", neighborhood: "Balashi" },
    appointment: {
      assignments: [
        { vanId: "VAN-1", vanName: "Van 1", role: "primary" },
        { vanId: "VAN-4", vanName: "Van 4", role: "support" },
      ],
      workLines: [{ technicianInstructions: "Bring coil cleaner" }],
    },
    staffById: new Map(),
    sequence: 1,
  });
  assert.match(text, /\*DEMAC · Van 4\*/);
  assert.match(text, /\*Hora:\* 9:30 AM – 11:30 AM/);
  assert.match(text, /\*Apoyo:\* Van 1 · 2 spots/);
  assert.match(text, /\*Descripción:\* Standard Service × 2/);
  assert.match(text, /\*Instrucciones técnico:\* Bring coil cleaner/);
  assert.doesNotMatch(text, /Asignación|Principal/);
});

test("consecutive support Work Orders for the same visit collapse into one schedule visit", () => {
  const supportOrders = [
    {
      ...order,
      id: "WO-SUPPORT-1",
      vanId: "VAN-4",
      time: "09:30",
      appointmentEndTime: "10:30",
      appointmentDurationMinutes: 60,
      scheduledSlots: 1,
      appointmentAssignmentRole: "support",
      appointmentWorkItems: [{ label: "Standard Service", quantity: 1, durationMinutes: 60 }],
    },
    {
      ...order,
      id: "WO-SUPPORT-2",
      vanId: "VAN-4",
      time: "10:30",
      appointmentEndTime: "11:30",
      appointmentDurationMinutes: 60,
      scheduledSlots: 1,
      appointmentAssignmentRole: "support",
      appointmentWorkItems: [{ label: "Standard Service", quantity: 1, durationMinutes: 60 }],
    },
  ];
  const collapsed = collapseContiguousSupportOrders(supportOrders);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].time, "09:30");
  assert.equal(collapsed[0].appointmentEndTime, "11:30");
  assert.equal(collapsed[0].appointmentDurationMinutes, 120);
  assert.equal(collapsed[0].scheduledSlots, 2);
  assert.equal(collapsed[0].appointmentWorkItems[0].quantity, 2);
  assert.deepEqual(collapsed[0].scheduleSourceWorkOrderIds, ["WO-SUPPORT-1", "WO-SUPPORT-2"]);
});

test("a separated afternoon support slot remains a second schedule visit", () => {
  const supportOrders = [
    {
      ...order,
      id: "WO-SUPPORT-1",
      vanId: "VAN-4",
      time: "09:30",
      appointmentEndTime: "10:30",
      appointmentDurationMinutes: 60,
      scheduledSlots: 1,
      appointmentAssignmentRole: "support",
      appointmentWorkItems: [{ label: "Standard Service", quantity: 1, durationMinutes: 60 }],
    },
    {
      ...order,
      id: "WO-SUPPORT-2",
      vanId: "VAN-4",
      time: "10:30",
      appointmentEndTime: "11:30",
      appointmentDurationMinutes: 60,
      scheduledSlots: 1,
      appointmentAssignmentRole: "support",
      appointmentWorkItems: [{ label: "Standard Service", quantity: 1, durationMinutes: 60 }],
    },
    {
      ...order,
      id: "WO-SUPPORT-3",
      vanId: "VAN-4",
      time: "15:30",
      appointmentEndTime: "16:30",
      appointmentDurationMinutes: 60,
      scheduledSlots: 1,
      appointmentAssignmentRole: "support",
      appointmentWorkItems: [{ label: "Standard Service", quantity: 1, durationMinutes: 60 }],
    },
  ];
  const collapsed = collapseContiguousSupportOrders(supportOrders);
  assert.equal(collapsed.length, 2);
  assert.deepEqual(collapsed.map((item) => [item.time, item.appointmentEndTime, item.appointmentWorkItems[0].quantity]), [
    ["09:30", "11:30", 2],
    ["15:30", "16:30", 1],
  ]);
});

test("queueDay emits one message for two consecutive support spots", async () => {
  const supportOrders = [
    {
      ...order,
      id: "WO-SUPPORT-1",
      vanId: "VAN-4",
      time: "09:30",
      appointmentEndTime: "10:30",
      appointmentDurationMinutes: 60,
      scheduledSlots: 1,
      appointmentAssignmentRole: "support",
      appointmentWorkItems: [{ label: "Standard Service", quantity: 1, durationMinutes: 60 }],
    },
    {
      ...order,
      id: "WO-SUPPORT-2",
      vanId: "VAN-4",
      time: "10:30",
      appointmentEndTime: "11:30",
      appointmentDurationMinutes: 60,
      scheduledSlots: 1,
      appointmentAssignmentRole: "support",
      appointmentWorkItems: [{ label: "Standard Service", quantity: 1, durationMinutes: 60 }],
    },
  ];
  const db = createScheduleDb({
    vans: [{ id: "VAN-4", name: "Van 4", active: true, whatsappScheduleGroupName: "Van 4 Group", whatsappScheduleGroupJid: "120000000000000004@g.us" }],
    workOrders: supportOrders,
    clients: [{ id: "client-1", name: "Support Customer" }],
    properties: [{ id: "property-1", operationalZone: "Santa Cruz", neighborhood: "Balashi" }],
    appointments: [{
      id: "APT-1",
      assignments: [
        { vanId: "VAN-1", vanName: "Van 1", role: "primary" },
        { vanId: "VAN-4", vanName: "Van 4", role: "support" },
      ],
      workLines: [{ technicianInstructions: "Bring coil cleaner" }],
    }],
  });
  const service = createTechnicianDailyScheduleService({ db });
  const result = await service.queueDay("2026-08-21", { targetVanId: "VAN-4", deliveryKey: "support-condense" });
  assert.equal(result.workOrderCount, 2);
  assert.equal(result.scheduleVisitCount, 1);
  assert.equal(result.messageCount, 1);
  const queued = [...db.collections.whatsappOutboundQueue.values()];
  assert.equal(queued.length, 1);
  assert.match(queued[0].text, /\*Hora:\* 9:30 AM – 11:30 AM/);
  assert.match(queued[0].text, /\*Apoyo:\* Van 1 · 2 spots/);
  assert.match(queued[0].text, /\*Instrucciones técnico:\* Bring coil cleaner/);
});

test("technician work times use real duration instead of stretching through the lunch gap", () => {
  assert.equal(displayedOrderEndTime({
    time: "10:30",
    appointmentDurationMinutes: 120,
    appointmentEndTime: "14:30",
  }), "12:30");
});

test("standard lunch is inserted after the morning route and before the afternoon route", () => {
  const lunch = planLunchBreak([
    { id: "WO-1", time: "08:30", appointmentDurationMinutes: 60 },
    { id: "WO-2", time: "09:30", appointmentDurationMinutes: 60 },
    { id: "WO-3", time: "10:30", appointmentDurationMinutes: 60 },
    { id: "WO-4", time: "13:30", appointmentDurationMinutes: 60 },
  ]);
  assert.deepEqual(lunch, {
    startMinutes: 720,
    endMinutes: 780,
    insertAfterCount: 3,
    onSite: false,
    reason: "standard-lunch-window",
  });
});

test("two two-hour morning installations push lunch until both jobs are complete", () => {
  const lunch = planLunchBreak([
    { id: "INSTALL-1", time: "08:30", appointmentDurationMinutes: 120 },
    { id: "INSTALL-2", time: "10:30", appointmentDurationMinutes: 120 },
    { id: "INSTALL-3", time: "14:30", appointmentDurationMinutes: 120 },
  ]);
  assert.deepEqual(lunch, {
    startMinutes: 750,
    endMinutes: 810,
    insertAfterCount: 2,
    onSite: false,
    reason: "lunch-shifted-after-work",
  });
});

test("one all-day project keeps the lunch placement on site but renders only the minimal lunch message", () => {
  const lunch = planLunchBreak([
    { id: "PROJECT-1", time: "08:30", appointmentDurationMinutes: 360, scheduledSlots: 6, fullDaySingleProperty: true },
  ]);
  assert.deepEqual(lunch, {
    startMinutes: 720,
    endMinutes: 780,
    insertAfterCount: 1,
    onSite: true,
    reason: "single-project-all-day",
  });
  const text = renderLunchBreakText({
    van: { ...groupVan, name: "Van 1" },
    dateKey: "2026-08-22",
    lunch,
    orders: [{ technicianIds: ["tech-a"] }],
    staffById: new Map([["tech-a", { name: "Miguel Reyes" }]]),
  });
  assert.equal(text, "*LUNCH BREAK*");
});

test("a short morning-only route does not receive a pointless lunch message after the work is over", () => {
  assert.equal(planLunchBreak([
    { id: "WO-1", time: "08:30", appointmentDurationMinutes: 60 },
  ]), null);
});

const halfDayDate = "2026-12-16";
const halfDayVan = { active: true, number: 3, responsibleStaffId: "driver", whatsappScheduleGroupJid: GROUP_JID };
const halfDayRule = { active: true, vanId: "physical-3", weekday: 3, workdayEnd: "13:00" };
const morning = {
  date: halfDayDate, time: "08:30", appointmentDurationMinutes: 240, scheduledSlots: 4,
  vanId: "physical-3", status: "Confirmada", appointmentId: "visit",
};
const extra = { date: halfDayDate, time: "13:30", appointmentDurationMinutes: 60, vanId: "VAN-3", status: "Confirmada" };
function halfDayDb(records = {}) {
  return new ReferenceDb({
    "vans/physical-3": halfDayVan,
    "staffProfiles/driver": { active: true, availability: "Disponible", canDriveVan: true },
    "vanHalfDaySchedules/rest": halfDayRule,
    "workOrders/morning": morning,
    ...records,
  });
}
function queuedRows(db, result) {
  return result.results.map(item => db.records.get("whatsappOutboundQueue/" + item.queueId));
}

test("VAN-3 closes after 08:30–12:30 despite inactive overtime, another Van and a custom lunch template", async () => {
  const db = halfDayDb({
    "workOrders/cancelled": { ...extra, status: "Cancelada" },
    "workOrders/hold": { ...extra, status: "Reserva temporal" },
    "workOrders/moved": { ...extra, status: "Reprogramada" },
    "workOrders/other": { ...extra, vanId: "VAN-4", appointmentId: morning.appointmentId },
    "businessSettings/whatsapp/messageCopy/van_lunch_es": {
      schemaVersion: 1, revision: 1, fields: { greeting: "Lunch", introduction: "", closing: "" },
    },
  });
  const service = createTechnicianDailyScheduleService({ db });
  const result = await service.queueDay(halfDayDate);
  assert.equal(result.messageCount, 2);
  assert.equal(result.lunchBreakCount, 0);
  assert.equal(result.endOfDayCount, 1);
  const [job, finish] = queuedRows(db, result);
  assert.match(job.text, /8:30 AM – 12:30 PM/);
  assert.equal(finish.text, "🏁 *FIN DE LA JORNADA*\n\n¡Excelente trabajo, equipo! Disfruten de su día libre. 🙌");
  assert.equal(finish.notificationType, "van-daily-end-of-day");
  assert.equal(finish.messageTemplateId, "van_end_of_day");
  assert.equal(finish.to, GROUP_JID);
  assert.equal(finish.dependsOnQueueId, result.results[0].queueId);
  assert.equal(finish.sourceOccurredAtMs, job.sourceOccurredAtMs);
  assert.equal(finish.lunchStart, undefined);
  assert.ok((await service.queueDay(halfDayDate)).results.every(item => item.existing));
});

test("manual half-day schedule puts one lunch before the ordered overtime visits, including support", async () => {
  const db = halfDayDb({
    "workOrders/another": { ...extra, time: "15:30", appointmentAssignmentRole: "support" },
    "workOrders/overtime": { ...extra, scheduledOvertime: { accepted: true, kind: "weekly_rest_overtime", capacityEnd: "14:30" } },
  });
  const result = await createTechnicianDailyScheduleService({ db }).queueDay(halfDayDate, { deliveryKey: "manual-12345678" });
  assert.equal(result.lunchBreakCount, 1);
  assert.equal(result.endOfDayCount, 0);
  const rows = queuedRows(db, result);
  assert.deepEqual(rows.map(row => row.workOrderId || row.text), ["morning", "*LUNCH BREAK*", "overtime", "another"]);
  for (let i = 1; i < rows.length; i++) assert.equal(rows[i].dependsOnQueueId, result.results[i - 1].queueId);
});

test("new Van follows the dated day off, closes after pending morning periods only on its half-day", async () => {
  const db = halfDayDb({
    "vans/physical-3": { ...halfDayVan, number: 8 },
    "vanHalfDaySchedules/rest": { ...halfDayRule, scheduleHistory: [
      { effectiveFrom: "2026-12-19", value: { weekday: 6, workdayStart: "08:00", workdayEnd: "12:00" } },
    ] },
    "workOrders/short": { ...morning, date: "2026-12-19", appointmentDurationMinutes: 60, scheduledSlots: 1 },
    "workOrders/regular": { ...morning, date: "2026-12-23" },
  });
  const service = createTechnicianDailyScheduleService({ db });
  const before = await service.queueDay(halfDayDate);
  assert.equal(before.endOfDayCount, 1);
  const changed = await service.queueDay("2026-12-19");
  assert.deepEqual(changed.results.map(item => item.workOrderId || item.pendingSlot || item.endOfDay),
    ["short", "09:30", "10:30", true]);
  assert.equal(queuedRows(db, changed).at(-1).vanId, "VAN-8");
  const regular = await service.queueDay("2026-12-23");
  assert.equal(regular.lunchBreakCount, 1);
  assert.equal(regular.endOfDayCount, 0);
});

test("an ongoing visit with afternoon work never promises a free afternoon", async () => {
  for (const change of [
    { appointmentDurationMinutes: 300, scheduledSlots: 5 },
    { appointmentDurationMinutes: undefined, scheduledSlots: ["08:30", "09:30", "10:30", "13:30"] },
    { fullDaySingleProperty: true, appointmentCapacityEndTime: "16:30" },
    { scheduledOvertime: { accepted: true, kind: "capacity_overflow_overtime", capacityEnd: "14:30" } },
    { operationalMoveOvertime: { accepted: true, capacityEnd: "14:30" } },
  ]) {
    const db = halfDayDb({ "workOrders/morning": { ...morning, ...change } });
    const result = await createTechnicianDailyScheduleService({ db }).queueDay(halfDayDate);
    assert.equal(result.lunchBreakCount, 1);
    assert.equal(result.endOfDayCount, 0);
  }
});

test("a half-day without a driver or schedule produces no standalone farewell", async () => {
  const db = halfDayDb({ "vans/physical-3": { ...halfDayVan, responsibleStaffId: "" } });
  db.records.delete("workOrders/morning");
  const result = await createTechnicianDailyScheduleService({ db }).queueDay(halfDayDate);
  assert.equal(result.messageCount, 0);
});

test("a morning-only extension on an early shift still closes the schedule", async () => {
  const db = halfDayDb({
    "vanHalfDaySchedules/rest": { ...halfDayRule, scheduleHistory: [
      { effectiveFrom: halfDayDate, value: { weekday: 3, workdayEnd: "10:30" } },
    ] },
    "workOrders/morning": { ...morning, appointmentDurationMinutes: 120, scheduledSlots: 2 },
    "workOrders/extra": { ...extra, time: "10:30", scheduledOvertime: { accepted: true, capacityEnd: "11:30" } },
  });
  const result = await createTechnicianDailyScheduleService({ db }).queueDay(halfDayDate);
  assert.equal(result.endOfDayCount, 1);
  assert.equal(result.lunchBreakCount, 0);
  assert.equal(result.results.at(-1).endOfDay, true);
});

test("pending period text exposes the exact free hour without creating a fake customer job", () => {
  assert.equal(renderPendingSlotText("13:30"), "*PENDIENTE*\n*Hora:* 1:30 PM – 2:30 PM");
});

test("work, lunch and pending queue IDs are deterministic per delivery run", () => {
  const first = deterministicQueueId({ dateKey: "2026-08-21", vanId: "VAN-2", order, deliveryKey: "auto" });
  const repeated = deterministicQueueId({ dateKey: "2026-08-21", vanId: "VAN-2", order, deliveryKey: "auto" });
  const manual = deterministicQueueId({ dateKey: "2026-08-21", vanId: "VAN-2", order, deliveryKey: "manual-test-1" });
  const lunch = deterministicLunchQueueId({ dateKey: "2026-08-21", vanId: "VAN-2", deliveryKey: "auto" });
  const pending = deterministicPendingQueueId({ dateKey: "2026-08-21", vanId: "VAN-2", slot: "13:30", deliveryKey: "auto" });
  assert.equal(first, repeated);
  assert.notEqual(first, manual);
  assert.match(first, /van-daily-work-2026-08-21-VAN-2-0830-WO-APT-1-1-auto/);
  assert.match(lunch, /van-daily-lunch-2026-08-21-VAN-2-auto/);
  assert.match(pending, /van-daily-pending-2026-08-21-VAN-2-1330-auto/);
});

test("queueDay sends a minimal lunch message between morning and afternoon work orders", async () => {
  const morningOrder = {
    ...order,
    appointmentDurationMinutes: 60,
    appointmentEndTime: "09:30",
  };
  const afternoonOrder = {
    ...order,
    id: "WO-APT-2-1",
    appointmentId: "APT-2",
    clientId: "client-2",
    propertyId: "property-2",
    time: "13:30",
    appointmentDurationMinutes: 60,
    appointmentEndTime: "14:30",
    customerFacingDescription: "Check bedroom air conditioner",
    appointmentWorkItems: [{ label: "Check Up", quantity: 1 }],
  };
  const db = createScheduleDb({
    vans: [{ id: "VAN-2", active: true, whatsappScheduleGroupName: "Van 2 Group", whatsappScheduleGroupJid: GROUP_JID }],
    workOrders: [afternoonOrder, morningOrder],
    clients: [{ id: "client-1", name: "Customer One" }, { id: "client-2", name: "Customer Two" }],
    properties: [
      { id: "property-1", name: "Pastechi House Building", operationalZone: "Oranjestad Centro", neighborhood: "Playa", accessInstructions: "Side gate" },
      { id: "property-2", operationalZone: "Noord", neighborhood: "Washington" },
    ],
    appointments: [
      { id: "APT-1", workLines: [{ technicianInstructions: "Bring cleaner" }] },
      { id: "APT-2", workLines: [{ technicianInstructions: "Call office if compressor is locked" }] },
    ],
    staff: [{ id: "tech-a", name: "Technician A" }, { id: "tech-b", name: "Technician B" }],
  });
  const service = createTechnicianDailyScheduleService({ db });
  const result = await service.queueDay("2026-08-21", { targetVanId: "VAN-2", deliveryKey: "manual-test", reason: "manual-office-van-schedule" });

  assert.equal(result.vanCount, 1);
  assert.equal(result.workOrderCount, 2);
  assert.equal(result.scheduleVisitCount, 2);
  assert.equal(result.pendingPeriodCount, 0);
  assert.equal(result.lunchBreakCount, 1);
  assert.equal(result.messageCount, 3);
  assert.equal(result.results.every((item) => item.queued), true);
  assert.equal(result.results[0].workOrderId, "WO-APT-1-1");
  assert.equal(result.results[1].lunchBreak, true);
  assert.equal(result.results[2].workOrderId, "WO-APT-2-1");
  const queued = [...db.collections.whatsappOutboundQueue.values()];
  assert.equal(queued.length, 3);
  assert.equal(queued.every((item) => item.to === GROUP_JID), true);
  assert.match(queued[0].text, /\*Trabajo 1/);
  assert.match(queued[0].text, /\*Location:\* Pastechi House Building/);
  assert.equal(queued[1].text, "*LUNCH BREAK*");
  assert.match(queued[2].text, /\*Trabajo 2/);
  assert.match(queued[2].text, /Customer Two/);
});

test("an operationally available empty regular day queues only the six sellable periods as PENDIENTE", async () => {
  const db = createScheduleDb({
    vans: [{
      id: "VAN-2",
      active: true,
      responsibleStaffId: "driver-1",
      whatsappScheduleGroupName: "Van 2 Group",
      whatsappScheduleGroupJid: GROUP_JID,
    }],
    staff: [{ id: "driver-1", name: "Driver One", active: true, availability: "Disponible", canDriveVan: true }],
  });
  const service = createTechnicianDailyScheduleService({ db });
  const result = await service.queueDay("2026-08-21", { targetVanId: "VAN-2", deliveryKey: "auto" });

  assert.equal(result.workOrderCount, 0);
  assert.equal(result.scheduleVisitCount, 0);
  assert.equal(result.lunchBreakCount, 0);
  assert.equal(result.pendingPeriodCount, 6);
  assert.equal(result.messageCount, 6);
  const pendingStarts = result.results.map((item) => item.pendingSlot);
  assert.deepEqual(pendingStarts, ["08:30", "09:30", "10:30", "13:30", "14:30", "15:30"]);
  assert.equal(pendingStarts.includes("11:30"), false);
  assert.equal(pendingStarts.includes("12:30"), false);
  const pendingRows = [...db.collections.whatsappOutboundQueue.values()];
  assert.ok(pendingRows.every(item => item.sourceOccurredAtMs === Date.parse("2026-08-21T08:00:00-04:00")));
  assert.ok(pendingRows.every(item => item.text.startsWith("*PENDIENTE*")));
});

test("a van with zero work orders but no operational driver queues zero messages", async () => {
  const db = createScheduleDb({
    vans: [{ id: "VAN-4", active: true, whatsappScheduleGroupName: "Van 4 Group", whatsappScheduleGroupJid: "120000000000000004@g.us" }],
  });
  const service = createTechnicianDailyScheduleService({ db });
  const result = await service.queueDay("2026-08-21", { targetVanId: "VAN-4" });
  assert.equal(result.workOrderCount, 0);
  assert.equal(result.scheduleVisitCount, 0);
  assert.equal(result.pendingPeriodCount, 0);
  assert.equal(result.lunchBreakCount, 0);
  assert.equal(result.messageCount, 0);
  assert.equal(db.collections.whatsappOutboundQueue.size, 0);
});

test("missing group configuration fails closed with no technician phone fallback", async () => {
  const db = createScheduleDb({
    vans: [{ id: "VAN-2", active: true, whatsappScheduleGroupName: "Van 2 Group" }],
    workOrders: [{ ...order, appointmentDurationMinutes: 60, appointmentEndTime: "09:30" }],
    clients: [{ id: "client-1", name: "Customer One" }],
    properties: [{ id: "property-1" }],
    appointments: [{ id: "APT-1" }],
    staff: [{ id: "tech-a", name: "Technician A", phone: "+2975600000" }],
  });
  const service = createTechnicianDailyScheduleService({ db });
  const result = await service.queueDay("2026-08-21", { targetVanId: "VAN-2" });
  assert.equal(result.messageCount, 1);
  assert.equal(result.results[0].queued, false);
  assert.equal(result.results[0].reason, "van-whatsapp-group-not-configured");
  assert.equal(db.collections.whatsappOutboundQueue.size, 0);
});

test('daily schedule bundles references after their own work text, chains the next work and replays without duplicates', async () => {
  const dateKey = order.date;
  const firstOrder = { ...order, id: 'ORDER-ONE', appointmentId: 'APT-REF', time: '08:30' };
  const secondOrder = { ...order, id: 'ORDER-TWO', appointmentId: 'APT-NEXT', time: '14:30' };
  const db = createScheduleDb({ vans: [groupVan], workOrders: [firstOrder, secondOrder],
    clients: [{ id: 'client-1', name: 'Synthetic Client' }], appointments: [{ id: 'APT-REF', locationSnapshot: {
      propertyId: 'property-1', dwellingId: 'synthetic-unit-4', dwellingName: 'Apartamento 4', dwellingCode: 'A-04',
      locationLabel: 'Complejo de prueba · Apartamento 4',
    }, visitReferences: {
      version: 1, notes: 'Kitchen access', location: { url: 'https://maps.google.com/?q=12,-70', label: 'Entrance' },
      files: [{ id: 'photo-001', kind: 'image', fileName: 'kitchen.jpg', mimeType: 'image/jpeg', storagePath: 'booking-references/office/photo-001', description: 'Drain connection' }],
    } }, { id: 'APT-NEXT' }] });
  const service = createTechnicianDailyScheduleService({ db });
  await service.queueDay(dateKey);
  const queue = [...db.collections.whatsappOutboundQueue.values()];
  const first = queue.find(item => item.workOrderId === 'ORDER-ONE');
  assert.equal(first.type, 'booking-reference-bundle');
  assert.match(first.messages[0].text, /\*Dirección:\* Caya G\. F\. Betico Croes 42\n\*Dirección:\* Complejo de prueba · Apartamento 4/);
  assert.doesNotMatch(first.messages[0].text, /A-04/);
  assert.match(first.messages[0].text, /Kitchen access/); assert.match(first.messages[0].text, /maps.google.com/);
  assert.match(first.messages[1].text, /Drain connection/);
  const second = queue.find(item => item.workOrderId === 'ORDER-TWO');
  assert.doesNotMatch(second.text || second.messages?.[0]?.text || '', /Apartamento 4|A-04/);
  assert.ok(second.dependsOnQueueId);
  const count = db.collections.whatsappOutboundQueue.size;
  await service.queueDay(dateKey);
  assert.equal(db.collections.whatsappOutboundQueue.size, count);
});

test('daily work messages preserve the saved apartment for normal, project and support work', () => {
  const locationSnapshot = { propertyId: 'property-1', dwellingId: 'unit-4', dwellingName: 'Apartamento 4',
    dwellingCode: 'A-04', locationLabel: 'Complejo de prueba · Apartamento 4' };
  for (const extra of [{}, { projectId: 'synthetic-project' }, { appointmentAssignmentRole: 'support' }]) {
    const message = renderVanWorkOrderText({ van: groupVan,
      order: { ...order, ...extra, dwellingId: 'unit-4', locationSnapshot },
      property: { name: 'Renamed complex', address: 'New catalog address' },
      appointment: { id: order.appointmentId, locationSnapshot: { ...locationSnapshot, dwellingName: 'Neighbor 5',
        dwellingCode: 'A-05', locationLabel: 'Wrong current name' } },
      client: { name: 'Synthetic Client' }, sequence: 1 });
    assert.match(message, /\*Dirección:\* Caya G\. F\. Betico Croes 42\n\*Dirección:\* Complejo de prueba · Apartamento 4/);
    assert.match(message, /\*Dirección:\* Caya G\. F\. Betico Croes 42/);
    assert.doesNotMatch(message, /Neighbor 5|A-05|Renamed complex|New catalog address|A-04/);
  }
});

test('support fallback uses only the linked appointment and legacy jobs keep their original property', () => {
  const locationSnapshot = { propertyId: 'property-1', dwellingId: 'unit-4', dwellingName: 'Apartamento 4', dwellingCode: 'A-04' };
  const render = (appointment, extra = {}) => renderVanWorkOrderText({ van: groupVan,
    order: { ...order, appointmentAssignmentRole: 'support', ...extra },
    property: { name: 'Synthetic complex', hasIndependentDwellings: true }, appointment,
    client: { name: 'Synthetic Client' }, sequence: 1 });
  assert.match(render({ id: order.appointmentId, locationSnapshot }), /\*Dirección:\* Apartamento 4/);
  assert.doesNotMatch(render({ id: order.appointmentId, locationSnapshot }), /A-04/);
  assert.doesNotMatch(render({ id: 'other-appointment', locationSnapshot }), /Apartamento 4|A-04/);
  assert.doesNotMatch(render({ id: order.appointmentId, locationSnapshot }, { dwellingId: 'unit-5' }), /Apartamento 4|A-04/);
  assert.match(render({ id: order.appointmentId }), /\*Location:\* Synthetic complex/);
  assert.doesNotMatch(render({ id: order.appointmentId }), /Apartamento 4|A-04/);
});

test("invoice teams receive only their own installation and capacity plus an explicit handoff, including same-day changes", async () => {
  const { createTechnicianScheduleChangeService } = require('./technicianScheduleChangeService');
  for (const otherBTU of [12, 18]) {
    const groups = [12, otherBTU].map((size, i) => ({
      vanId: 'VAN-' + (i + 1), vanName: 'Former team',
      lines: [{ id: 'line-' + i, serviceId: 'install', quantity: 1,
        label: size + 'K BTU Standard Installation · Ground Floor', equipmentSource: i ? 'customer' : 'demac' }],
    }));
    const assignments = groups.map(({ vanId }, i) => ({
      vanId, vanName: 'Van ' + (i + 1), slots: 2, role: i ? 'support' : 'primary',
    }));
    const appointment = { id: 'APT-SPLIT', status: 'confirmed', offerId: 'current', sourceInvoice: { id: 'INV-TEST' },
      workloadSupport: true, workOrderIds: ['WO-1', 'WO-2'], assignments, invoiceVanAssignments: groups };
    const orders = assignments.map(({ role, vanId }, i) => ({
      id: appointment.workOrderIds[i], vanId, appointmentId: appointment.id, bookingOfferId: 'current',
      date: '2027-01-05', time: '13:30', appointmentEndTime: '15:30', scheduledSlots: 2, airConditionerCount: 1,
      clientId: 'client', propertyId: 'site', technicianInstructions: 'Use the side gate', customerFacingDescription: '2 ACs',
      appointmentAssignmentRole: role, invoiceAssignment: groups[i].lines, status: 'Confirmada',
      ...(i ? { supportAssignmentKind: 'adhoc_rescue', supportForWorkOrderId: 'WO-1', supportReason: 'Use the side gate' } : {}),
    }));
    const db = new ReferenceDb({
      'appointments/APT-SPLIT': appointment,
      'workOrders/WO-1': orders[0], 'workOrders/WO-2': orders[1],
      'vans/VAN-1': { active: true, name: 'Van 1', whatsappScheduleGroupJid: '120000000000000001@g.us' },
      'vans/VAN-2': { active: true, name: 'Van 2', whatsappScheduleGroupJid: '120000000000000002@g.us' },
    });
    const service = createTechnicianDailyScheduleService({ db });
    await service.queueDay(orders[0].date, { deliveryKey: 'auto', reason: 'daily-van-schedule' });
    const changes = createTechnicianScheduleChangeService({ db });
    await changes.queueAdhocSupportChange({ order: orders[1], eventId: 'test-split-event' });
    const messages = [...db.records.values()].filter(row => ['van-daily-work-order', 'van-adhoc-support-change'].includes(row.notificationType));
    assert.equal(messages.length, 4);
    for (const row of messages) {
      const primary = row.vanId === 'VAN-1';
      const own = primary ? '12K BTU Standard Installation · Ground Floor · equipo vendido por DEMAC'
        : otherBTU + 'K BTU Standard Installation · Ground Floor · equipo del cliente';
      assert.ok(row.text.includes('1 × ' + own + ' · 2 cupos'));
      assert.match(row.text, /Cada equipo instala un aire distinto/);
      assert.match(row.text, primary ? /Van 2.*equipo del cliente/ : /Van 1.*equipo vendido por DEMAC/);
      assert.doesNotMatch(row.text, /Former team|2 ACs|1 spot|Apoyo operativo/);
      if (row.notificationType === 'van-daily-work-order') {
        assert.ok(row.text.includes('*Descripción:* 1 × ' + own + ' · 2 cupos'));
        assert.match(row.text, /Use the side gate/);
      }
    }
    const stale = renderVanWorkOrderText({ van: groupVan, order: orders[1],
      appointment: { ...appointment, offerId: 'different' }, staffById: new Map(), sequence: 1 });
    assert.doesNotMatch(stale, /equipo del cliente|equipo vendido por DEMAC|Cada equipo instala/);
  }
});
