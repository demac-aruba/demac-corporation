const { ACTIONS: CUSTOMER_ALERT_ACTIONS, createCustomerAlerts } = require('./customerAlerts');
const { ACTIONS: CATALOG_ACTIONS, createServiceCatalogEditing } = require('./serviceCatalogEditing');
const { ACTION: WEEKLY_SCHEDULE_ACTION, createVanWeeklyScheduleAuthority } = require('./vanWeeklyScheduleAuthority');
const { ACTIONS: ROSTER_ACTIONS, createVanRosterAuthority } = require('./vanRosterAuthority');
const { ACTIONS: CHARGE_ACTIONS, createAppointmentCharges } = require('./appointmentCharges');
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");
const { onRequest } = require("firebase-functions/v2/https");
const { cleanText } = require("./bookingAuthorityCore");
const { OFFICE_BOOKING_API_VERSION, OFFICE_BOOKING_ACTIONS } = require("./officeBookingAuthority");
const { createOfficeBookingPartialWrapper } = require("./officeBookingAuthorityPartialWrapper");
const {
  communicationError,
  createAppointmentCommunicationAuthority,
} = require("./appointmentCommunicationAuthority");
const {
  VAN_SCHEDULE_ACTIONS,
  createVanScheduleCommunicationAuthority,
} = require("./vanScheduleCommunicationAuthority");
const { createAfterHoursAuthority } = require("./bookingAfterHours");

const COMMUNICATION_ACTIONS = new Set([
  "get_appointment_communication",
  "update_appointment_communication",
  "send_appointment_communication",
]);
const CREATE_ACTIONS = new Set([
  OFFICE_BOOKING_ACTIONS.CREATE_APPOINTMENT,
  OFFICE_BOOKING_ACTIONS.CREATE_TEMPORARY_HOLD,
  OFFICE_BOOKING_ACTIONS.CREATE_APPOINTMENT_WITH_TEXT,
  OFFICE_BOOKING_ACTIONS.CREATE_TEMPORARY_HOLD_WITH_TEXT,
]);
const AFTER_HOURS_ACTIONS = new Set([
  "create_after_hours_emergency",
  "prepare_rest_day_overtime",
  "create_rest_day_overtime",
  "prepare_capacity_overtime",
  "create_capacity_overtime",
]);

function officeActor(identity = {}) {
  return {
    source: "office-scheduling",
    id: cleanText(identity.uid, 160),
    name: cleanText(identity.name || identity.email, 160),
  };
}

function createOfficeBookingAuthorityFacade({ db, verifyIdToken } = {}) {
  if (!db || typeof db.collection !== "function") throw new Error("A Firestore-compatible db is required.");
  if (typeof verifyIdToken !== "function") throw new Error("verifyIdToken is required.");

  // The partial-completion wrapper is the canonical base Booking Authority delegate.
  // It handles ordinary booking/lifecycle actions plus record_partial_completion and
  // schedule_remaining_work, while this facade continues to own specialized
  // communication, van-schedule communication, and after-hours actions.
  const partialWrapper = createOfficeBookingPartialWrapper({ db, verifyIdToken });
  const baseApi = partialWrapper.api;
  const communication = createAppointmentCommunicationAuthority({ db, apiVersion: OFFICE_BOOKING_API_VERSION });
  const vanSchedules = createVanScheduleCommunicationAuthority({ db, apiVersion: OFFICE_BOOKING_API_VERSION });
  const afterHours = createAfterHoursAuthority({ db });
  const charges = createAppointmentCharges({ db });
  const catalog = createServiceCatalogEditing({ db });
  const roster = createVanRosterAuthority({ db });
  const weeklySchedule = createVanWeeklyScheduleAuthority({ db });
  const customerAlerts = createCustomerAlerts({ db });

  async function handle(request) {
    if (request.method === "OPTIONS") return { status: 204, body: null };
    if (request.method !== "POST") return { status: 405, body: { success: false, error: { code: "method_not_allowed", message: "POST is required.", details: {} } } };
    const action = cleanText(request.body?.action, 120);
    const data = request.body?.data || {};
    const command = action === WEEKLY_SCHEDULE_ACTION ? weeklySchedule
      : CUSTOMER_ALERT_ACTIONS.has(action) ? customerAlerts
      : ROSTER_ACTIONS.has(action) ? roster
      : CATALOG_ACTIONS.has(action) ? catalog
      : CHARGE_ACTIONS.has(action) ? charges : null;
    if (command) {
      try {
        const token = /^Bearer\s+(\S+)$/i.exec(request.headers?.authorization || "")?.[1];
        if (!token) return { status: 401, body: { success: false, error: { code: "unauthenticated", message: "Inicia sesión en DEMAC ERP." } } };
        let decoded;
        try { decoded = await verifyIdToken(token, true); } catch { return { status: 401, body: { success: false, error: { code: "unauthenticated", message: "Tu sesión expiró." } } }; }
        const result = await command.execute({ action, data, uid: decoded.uid || decoded.sub });
        return { status: 200, body: result };
      } catch (error) {
        return { status: error.status || 500, body: { success: false, error: { code: error.code || "charge_internal", message: error.status ? error.message : "No se confirmó el resultado. Reintenta la misma operación o recarga para verificar." } } };
      }
    }
    if (data.charges != null && (CREATE_ACTIONS.has(action) || AFTER_HOURS_ACTIONS.has(action))) {
      const token = /^Bearer\s+(\S+)$/i.exec(request.headers?.authorization || '')?.[1];
      try { if (!token) throw Error('Missing token'); await verifyIdToken(token, true); }
      catch { return { status: 401, body: { success: false, error: { code: 'unauthenticated', message: 'Inicia sesión de nuevo para registrar importes.' } } }; }
    }
    const legacyGlobalReminderUpdate = action === "update_appointment_communication" && !cleanText(data.recipientId, 180);
    const specialized = COMMUNICATION_ACTIONS.has(action) || VAN_SCHEDULE_ACTIONS.has(action) || AFTER_HOURS_ACTIONS.has(action);

    // Everything that is not a facade-owned specialized action must flow through
    // the partial wrapper so the production entrypoint recognizes the new lifecycle
    // actions and preserves its executed-history guards.
    if (!specialized || legacyGlobalReminderUpdate) return partialWrapper.handle(request);

    try {
      const identity = await baseApi.authenticate(request);
      let result;
      if (VAN_SCHEDULE_ACTIONS.has(action)) {
        result = await vanSchedules.execute({ action, data, identity });
      } else if (AFTER_HOURS_ACTIONS.has(action)) {
        const method = action === 'prepare_rest_day_overtime' ? 'prepareRestDayOvertime'
          : action === 'create_rest_day_overtime' ? 'createRestDayOvertime'
          : action === 'prepare_capacity_overtime' ? 'prepareCapacityOvertime'
          : action === 'create_capacity_overtime' ? 'createCapacityOvertime' : 'createEmergency';
        result = await afterHours[method]({
          project: data.project,
          overtimeConsent: data.overtimeConsent,
          requestId: data.requestId,
          customerId: data.customerId,
          propertyId: data.propertyId,
          dwellingId: data.dwellingId,
          requesterId: data.requesterId,
          accessContactId: data.accessContactId,
          workLines: data.workLines,
          presetId: data.presetId,
          serviceId: data.serviceId,
          quantity: data.quantity,
          requestedDate: data.requestedDate,
          requestedTime: data.requestedTime,
          requiredVanId: data.requiredVanId,
          customerFacingDescription: data.customerFacingDescription,
          technicianInstructions: data.technicianInstructions,
          recipientSelections: data.recipientSelections,
          visitReferences: data.visitReferences,
          charges: data.charges,
          actor: officeActor(identity),
        });
      } else {
        result = await communication.execute({ action, data, identity });
      }
      return { status: 200, body: result };
    } catch (error) {
      return communicationError(error);
    }
  }

  return {
    afterHours,
    baseApi,
    communication,
    partialWrapper,
    vanSchedules,
    handle,
    version: OFFICE_BOOKING_API_VERSION,
  };
}

let defaultFacade;
function getDefaultFacade() {
  if (!defaultFacade) {
    defaultFacade = createOfficeBookingAuthorityFacade({
      db: getFirestore(),
      verifyIdToken: (token, checkRevoked = false) => getAuth().verifyIdToken(token, checkRevoked),
    });
  }
  return defaultFacade;
}

exports.officeBookingAuthority = onRequest(
  { region: "us-central1", memory: "256MiB", timeoutSeconds: 60 },
  async (request, response) => {
    response.set("Access-Control-Allow-Origin", "*");
    response.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    response.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    const result = await getDefaultFacade().handle(request);
    if (result.status === 204) {
      response.status(204).send("");
      return;
    }
    response.status(result.status).json(result.body);
  },
);

module.exports.AFTER_HOURS_ACTIONS = AFTER_HOURS_ACTIONS;
module.exports.COMMUNICATION_ACTIONS = COMMUNICATION_ACTIONS;
module.exports.createOfficeBookingAuthorityFacade = createOfficeBookingAuthorityFacade;
