const {
  BOOKING_ERROR_CODES,
  BookingAuthorityError,
} = require("./bookingAuthorityCore");
const {
  businessDateOpen,
  supportCapacityLock,
} = require("./bookingAdhocSupport");
const {
  candidateAvailability,
  ROUTE_POLICIES,
} = require("./bookingCapacityAvailability");
const { canonicalizeSchedulingData } = require("./bookingVanIdentity");
const {
  capacitySlotsForOwnership,
  isHalfDay,
  normalizeRouteConfig,
  resolveAssignment,
  resolveCrewMembership,
  weekday,
  snapshotItems,
  timeMinutes,
} = require("./bookingSchedulingPrimitives");

const { crewForDate } = require("./vanRosterHistory");

function realDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T12:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function invalid(message) {
  throw new BookingAuthorityError(BOOKING_ERROR_CODES.INVALID_REQUEST, message);
}

async function internalVanBlocks(db, action, data, actor) {
  const locks = db.collection("bookingCapacityLocks");
  if (action === "list_internal_blocks") {
    if (
      ![data.start, data.end].every(realDate) ||
      !(Date.parse(data.end) - Date.parse(data.start) <= 6 * 86400000) ||
      data.start > data.end
    )
      invalid("Rango de fechas inválido.");
    const snap = await locks
      .where("internalSlotDate", ">=", data.start)
      .where("internalSlotDate", "<=", data.end)
      .get();
    return {
      blocks: snapshotItems(snap)
        .filter((item) => item.kind === "internal" && item.active && item.slot)
        .map(({ blockId, date, vanId, slot, reason }) => ({
          blockId,
          date,
          vanId,
          slot,
          reason,
        })),
    };
  }
  if (action !== "create_internal_block" && action !== "release_internal_block") invalid("Acción desconocida.");
  const { blockId, date, vanId, start, count } = data;
  const reason = typeof data.reason === "string" ? data.reason.trim() : "";
  if (action === "create_internal_block" && (!reason || reason.length > 160 ||
      !Number.isInteger(count) || count < 1 || count > 6 || !realDate(date) ||
      typeof vanId !== "string" || !/^VAN-[1-9]\d*$/.test(vanId) ||
      typeof start !== "string" || timeMinutes(start) === null)) {
    invalid("Revisa la van, la fecha, los spots y el motivo.");
  }
  if (typeof blockId !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(blockId))
    invalid("Identificador inválido.");
  const record = locks.doc("INTERNAL-" + blockId);
  return db.runTransaction(async (tx) => {
    const previous = (await tx.get(record)).data();
    const by = {
      id: actor.id,
      name: actor.name || actor.id,
      at: new Date().toISOString(),
    };
    if (action === "release_internal_block") {
      if (!previous) invalid("Bloqueo desconocido.");
      if (!previous.active) return { success: true };
      const refs = previous.slots.map((time) =>
        locks.doc(supportCapacityLock(previous.date, previous.vanId, time).id),
      );
      const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
      if (snapshots.some((s) => s.data()?.blockId !== blockId || s.data().kind !== "internal" || s.data().active !== true))
        invalid("Cambió el propietario del spot.");
      for (const [index, ref] of refs.entries()) {
        const lock = supportCapacityLock(previous.date, previous.vanId, previous.slots[index]);
        tx.set(ref, { ...lock, active: false });
      }
      tx.set(record, { active: false, releasedBy: by }, { merge: true });
      return { success: true };
    }
    if (previous) {
      if (
        previous.reason !== reason ||
        previous.vanId !== vanId ||
        previous.date !== date ||
        previous.start !== start ||
        previous.slots.length !== count
      )
        invalid("Solicitud duplicada con cambios.");
      return { success: true };
    }
    // Daily reads retain legacy Van aliases. Do not scan catalogs or all staff/absence records.
    const dated = name => tx.get(db.collection(name).where("date", "==", date)).then(snapshotItems);
    const [workOrders, vans, dailyVanAssignments, vanHalfDaySchedules, calendar, closures] = await Promise.all([
      dated("workOrders"), tx.get(db.collection("vans")).then(snapshotItems), dated("dailyVanAssignments"),
      tx.get(db.collection("vanHalfDaySchedules")).then(snapshotItems),
      tx.get(db.collection("businessSettings").doc("business-calendar")), dated("calendarClosures"),
    ]);
    const canonical = canonicalizeSchedulingData({ workOrders, vans, dailyVanAssignments, vanHalfDaySchedules, properties: [] });
    const van = canonical.vans.find(item => item.id === vanId);
    if (!van || !businessDateOpen(date, calendar.exists ? [{...calendar.data(), id: "business-calendar"}] : [], closures)) {
      invalid("Van o fecha no disponible.");
    }

    const halfDay = isHalfDay(vanId, date, canonical.vanHalfDaySchedules);
    const slots = capacitySlotsForOwnership(start, count, halfDay);
    if (slots.length !== count || slots.some((slot, i) => timeMinutes(slot) !== timeMinutes(start) + 60 * i)) {
      invalid("Selecciona spots disponibles y consecutivos.");
    }
    if (halfDay) {
      const schedule = canonical.vanHalfDaySchedules.find(item => item.active !== false && item.vanId === vanId && Number(item.weekday) === weekday(date));
      const opens = timeMinutes(schedule.workdayStart || "08:00");
      const closes = timeMinutes(schedule.workdayEnd || "13:00");
      if (opens === null || closes === null || timeMinutes(start) < opens || timeMinutes(slots.at(-1)) + 60 > closes) {
        invalid("El bloqueo excede el horario de la van.");
      }
    }

    const savedCrew = resolveCrewMembership(van, date, canonical.dailyVanAssignments);
    const defaultCrew = crewForDate(van, date);
    const staffIds = [...new Set([savedCrew.driverStaffId || defaultCrew.responsibleStaffId,
      savedCrew.helperStaffId || defaultCrew.regularHelperId,
      savedCrew.additionalHelperStaffId || defaultCrew.additionalHelperId].filter(Boolean))];
    const serviceIds = [...new Set(canonical.workOrders.filter(order => order.vanId === vanId
      && !(Number(order.scheduledSlots) > 0) && !(Number(order.appointmentDurationMinutes) > 0))
      .map(order => order.serviceId).filter(Boolean))];
    const readDocuments = async (name, ids) => {
      const snapshots = await Promise.all(ids.map(id => tx.get(db.collection(name).doc(id))));
      return snapshots.filter(snap => snap.exists).map(snap => ({id: snap.id, ...snap.data()}));
    };
    const [profiles, absences, services] = await Promise.all([
      readDocuments("staffProfiles", staffIds),
      Promise.all(staffIds.map(id => tx.get(db.collection("staffAbsences").where("staffId", "==", id)).then(snapshotItems))),
      readDocuments("services", serviceIds),
    ]);
    canonical.services = services;
    const assignment = resolveAssignment(van, date, profiles, canonical.dailyVanAssignments, absences.flat());
    const routeConfig = {
      ...normalizeRouteConfig(),
      routePolicy: ROUTE_POLICIES.ADVISORY,
    };
    if (
      !candidateAvailability({
        date,
        time: start,
        van,
        assignment,
        data: canonical,
        routeConfig,
        allocation: {
          quantity: 1,
          slots: count,
          durationMinutes: 60 * count,
          fullDay: false,
        },
      })
    )
      invalid("Selecciona spots disponibles y consecutivos.");
    const entries = slots.map((slot) => supportCapacityLock(date, vanId, slot));
    const refs = entries.map((entry) => locks.doc(entry.id));
    const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
    if (snapshots.some((s) => s.exists && s.data().active !== false))
      invalid("Otro operador ya ocupó uno de los spots.");
    const base = {
      kind: "internal",
      active: true,
      blockId,
      date,
      vanId,
      reason,
      billable: false,
    };
    entries.forEach((entry, i) =>
      tx.set(refs[i], { ...entry, ...base, internalSlotDate: date }),
    );
    tx.set(record, {
      ...base,
      start,
      slots,
      nonBillableMinutes: 60 * count,
      createdBy: by,
    });
    return { success: true };
  });
}
module.exports = { internalVanBlocks };
