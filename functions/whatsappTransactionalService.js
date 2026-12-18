const { FieldValue } = require("firebase-admin/firestore");
const { renderMessageCopy } = require('./messageCopy');
const { loadMessageCopy } = require('./messageCopyStore');

function technicianCopy(metadata, text) {
  const type = metadata.notificationType;
  const id = type === 'van-daily-work-order' ? (metadata.reason === 'visit-references-updated' ? 'van_references_updated' : 'van_work_order')
    : type === 'van-same-day-schedule-change' ? 'van_same_day_change'
    : type === 'van-adhoc-support-change' ? (metadata.supportNotificationRole === 'primary' ? 'van_support_assigned' : 'van_support_requested')
    : type === 'van-daily-lunch-break' ? 'van_lunch'
    : type === 'van-daily-end-of-day' ? 'van_end_of_day'
    : type === 'van-daily-pending-period' ? 'van_pending' : null;
  return id ? { id, language: 'es', variables: { van: metadata.vanName || metadata.vanId || '', company: 'DEMAC Professional Cooling Solutions' }, details: text } : null;
}

const ARUBA_COUNTRY_CODE = "297";
const DEFAULT_TRANSACTIONAL_PROVIDER = "wacli";
const SUPPORTED_TRANSACTIONAL_PROVIDERS = new Set(["wacli", "meta"]);
const WACLI_JID_PATTERN = /^[^@\s]{1,120}@(s\.whatsapp\.net|lid|g\.us|newsletter)$/;
const MIGRATABLE_TRANSACTIONAL_TEMPLATES = new Set([
  "appointment_confirmation",
  "appointment_reminder_24_hours",
  "technician_daily_schedule",
]);

function digitsOnly(value) {
  return String(value ?? "").replace(/\D/g, "");
}

function normalizeWhatsAppPhone(value, defaultCountryCode = ARUBA_COUNTRY_CODE) {
  const digits = digitsOnly(value);
  if (!digits) return "";
  if (digits.length === 7 && defaultCountryCode) return `${defaultCountryCode}${digits}`;
  return digits;
}

function normalizeWacliRecipient(value, defaultCountryCode = ARUBA_COUNTRY_CODE) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (WACLI_JID_PATTERN.test(raw)) return raw;
  return normalizeWhatsAppPhone(raw, defaultCountryCode);
}

function safeDocumentId(value) {
  return String(value || "unknown")
    .replaceAll("/", "_")
    .replaceAll("#", "_")
    .slice(0, 1200);
}

function isAlreadyExistsError(error) {
  return error?.code === 6 || error?.code === "already-exists" || error?.code === "ALREADY_EXISTS";
}

function validWhatsAppPhone(value) {
  return /^\d{8,15}$/.test(String(value || ""));
}

function validWacliRecipient(value) {
  const recipient = String(value || "").trim();
  return validWhatsAppPhone(recipient) || WACLI_JID_PATTERN.test(recipient);
}

function normalizeTransactionalProvider(value) {
  const provider = String(value || "").trim().toLowerCase();
  return SUPPORTED_TRANSACTIONAL_PROVIDERS.has(provider) ? provider : DEFAULT_TRANSACTIONAL_PROVIDER;
}

function normalizedLanguage(value) {
  const language = String(value || "en").trim().toLowerCase();
  if (language.startsWith("es")) return "es";
  if (language.startsWith("nl")) return "nl";
  return "en";
}

function normalizedParameters(values) {
  return Array.isArray(values) ? values.map((value) => String(value ?? "").trim()) : [];
}

function renderAppointmentTransactionalText({ reminder = false, bodyParameters = [], languageCode = "en" } = {}) {
  const values = normalizedParameters(bodyParameters);
  if (values.length < 5) return "";
  const [name, date, time, address, service] = values;
  const language = normalizedLanguage(languageCode);

  if (language === "es") {
    return [
      `Hola ${name},`,
      "",
      reminder
        ? "Este es un recordatorio de tu cita con DEMAC Professional Cooling Solutions."
        : "Tu cita con DEMAC Professional Cooling Solutions ha sido confirmada.",
      "",
      `Fecha: ${date}`,
      `Hora: ${time}`,
      `Dirección: ${address}`,
      `Servicio: ${service}`,
      "",
      "Si necesitas hacer algún cambio, responde a este mensaje.",
    ].join("\n");
  }

  if (language === "nl") {
    return [
      `Hallo ${name},`,
      "",
      reminder
        ? "Dit is een herinnering voor uw afspraak met DEMAC Professional Cooling Solutions."
        : "Uw afspraak met DEMAC Professional Cooling Solutions is bevestigd.",
      "",
      `Datum: ${date}`,
      `Tijd: ${time}`,
      `Adres: ${address}`,
      `Service: ${service}`,
      "",
      "Als u iets wilt wijzigen, kunt u op dit bericht reageren.",
    ].join("\n");
  }

  return [
    `Hello ${name},`,
    "",
    reminder
      ? "This is a reminder for your appointment with DEMAC Professional Cooling Solutions."
      : "Your appointment with DEMAC Professional Cooling Solutions has been confirmed.",
    "",
    `Date: ${date}`,
    `Time: ${time}`,
    `Address: ${address}`,
    `Service: ${service}`,
    "",
    "If you have any questions or need to make a change to your appointment, please feel free to reply to this message. We’re happy to help!",
  ].join("\n");
}

function renderTechnicianDailyScheduleText(bodyParameters = []) {
  const values = normalizedParameters(bodyParameters);
  if (values.length < 3) return "";
  const [name, date, agenda] = values;
  return [
    `Hola ${name},`,
    "",
    `Esta es tu agenda de trabajo de DEMAC para ${date}:`,
    "",
    agenda,
    "",
    "Revisa el ERP antes de salir por cualquier cambio o actualización.",
  ].join("\n");
}

function renderTransactionalText({ templateName, bodyParameters = [], languageCode = "en" } = {}) {
  const template = String(templateName || "").trim();
  if (template === "appointment_confirmation") {
    return renderAppointmentTransactionalText({ reminder: false, bodyParameters, languageCode });
  }
  if (template === "appointment_reminder_24_hours") {
    return renderAppointmentTransactionalText({ reminder: true, bodyParameters, languageCode });
  }
  if (template === "technician_daily_schedule") {
    return renderTechnicianDailyScheduleText(bodyParameters);
  }
  return "";
}

function buildLegacyMetaToWacliMigration(data = {}, activeProvider = DEFAULT_TRANSACTIONAL_PROVIDER) {
  if (normalizeTransactionalProvider(activeProvider) !== "wacli") return null;
  if (String(data.provider || "").trim().toLowerCase() !== "meta") return null;
  if (String(data.status || "queued").trim().toLowerCase() !== "queued") return null;

  const templateName = String(data.templateName || "").trim();
  if (!MIGRATABLE_TRANSACTIONAL_TEMPLATES.has(templateName)) return null;

  const to = normalizeWhatsAppPhone(data.to || data.phone || data.recipient);
  if (!validWhatsAppPhone(to)) return null;

  const text = renderTransactionalText({
    templateName,
    bodyParameters: data.bodyParameters,
    languageCode: data.languageCode,
  });
  if (!text) return null;

  return {
    provider: "wacli",
    type: "text",
    to,
    text,
    migratedFromProvider: "meta",
    migratedFromTemplateName: templateName,
    providerMigrationReason: "active-transactional-provider-wacli",
  };
}

function createWhatsAppTransactionalService({ db } = {}) {
  if (!db || typeof db.collection !== "function") {
    throw new Error("A Firestore-compatible db is required for transactional WhatsApp messaging.");
  }

  async function getTransportSettings(transaction) {
    const ref = db.collection("businessSettings").doc("whatsapp");
    const snapshot = await (transaction ? transaction.get(ref) : ref.get());
    const settings = snapshot.exists ? snapshot.data() || {} : {};
    if (settings.transactionalOutboundEnabled === false) {
      const error = new Error("DEMAC transactional WhatsApp outbound messaging is disabled in business settings.");
      error.code = "whatsapp_transactional_outbound_disabled";
      throw error;
    }
    return {
      ...settings,
      transactionalProvider: normalizeTransactionalProvider(settings.transactionalProvider),
    };
  }

  async function getMetaSenderSettings() {
    const settings = await getTransportSettings();
    const phoneNumberId = digitsOnly(settings.phoneNumberId);
    if (!/^\d{5,30}$/.test(phoneNumberId)) {
      const error = new Error("DEMAC WhatsApp Meta phoneNumberId is not configured. No Meta WhatsApp message was queued.");
      error.code = "whatsapp_phone_number_id_missing";
      throw error;
    }
    return { ...settings, phoneNumberId };
  }

  async function createQueueItem(id, payload) {
    const reference = db.collection("whatsappOutboundQueue").doc(id);
    try {
      await reference.create(payload);
      return { created: true, reference };
    } catch (error) {
      if (isAlreadyExistsError(error)) return { created: false, reference };
      throw error;
    }
  }

  async function queueWacliText({ queueId, to, text, metadata = {}, transaction } = {}) {
    const normalizedTo = normalizeWacliRecipient(to);
    if (!validWacliRecipient(normalizedTo)) {
      return { queued: false, created: false, provider: "wacli", reason: "invalid-whatsapp-recipient", to: normalizedTo, queueId: safeDocumentId(queueId) };
    }
    const normalizedText = String(text || "").trim();
    if (!normalizedText) {
      const error = new Error("A text body is required for wacli transactional messaging.");
      error.code = "whatsapp_text_missing";
      throw error;
    }
    const id = safeDocumentId(queueId);
    const payload = {
      ...metadata,
      provider: "wacli",
      type: "text",
      to: normalizedTo,
      text: normalizedText,
      status: "queued",
      createdByUserId: metadata.createdByUserId || "demac-transactional-notifications",
      createdByName: metadata.createdByName || "DEMAC",
      createdAt: FieldValue.serverTimestamp(),
      createdAtIso: new Date().toISOString(),
    };
    if (transaction) {
      // A caller that validated transport settings in this transaction can
      // commit all recipients and the one-time operator receipt together.
      transaction.create(db.collection("whatsappOutboundQueue").doc(id), payload);
      return { queued: true, created: true, existing: false, provider: "wacli", queueId: id, to: normalizedTo };
    }
    const result = await createQueueItem(id, payload);
    return { queued: true, created: result.created, existing: !result.created, provider: "wacli", queueId: id, to: normalizedTo };
  }

  async function queueWacliReferenceBundle({ queueId, to, messages, metadata = {} }) {
    const normalizedTo = normalizeWacliRecipient(to);
    if (!validWacliRecipient(normalizedTo)) return { queued: false, created: false, reason: 'invalid-whatsapp-recipient' };
    if (!Array.isArray(messages) || messages.length < 1 || messages.length > 41) throw new Error('Invalid reference bundle.');
    const id = safeDocumentId(queueId);
    const result = await createQueueItem(id, { ...metadata, provider: 'wacli', type: 'booking-reference-bundle',
      to: normalizedTo, text: messages[0].text, messages, messageIndex: 0, status: 'queued',
      createdByUserId: 'demac-transactional-notifications', createdByName: 'DEMAC',
      createdAt: FieldValue.serverTimestamp(), createdAtIso: new Date().toISOString() });
    return { queued: true, created: result.created, existing: !result.created, provider: 'wacli', queueId: id, to: normalizedTo };
  }

  async function queueMetaTemplate({
    queueId,
    to,
    templateName,
    languageCode = "en",
    bodyParameters = [],
    metadata = {},
  } = {}) {
    const normalizedTo = normalizeWhatsAppPhone(to);
    if (!validWhatsAppPhone(normalizedTo)) {
      return { queued: false, created: false, provider: "meta", reason: "invalid-whatsapp-number", to: normalizedTo, queueId: safeDocumentId(queueId) };
    }
    const normalizedTemplateName = String(templateName || "").trim();
    if (!normalizedTemplateName) {
      const error = new Error("A Meta WhatsApp template name is required for transactional messaging.");
      error.code = "whatsapp_template_name_missing";
      throw error;
    }
    const settings = await getMetaSenderSettings();
    const id = safeDocumentId(queueId);
    const result = await createQueueItem(id, {
      ...metadata,
      provider: "meta",
      to: normalizedTo,
      phoneNumberId: settings.phoneNumberId,
      templateName: normalizedTemplateName,
      languageCode: String(languageCode || "en").trim().toLowerCase() || "en",
      bodyParameters: Array.isArray(bodyParameters) ? bodyParameters.map((item) => String(item ?? "")) : [],
      status: "queued",
      createdAt: FieldValue.serverTimestamp(),
    });
    return {
      queued: true,
      created: result.created,
      existing: !result.created,
      provider: "meta",
      queueId: id,
      to: normalizedTo,
      phoneNumberId: settings.phoneNumberId,
    };
  }

  async function queueTransactionalMessage({
    messageCopy,
    messages,
    queueId,
    to,
    text,
    templateName,
    languageCode = "en",
    bodyParameters = [],
    metadata = {},
  } = {}) {
    const settings = await getTransportSettings();
    if (settings.transactionalProvider === "meta") {
      if (messages?.length > 1) throw new Error("Booking reference bundles require the configured wacli group transport.");
      return queueMetaTemplate({ queueId, to, templateName, languageCode, bodyParameters, metadata });
    }
    const copy = messageCopy || technicianCopy(metadata, text);
    if (copy) {
      const saved = await loadMessageCopy(db, copy.id, copy.language);
      text = renderMessageCopy(copy.id, copy.language, copy.variables, copy.details, saved.fields);
      metadata = { ...metadata, messageTemplateId: copy.id, messageTemplateLanguage: copy.language, messageTemplateRevision: saved.revision };
      // Reference attachment captions and order remain untouched; replace only
      // the first text item belonging to this work message.
      if (messages?.length) messages = [{ ...messages[0], text }, ...messages.slice(1)];
    }
    if (messages?.length > 1) return queueWacliReferenceBundle({ queueId, to, messages, metadata });
    const explicitText = String(text || "").trim();
    const fallbackText = explicitText ? "" : renderTransactionalText({ templateName, bodyParameters, languageCode });
    return queueWacliText({ queueId, to, text: explicitText || fallbackText, metadata });
  }

  return {
    getMetaSenderSettings,
    getTransportSettings,
    queueMetaTemplate,
    queueTransactionalMessage,
    queueWacliText,
  };
}

module.exports.ARUBA_COUNTRY_CODE = ARUBA_COUNTRY_CODE;
module.exports.DEFAULT_TRANSACTIONAL_PROVIDER = DEFAULT_TRANSACTIONAL_PROVIDER;
module.exports.MIGRATABLE_TRANSACTIONAL_TEMPLATES = MIGRATABLE_TRANSACTIONAL_TEMPLATES;
module.exports.WACLI_JID_PATTERN = WACLI_JID_PATTERN;
module.exports.buildLegacyMetaToWacliMigration = buildLegacyMetaToWacliMigration;
module.exports.createWhatsAppTransactionalService = createWhatsAppTransactionalService;
module.exports.digitsOnly = digitsOnly;
module.exports.isAlreadyExistsError = isAlreadyExistsError;
module.exports.normalizeTransactionalProvider = normalizeTransactionalProvider;
module.exports.normalizeWacliRecipient = normalizeWacliRecipient;
module.exports.normalizeWhatsAppPhone = normalizeWhatsAppPhone;
module.exports.renderTransactionalText = renderTransactionalText;
module.exports.safeDocumentId = safeDocumentId;
module.exports.validWacliRecipient = validWacliRecipient;
module.exports.validWhatsAppPhone = validWhatsAppPhone;
