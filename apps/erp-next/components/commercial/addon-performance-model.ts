import { answers, type Answer, type Guidance, type objections } from './guided-items';
import type { DocumentType } from './documents-types';

export type { Answer };
export type Offer = 'coating' | 'upgrade';
// A Firestore user document ID cannot contain a slash. Empty filters mean all operators.
export const UNKNOWN = '/unknown';
export type SourceDocument = {
  id: string;
  number: string;
  type: DocumentType;
  date: string;
  createdBy?: string;
  sourceEstimateId?: string;
  lines: { quantity: number; guided?: Pick<Guidance, 'role' | 'coating' | 'upgrade'> }[];
};
export type Entry = Pick<SourceDocument, 'id' | 'number' | 'type' | 'date'> & {
  operator: string;
  offer: Offer;
  answer: Answer;
  quantity: number;
};
export type Filters = { operator: string; from: string; to: string; offer: Offer | '' };
export type Stats = {
  accepted: number;
  declined: number;
  pending: number;
  notApplicable: number;
  decided: number;
  conversion: number | null;
  reasons: Record<keyof typeof objections, number>;
};

function validDay(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0000')) return false;
  const instant = Date.parse(day);
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === day;
}

export function validRange({ from, to }: Pick<Filters, 'from' | 'to'>) {
  return (!from || validDay(from)) && (!to || validDay(to)) && (!from || !to || from <= to);
}

// The stored dates are already Aruba business days. UTC arithmetic on date-only
// strings keeps comparisons independent of the browser's time zone and DST.
export function previousPeriod(filters: Filters): Filters | null {
  const { from, to } = filters;
  if (!from || !to || !validRange(filters)) return null;
  const end = Date.parse(from) - 86_400_000;
  const start = end - (Date.parse(to) - Date.parse(from));
  if (start < Date.parse('0001-01-01')) return null;
  return { ...filters, from: new Date(start).toISOString().slice(0, 10), to: new Date(end).toISOString().slice(0, 10) };
}

export function extractEntries(doc: SourceDocument): Entry[] {
  // The estimate retains the original operator and date when converted.
  if (doc.sourceEstimateId) return [];
  const operator = typeof doc.createdBy === 'string' && doc.createdBy.trim() ? doc.createdBy : UNKNOWN;
  const { id, number, type, date } = doc;
  const entries: Entry[] = [];
  for (const { quantity, guided } of doc.lines) {
    if (guided?.role !== 'main') continue;
    for (const offer of ['coating', 'upgrade'] as const) {
      const answer = guided[offer];
      if (answer === undefined) continue;
      if (typeof answer !== 'string' || !Object.hasOwn(answers, answer) ||
          !Number.isSafeInteger(quantity) || quantity <= 0 || !validDay(date)) {
        throw new Error('Invalid saved add-on decision. Check the source document.');
      }
      entries.push({ id, number, type, date, operator, offer, answer, quantity });
    }
  }
  return entries;
}

export function filterEntries(entries: readonly Entry[], filters: Filters) {
  if (!validRange(filters)) return [];
  const { operator, from, to, offer } = filters;
  return entries.filter(e => (!operator || e.operator === operator) && (!offer || e.offer === offer) &&
    (!from || e.date >= from) && (!to || e.date <= to));
}

function emptyStats(): Stats {
  return {
    accepted: 0, declined: 0, pending: 0, notApplicable: 0, decided: 0, conversion: null,
    reasons: { budget: 0, unwanted: 0, already_covered: 0 },
  };
}

function add(stats: Stats, { answer, quantity }: Entry) {
  if (answer === 'pending') stats.pending += quantity;
  else if (answer === 'not_applicable') stats.notApplicable += quantity;
  else {
    if (answer === 'accepted') stats.accepted += quantity;
    else {
      stats.declined += quantity;
      stats.reasons[answer] += quantity;
    }
    stats.decided += quantity;
    stats.conversion = 100 * stats.accepted / stats.decided;
  }
}

export function summarize(entries: readonly Entry[], filters: Filters) {
  const total = emptyStats();
  const byOperator = new Map<string, Stats>();
  const byOffer = new Map<Offer, Stats>();
  for (const entry of filterEntries(entries, filters)) {
    const operatorStats = byOperator.get(entry.operator) ?? emptyStats();
    const offerStats = byOffer.get(entry.offer) ?? emptyStats();
    add(total, entry);
    add(operatorStats, entry);
    add(offerStats, entry);
    byOperator.set(entry.operator, operatorStats);
    byOffer.set(entry.offer, offerStats);
  }
  return { total, byOperator, byOffer };
}
