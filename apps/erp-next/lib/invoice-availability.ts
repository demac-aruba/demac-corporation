import type { InvoicePlan } from './document-booking';

export type InvoiceLane = {
  vanId: string; vanName: string;
  // Include occupied starts so the planner cannot skip over a job.
  slots: { start: string; end: string; free: boolean }[];
};
export type InvoiceStart = {
  dateKey: string; vanId: string; vanName: string; start: string; end: string;
  spots: number;
  invoiceSupport?: { vanId: string; vanName: string; starts: string[] };
};
export type InvoiceDay = {
  dateKey: string;
  solo: InvoiceStart[];
  split: InvoiceStart[];
  open: Map<string, number>;
};
export const startKey = (vanId: string, start: string) => vanId + '|' + start;

export function arubaClock(date = new Date()) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Aruba', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(date);
}

// Preserve the invoice order. A second van can take the last complete
// units of work, never half of an installation. No rounding a split up.
export function invoiceSplitSizes(plan: InvoicePlan) {
  const sizes: number[] = [];
  let minutes = 0;
  for (let i = plan.lines.length - 1; i >= 0; i--) {
    const line = plan.lines[i];
    for (let j = 0; j < line.quantity; j++) {
      minutes += line.durationMinutesPerUnit;
      if (minutes >= plan.requiredSpots * 60 || minutes > 6 * 60) return sizes;
      if (minutes % 60 === 0) sizes.push(minutes / 60);
    }
  }
  return sizes;
}

export function invoiceDay(
  plan: InvoicePlan, dateKey: string, lanes: InvoiceLane[], today: string, clock: string,
): InvoiceDay {
  const result: InvoiceDay = { dateKey, solo: [], split: [], open: new Map() };
  if (dateKey < today) return result;
  const total = plan.requiredSpots;
  const splits = invoiceSplitSizes(plan);
  const starts = lanes.flatMap(({ vanId, vanName, slots }) => slots.flatMap(({ start, free }, i) => {
    if (!free || (dateKey === today && start + ':00' < clock)) return [];
    let n = 0;
    while (slots[i + n]?.free) n++;
    result.open.set(startKey(vanId, start), n);
    return [{ vanId, vanName, start, sequence: slots.slice(i, i + n) }];
  })).sort((a, b) => a.start.localeCompare(b.start));
  const seen = new Set<string>();
  for (const { vanId, vanName, start, sequence } of starts) {
    if (sequence.length >= total) {
      result.solo.push({ dateKey, vanId, vanName, start, end: sequence[total - 1].end, spots: total });
      continue;
    }
    for (const helperSpots of splits) {
      const spots = total - helperSpots;
      if (spots > sequence.length) continue;
      for (const helper of starts) {
        if (helper.vanId === vanId || helper.start !== start || helper.sequence.length < helperSpots) continue;
        const support = helper.sequence.slice(0, helperSpots);
        if (support.some((slot, i) => i && slot.start !== support[i - 1].end)) continue;
        const key = [start, ...[vanId + ':' + spots, helper.vanId + ':' + helperSpots].sort()].join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        result.split.push({
          dateKey, vanId, vanName, start, end: sequence[spots - 1].end, spots,
          invoiceSupport: { vanId: helper.vanId, vanName: helper.vanName, starts: support.map(s => s.start) },
        });
      }
    }
  }
  return result;
}
