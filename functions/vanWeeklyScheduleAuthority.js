'use strict';

const { createHash } = require('node:crypto');
const { canonicalizeVanCatalog, resolveCanonicalVanId } = require('./bookingVanIdentity');
const { addDays, arubaDateParts, bookingSlots, orderBlocksCapacity, timeMinutes, weekday } = require('./bookingSchedulingPrimitives');
const { workOrderCapacityInterval } = require('./bookingCapacityAvailability');
const { scheduleForDate } = require('./vanRosterHistory');

const ACTION = 'save_van_weekly_schedule';
const ROLES = new Set(['admin', 'office', 'supervisor']);
const MAX_HISTORY = 512;
const MAX_ORDERS = 1000;
const MAX_FLEET = 250;
const fail = (code, message, status = 409) => { throw Object.assign(new Error(message), { code, status }); };
const items = snap => snap.docs.map(doc => ({ ...doc.data(), id: doc.id }));

function parseChange(data) {
  const { vanId, scheduleId, expectedRevision, effectiveFrom, weekday: day, workdayStart, workdayEnd } = data;
  const validDate = typeof effectiveFrom === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)
    && Number.isFinite(Date.parse(effectiveFrom)) && addDays(effectiveFrom, 0) === effectiveFrom;
  if (!validDate || !Number.isInteger(day) || day < 1 || day > 6
    || typeof workdayStart !== 'string' || typeof workdayEnd !== 'string'
    || timeMinutes(workdayStart) === null || timeMinutes(workdayEnd) === null || workdayStart >= workdayEnd) {
    fail('schedule_input', 'Revisa la fecha, el día de lunes a sábado y las horas de inicio y fin.', 400);
  }
  if (workdayEnd > '13:30' || !bookingSlots({ scheduleEffectiveFrom: effectiveFrom, workdayStart, workdayEnd }).length) {
    fail('schedule_window', 'El medio día debe incluir al menos un cupo completo de la mañana y terminar a más tardar a la 1:30 p. m.', 400);
  }
  if (typeof vanId !== 'string' || !/^VAN-[1-9]\d{0,18}$/.test(vanId)
    || typeof scheduleId !== 'string' || !scheduleId || scheduleId.length > 256 || scheduleId.includes('/')
    || typeof expectedRevision !== 'string' || !/^(?:[0-9a-f]{64})?$/.test(expectedRevision)) {
    fail('schedule_input', 'Recarga la van y vuelve a comprobar el horario.', 400);
  }
  return { vanId, scheduleId, expectedRevision, effectiveFrom,
    value: { active: true, weekday: day, workdayStart, workdayEnd } };
}

// A weekly change can also remove the extra morning slot on the former partial day.
// Compare ownership in both directions. Never edit or silently move a reservation.
function conflicts(order, before, after, services) {
  if (!orderBlocksCapacity(order) || ['Cancelada', 'Reprogramada', 'Completada', 'Facturada', 'Pagada'].includes(order.status)) return false;
  const day = weekday(order.date);
  const wasPartial = before.weekday != null && Number(before.weekday) === day;
  const nowPartial = after.weekday === day;
  if (!wasPartial && !nowPartial) return false;
  if (before.scheduleEffectiveFrom && wasPartial && nowPartial && before.workdayStart === after.workdayStart && before.workdayEnd === after.workdayEnd) return false;
  // Some older reservations store the owned starts themselves, or only a
  // duration/end snapshot. Losing an anchor across lunch is a conflict too.
  const anchors = Array.isArray(order.scheduledSlots) ? order.scheduledSlots : null;
  const input = { ...order, scheduledSlots: anchors ? anchors.length : order.scheduledSlots,
    appointmentDurationMinutes: order.appointmentDurationMinutes || order.duration };
  const oldInterval = workOrderCapacityInterval(input, services, wasPartial);
  const interval = workOrderCapacityInterval(input, services, nowPartial);
  if (!interval || !oldInterval) return true;
  if (anchors && (!anchors.length || anchors.join() !== interval.lockSlots.join())) return true;
  if (wasPartial !== nowPartial && interval.lockSlots.join() !== oldInterval.lockSlots.join()) return true;
  if (!nowPartial) return false;
  const end = timeMinutes(after.workdayEnd);
  for (const stored of [order.appointmentEndTime, order.appointmentCapacityEndTime]) {
    if (!stored) continue;
    const minutes = timeMinutes(stored);
    if (minutes === null || minutes <= interval.start || minutes > end) return true;
  }
  return order.fullDaySingleProperty === true || interval.start < timeMinutes(after.workdayStart)
    || interval.capacityEnd > end || !interval.lockSlots.length;
}

async function protectBookings(tx, db, rule, change, aliases) {
  const { effectiveFrom, value, vanId } = change;
  const next = (rule.scheduleHistory || []).reduce((limit, entry) =>
    entry.effectiveFrom > effectiveFrom && (!limit || entry.effectiveFrom < limit) ? entry.effectiveFrom : limit, '');
  const prior = scheduleForDate(rule, effectiveFrom);
  let query = db.collection('workOrders').where('date', '>=', effectiveFrom);
  if (next) query = query.where('date', '<=', addDays(next, -1));
  const orders = await tx.get(query.limit(MAX_ORDERS + 1));
  if (orders.size > MAX_ORDERS) fail('schedule_volume', 'La agenda supera el límite de revisión automática. El horario anterior sigue vigente.');
  const days = new Set([Number(prior.weekday), value.weekday]);
  const affected = items(orders).filter(order => resolveCanonicalVanId(order.vanId ?? order.van, aliases) === vanId
    && days.has(weekday(order.date)));
  // Current orders carry their exact workload. Look up durations only for older records.
  let services = [];
  if (affected.some(order => order.serviceId && !order.scheduledSlots && !order.appointmentDurationMinutes && !order.duration)) {
    const catalog = await tx.get(db.collection('services').limit(1001));
    if (catalog.size > 1000) fail('schedule_volume', 'No se pudo verificar la duración de todos los trabajos.');
    services = items(catalog);
  }
  const conflict = affected.find(order => conflicts(order, prior, value, services));
  if (conflict) fail('schedule_booking_conflict', 'Hay un trabajo en ' + vanId + ' el ' + conflict.date
    + ' que entra en conflicto con el cambio. Revisa esa cita o elige otra fecha de inicio. No se modificó la agenda.');
}

function createVanWeeklyScheduleAuthority({ db, clock = () => new Date() }) {
  async function execute({ action, data = {}, uid }) {
    if (action !== ACTION || typeof uid !== 'string' || !uid || uid.includes('/') || !data || JSON.stringify(data).length > 2048) {
      fail('schedule_input', 'Solicitud de horario inválida.', 400);
    }
    return db.runTransaction(async tx => {
      const actor = (await tx.get(db.collection('users').doc(uid))).data();
      if (actor?.active !== true || !ROLES.has(actor.role)) fail('permission_denied', 'No tienes permiso para cambiar este horario.', 403);
      const change = parseChange(data);
      const { vanId, scheduleId, expectedRevision, effectiveFrom, value } = change;
      const [vans, schedules] = await Promise.all(['vans', 'vanHalfDaySchedules'].map(name => tx.get(db.collection(name).limit(MAX_FLEET + 1))));
      if (vans.size > MAX_FLEET || schedules.size > MAX_FLEET) fail('schedule_volume', 'No se pudo verificar la flota completa.');
      const catalog = canonicalizeVanCatalog(items(vans));
      if (!catalog.vans.some(van => van.id === vanId)) fail('schedule_van', 'La van ya no está disponible.');
      const all = items(schedules);
      const matching = all.filter(rule => rule.active !== false && resolveCanonicalVanId(rule.vanId, catalog.aliases) === vanId);
      const existing = matching[0];
      if (matching.length > 1 || (existing?.scheduleVanId && existing.scheduleVanId !== vanId)
        || all.some(rule => rule.scheduleVanId === vanId && rule.id !== scheduleId)
        || (existing ? existing.id !== scheduleId
        : scheduleId !== 'half-day-' + vanId || all.some(row => row.id === scheduleId))) {
        fail('schedule_identity', 'El horario de la van cambió o está duplicado. Recarga la flota antes de guardar.');
      }
      const rule = existing || { id: scheduleId, vanId, active: true, extraMorningSlot: '11:30' };
      // Chain to the observed revision. Retrying a lost response cannot append twice
      // or restore a version that another operator subsequently changed.
      const scheduleRevision = createHash('sha256').update(JSON.stringify([uid, change])).digest('hex');
      if (rule.scheduleRevision === scheduleRevision) return { success: true, schedule: rule, replayed: true };
      if (expectedRevision !== (rule.scheduleRevision ?? '')) fail('schedule_stale', 'Otro operador cambió el horario. Recarga y revisa las fechas.');
      const history = rule.scheduleHistory ?? [];
      if (!Array.isArray(history) || history.length >= MAX_HISTORY || (history.length && !rule.scheduleRevision)) {
        fail('schedule_history', 'El historial de la van requiere revisión antes de continuar.');
      }
      const now = clock();
      if (effectiveFrom < arubaDateParts(now).date) fail('schedule_past', 'La fecha debe ser hoy o posterior en Aruba.', 400);
      await protectBookings(tx, db, rule, change, catalog.aliases);
      const at = clock();
      if (effectiveFrom < arubaDateParts(at).date) fail('schedule_past', 'Cambió el día en Aruba. Revisa la fecha de vigencia.', 400);
      const patch = { scheduleRevision, scheduleVanId: vanId, updatedAt: at.toISOString(),
        scheduleHistory: [...history, { effectiveFrom, at: at.toISOString(), actorId: uid, value }] };
      const ref = db.collection('vanHalfDaySchedules').doc(scheduleId);
      if (existing) tx.update(ref, patch);
      else tx.set(ref, { ...rule, ...patch });
      return { success: true, schedule: { ...rule, ...patch } };
    });
  }
  return { execute };
}

module.exports = { ACTION, createVanWeeklyScheduleAuthority };
