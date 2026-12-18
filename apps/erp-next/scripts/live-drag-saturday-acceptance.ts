import type { BrowserAppointmentRecord } from '../lib/browser-operational';
import {
  liveOperationalStartTimes,
  type LiveOperationalCapacityState,
} from '../lib/live-operational-capacity';
import { liveDragMoveCandidates, liveMoveSource, liveMoveTargetKey, liveSwapCandidates } from '../lib/live-scheduling-move';
import { projectLiveSchedulingAppointments } from '../lib/live-scheduling';
import { getRuntimeSchedulingSettings, previewVans } from '../lib/scheduling';
import { buildOperationalWeek, type CalendarDispatchJob } from '../lib/scheduling-capacity';

function requireCondition(condition: unknown, message: string) {
  if (!condition) throw new Error(`Saturday live drag acceptance failed: ${message}`);
}

const dateKey = '2026-08-29';
const saturday = buildOperationalWeek(dateKey).find((day) => day.dateKey === dateKey);
requireCondition(Boolean(saturday) && saturday!.isOpen, 'Saturday must be an open normal operating day.');

const capacityState: LiveOperationalCapacityState = {
  vans: new Map(previewVans.map((van) => [van.id, { id: van.id, active: true, status: '' }])),
  staffProfiles: [],
  dailyAssignments: [],
  halfDaySchedules: [],
  calendarClosures: [],
  closedWeekdays: [0],
};

const assignment: CalendarDispatchJob = {
  dateKey,
  id: 'APT-SATURDAY-PRIMARY',
  customer: 'Saturday Drag Test',
  site: 'Oranjestad / Airport',
  sector: 'Oranjestad / Airport',
  start: '08:30',
  end: '09:30',
  segment: 'am',
  vanId: 'VAN-2',
  presetId: 'standard_service',
  quantity: 1,
  status: 'confirmed',
  readiness: 'ready',
  isPrimaryAssignment: true,
  customerCommunicationOwner: true,
};

const appointment = {
  id: 'APT-SATURDAY',
  dateKey,
  customer: assignment.customer,
  site: assignment.site,
  sector: assignment.sector,
  presetId: 'standard_service',
  totalQuantity: 1,
  status: 'confirmed',
  assignments: [assignment],
  primaryVanId: 'VAN-2',
  scheduledSlotCount: 1,
  scheduledDurationMinutes: 60,
  createdAt: new Date('2026-08-22T12:00:00Z').toISOString(),
} as BrowserAppointmentRecord;

const candidates = liveDragMoveCandidates(saturday!, appointment, [assignment], capacityState);
requireCondition(candidates.length > 0, 'A Saturday appointment must expose live drag destinations.');

const settings = getRuntimeSchedulingSettings();
const normalStarts = new Set(settings.serviceStartTimes);
const legacySaturdayStarts = new Set(['09:00', '10:00', '11:00', '12:00']);

for (const candidate of candidates) {
  requireCondition(normalStarts.has(candidate.start), `Candidate ${liveMoveTargetKey(candidate.vanId, candidate.start)} must use the same canonical start-time grid rendered by Live Scheduling.`);
  requireCondition(!legacySaturdayStarts.has(candidate.start), `Legacy Saturday-only start ${candidate.start} must never re-enter live drag capacity.`);
  const renderedStarts = new Set(liveOperationalStartTimes(capacityState, candidate.vanId, dateKey, settings.serviceStartTimes));
  requireCondition(renderedStarts.has(candidate.start), `Candidate ${liveMoveTargetKey(candidate.vanId, candidate.start)} must map to a rendered drop target.`);
}

requireCondition(candidates.some((candidate) => candidate.start === '13:30'), 'Saturday drag must preserve normal afternoon capacity.');
requireCondition(candidates.some((candidate) => candidate.start === '08:30'), 'Saturday drag must preserve the normal 08:30 morning start.');

console.log('Saturday live drag acceptance passed: candidate keys and rendered drop targets share one canonical Monday-Saturday schedule.');

const fifthVanCapacity = { ...capacityState, vans: new Map(capacityState.vans) };
fifthVanCapacity.vans.set('VAN-5', { id: 'VAN-5', active: true, status: '' });
const blocked = new Set([liveMoveTargetKey('VAN-5', '13:30')]);
const twoSpots = { ...appointment, scheduledSlotCount: 2, scheduledDurationMinutes: 60 };
const availableMoves = liveDragMoveCandidates(saturday!, twoSpots, [assignment], fifthVanCapacity, blocked);
requireCondition(availableMoves.some(slot => slot.vanId === 'VAN-5' && slot.start === '08:30'),
  'A new active van should be available through the canonical fleet.');
requireCondition(!availableMoves.some(slot => slot.vanId === 'VAN-5' && ['10:30', '13:30'].includes(slot.start)),
  'Move must reject any blocked start it owns, including the next service spot across lunch.');

// Synthetic live projections use a future open date, independent of the test host's timezone.
const swapDay = buildOperationalWeek('2099-12-19').find(day => day.isOpen)!;
const sample = {
  id: 'WO-A', appointmentId: 'A', vanId: 'VAN-3', date: swapDay.dateKey, time: '08:30',
  appointmentDurationMinutes: 60, scheduledSlots: 1, status: 'Confirmada', updatedAt: '2026-12-18T09:33:11Z',
};
const hold = { ...sample, id: 'WO-B', appointmentId: 'B', time: '10:30', status: 'Reserva temporal' };
const across = { ...sample, id: 'WO-C', appointmentId: 'C', vanId: 'VAN-5' };
const projected = projectLiveSchedulingAppointments([sample, hold, across], [], []);
const [a, b, c] = ['A', 'B', 'C'].map(id => projected.find(item => item.id === id)!);
function swaps(source: BrowserAppointmentRecord, records = projected, blocks = new Set<string>()) {
  return liveSwapCandidates(swapDay, source, records, records.flatMap(item => item.assignments), fifthVanCapacity, blocks);
}
requireCondition(swaps(a).has(hold.id) && swaps(b).has(sample.id), 'Holds must work as both source and destination.');
requireCondition(swaps(a).has(across.id) && swaps(b).has(across.id), 'Another Van may be targeted at the same or a different time.');
requireCondition(!swaps(a).has(sample.id), 'An appointment cannot swap with itself.');
requireCondition(liveMoveSource(b)?.updatedAt === hold.updatedAt && liveMoveSource(b)?.status === 'temporary_hold',
  'The command must use the displayed Work Order revision and hold status.');
const openForHold = liveDragMoveCandidates(swapDay, b, projected.flatMap(item => item.assignments), fifthVanCapacity);
requireCondition(openForHold.some(slot => slot.vanId === sample.vanId && slot.start === '09:30')
  && !openForHold.some(slot => slot.possibleOvertime || slot.vanId === sample.vanId && slot.start === sample.time),
  'A hold may move directly only to free regular capacity.');
for (const variation of [
  { appointmentDurationMinutes: 45 }, { scheduledSlots: 2 }, { projectId: 'SYNTHETIC' },
  { actualStartedAt: hold.updatedAt }, { status: 'Cancelada' }, { appointmentAssignmentRole: 'support' },
  { status: 'temporary_hold' }, { status: 'Reserva Temporal' }, { assignmentRole: 'support' }, { projectName: 'Demo' },
  { scheduledOvertime: { accepted: true } }, { fullDaySingleProperty: true }, { afterHoursOpenEnded: true },
]) {
  const [changed] = projectLiveSchedulingAppointments([{ ...hold, ...variation }], [], []);
  requireCondition(!swaps(a, [a, changed]).size && !swaps(changed, [a, changed]).size,
    `An incompatible reservation cannot enter either side of a swap: ${JSON.stringify(variation)}`);
}
const [alias] = projectLiveSchedulingAppointments([{ ...hold, status: 'temporary hold' }], [], []);
requireCondition(alias.status === 'temporary_hold' && !liveDragMoveCandidates(swapDay, alias, alias.assignments, fifthVanCapacity).length,
  'Legacy aliases remain visible as holds but cannot be moved through the standard silent path.');
const collision = { ...hold, id: 'WO-X', appointmentId: 'X' };
for (const time of [sample.time, hold.time]) {
  const records = projectLiveSchedulingAppointments([sample, hold, { ...collision, time }], [], []);
  requireCondition(!swaps(a, records).size, 'A third-party overlap must exclude both directions.');
  requireCondition(!swaps(a, [a, b], new Set([liveMoveTargetKey(sample.vanId, time)])).size,
    'A blocked source or destination cannot be exchanged.');
}
const [longA, longB] = projectLiveSchedulingAppointments([sample, hold].map(order => ({
  ...order, appointmentDurationMinutes: 120, scheduledSlots: 2,
})), [], []);
requireCondition(swaps(longA, [longA, longB]).has(hold.id), 'A two-spot swap may preserve an existing lunch-spanning allocation.');
requireCondition(!swaps(longA, [longA, longB], new Set([liveMoveTargetKey(hold.vanId, '13:30')])).size,
  'Every occupied spot must be validated in a multi-spot exchange.');
requireCondition(!liveSwapCandidates(saturday!, appointment, [appointment, c], [assignment], fifthVanCapacity).size,
  'Historical and different dates must never be exchanged.');
console.log('Live appointment swap and temporary hold checks passed.');
