// The top-level rule is the original schedule. Each change is a dated snapshot.
export type VanHalfDayVersion = {
  effectiveFrom: string;
  weekday: number;
  active: boolean;
  workdayStart: string;
  workdayEnd: string;
  extraMorningSlot?: string;
  notes?: string;
  savedBy?: string;
};

type VanHalfDayHistory = { versions?: VanHalfDayVersion[]; extraMorningSlot?: string };

export function vanHalfDayScheduleOnDate<T extends VanHalfDayHistory>(schedule: T, date: string): T;
export function vanHalfDayScheduleOnDate<T extends VanHalfDayHistory>(schedule: T | undefined, date: string): T | undefined;
export function vanHalfDayScheduleOnDate<T extends VanHalfDayHistory>(schedule: T | undefined, date: string) {
  if (!Array.isArray(schedule?.versions)) return schedule;
  let selected: VanHalfDayVersion | undefined;
  for (const version of schedule.versions) {
    if (typeof version?.effectiveFrom !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(version.effectiveFrom)) continue;
    if (version.effectiveFrom <= date && (!selected || version.effectiveFrom >= selected.effectiveFrom)) {
      selected = version;
    }
  }
  if (!selected) return schedule;
  return {
    ...schedule,
    weekday: selected.weekday,
    active: selected.active,
    workdayStart: selected.workdayStart,
    workdayEnd: selected.workdayEnd,
    extraMorningSlot: selected.extraMorningSlot ?? schedule.extraMorningSlot,
  };
}
