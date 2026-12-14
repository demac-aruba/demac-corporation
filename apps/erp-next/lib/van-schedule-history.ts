export type VanScheduleHistoryEntry = {
  effectiveFrom: string;
  at: string;
  actorId: string;
  value: { active: true; weekday: number; workdayStart: string; workdayEnd: string };
};

export type VanScheduleHistory = {
  scheduleRevision?: string;
  scheduleVanId?: string;
  /** Derived on read only. Absent when the original rule applies. */
  scheduleEffectiveFrom?: string;
  scheduleHistory?: VanScheduleHistoryEntry[];
};

type WeeklyRule = VanScheduleHistory & {
  active?: boolean;
  weekday?: number | string;
  workdayStart?: string;
  workdayEnd?: string;
};

// Match Functions: the original fields are the frozen baseline. History is appended
// in commit order, which also breaks ties when a future change is corrected.
export function scheduleForDate<T extends WeeklyRule | undefined>(rule: T, date: string): T {
  if (!rule || rule.active === false || !Array.isArray(rule.scheduleHistory)) return rule;
  let selected: VanScheduleHistoryEntry | undefined;
  for (const entry of rule.scheduleHistory) {
    if (entry.effectiveFrom <= date && (!selected || entry.effectiveFrom >= selected.effectiveFrom)) selected = entry;
  }
  if (!selected) return rule;
  const { active, weekday, workdayStart, workdayEnd } = selected.value;
  return { ...rule, active, weekday, workdayStart, workdayEnd, scheduleEffectiveFrom: selected.effectiveFrom };
}

// Legacy readers resolve the original Van reference against their own catalog.
// Dated versions instead belong to the canonical lane pinned when saved.
export function scheduleLane(rule: VanScheduleHistory, legacyLane: string) {
  return rule.scheduleEffectiveFrom && rule.scheduleVanId ? rule.scheduleVanId : legacyLane;
}

export function upcomingSchedules(rule: WeeklyRule | undefined, today: string) {
  const upcoming = new Map<string, VanScheduleHistoryEntry>();
  for (const entry of rule?.scheduleHistory ?? []) {
    if (entry.effectiveFrom > today) upcoming.set(entry.effectiveFrom, entry);
  }
  return [...upcoming.values()].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
}

// Dated partial days share Booking Authority's four morning anchors. A shift
// can end later than its last full bookable spot. Payroll keeps exact hours.
const morningSpots = [
  { start: '08:30', end: '09:30' }, { start: '09:30', end: '10:30' },
  { start: '10:30', end: '11:30' }, { start: '11:30', end: '12:30' },
];
const clock = /^([01]\d|2[0-3]):[0-5]\d$/;

function fullMorningSpots({ workdayStart, workdayEnd }: WeeklyRule) {
  if (!workdayStart || !workdayEnd || !clock.test(workdayStart) || !clock.test(workdayEnd)) return [];
  return morningSpots.filter(slot => slot.start >= workdayStart && slot.end <= workdayEnd);
}

export function datedPartialDayStarts(window: WeeklyRule) {
  return fullMorningSpots(window).map(slot => slot.start);
}

export function validWeeklyWindow(start: string, end: string) {
  return end <= '13:30' && fullMorningSpots({ workdayStart: start, workdayEnd: end }).length > 0;
}

export function datedPartialDayAllows(window: WeeklyRule, start: string, end?: string) {
  const spots = fullMorningSpots(window);
  if (!spots.some(slot => slot.start === start)) return false;
  return end === undefined || (clock.test(end) && end > start && end <= spots[spots.length - 1].end);
}
