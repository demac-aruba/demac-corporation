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
  snapshotItems,
  timeMinutes,
} = require("./bookingSchedulingPrimitives");

function invalid(message) {
  throw new BookingAuthorityError(BOOKING_ERROR_CODES.INVALID_REQUEST, message);
}

async function internalVanBlocks(db, action, data, actor) {
  const locks = db.collection("bookingCapacityLocks");
  if (action === "list_internal_blocks") {
    if (
      ![data.start, data.end].every((value) =>
        /^\d{4}-\d{2}-\d{2}$/.test(value),
      ) ||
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
  const { blockId, date, vanId, start, count } = data;
  if (typeof blockId !== "string" || !/^[\da-f-]{36}$/i.test(blockId))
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
      if (snapshots.some((s) => s.data()?.blockId !== blockId))
        invalid("Cambió el propietario del spot.");
      for (const ref of refs) tx.set(ref, { active: false }, { merge: true });
      tx.set(record, { active: false, releasedBy: by }, { merge: true });
      return { success: true };
    }
    const reason = String(data.reason || "").trim();
    if (
      !reason ||
      reason.length > 160 ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 6 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !/^\d\d:\d\d$/.test(start)
    )
      invalid("Revisa fecha, spots y motivo.");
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
    const names = [
      "workOrders",
      "vans",
      "staffProfiles",
      "dailyVanAssignments",
      "staffAbsences",
      "vanHalfDaySchedules",
      "businessSettings",
      "calendarClosures",
      "services",
    ];
    const dated = ["workOrders", "dailyVanAssignments", "calendarClosures"];
    const rows = await Promise.all(
      names.map(async (name) => [
        name,
        snapshotItems(
          await tx.get(
            dated.includes(name)
              ? db.collection(name).where("date", "==", date)
              : db.collection(name),
          ),
        ),
      ]),
    );
    const canonical = canonicalizeSchedulingData({
      ...Object.fromEntries(rows),
      properties: [],
    });
    const van = canonical.vans.find((v) => v.id === vanId);
    if (
      !van ||
      !businessDateOpen(
        date,
        canonical.businessSettings,
        canonical.calendarClosures,
      )
    )
      invalid("Van o fecha no disponible.");
    const slots = capacitySlotsForOwnership(
      start,
      count,
      isHalfDay(vanId, date, canonical.vanHalfDaySchedules),
    );
    const assignment = resolveAssignment(
      van,
      date,
      canonical.staffProfiles,
      canonical.dailyVanAssignments,
      canonical.staffAbsences,
    );
    const routeConfig = {
      ...normalizeRouteConfig(),
      routePolicy: ROUTE_POLICIES.ADVISORY,
    };
    if (
      slots.length !== count ||
      slots.some((s, i) => timeMinutes(s) !== timeMinutes(start) + 60 * i) ||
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
