import { readFileSync } from 'node:fs';
import {
  liveOperationalStartTimes,
  liveOperationalWindowAllows,
  liveVanCrew,
  liveVanIsHalfDay,
  type LiveOperationalCapacityState,
} from '../lib/live-operational-capacity';
import {
  appointmentDraftHydrationAllowed,
  fixedAppointmentOptions,
  optionAssignmentCapacityEnd,
  optionAssignmentIsSupport,
  optionAssignmentStart,
  optionAssignmentWorkEnd,
  optionPrimaryAssignment,
  optionSupportAssignment,
  optionSupportWindow,
} from '../lib/live-appointment-edit-state';
import { bookingActorLabel, liveJobCapacityEnd, projectLiveSchedulingAppointments, resolveCanonicalVanId } from '../lib/live-scheduling';
import { afterHoursTargetForVan, consecutiveSupportOptions, canPlanAfterHours, canPlanCoworkerSupport, weeklyRestSlotEligible, availableSlotAction, liveSchedulingInteractionActive } from '../lib/live-scheduling-interactions';
import {
  liveDragMoveCandidates,
  liveMoveTargetKey,
  projectCommittedLiveMove,
} from '../lib/live-scheduling-move';
import { buildOperationalWeek, findCandidateSlotsForDay, jobOwnsCapacityStart, reservedLaneStarts } from '../lib/scheduling-capacity';
import { arubaBookingClock, isBackdatedAppointmentTarget } from '../lib/scheduling-backdating';
import { canOfferRegularHistoricalCapacityCorrection, regularHistoricalCapacitySource } from '../lib/regular-historical-capacity';
import { getRuntimeSchedulingSettings } from '../lib/scheduling';

function requireCondition(condition: unknown, message: string) {
  if (!condition) throw new Error(`Live scheduling acceptance failed: ${message}`);
}

const appointmentDrawerCss = readFileSync('components/scheduling/live-appointment-create-drawer.module.css', 'utf8');
const schedulingReadableCss = readFileSync('components/scheduling/scheduling-readable-type.module.css', 'utf8');
requireCondition(schedulingReadableCss.includes('.readable :where(input, select, textarea)'), 'Scheduling typography must retain its ancestor selector for this cascade guard.');
for (const rule of [
  '.overlay .drawer :where(span,small,em,time,label,b){font-size:12px!important}',
  '.overlay .drawer :where(p,strong,button){font-size:12px!important}',
  '.overlay .drawer :where(input,select,textarea){font-size:14px!important}',
  '.overlay .drawer :where(input,textarea)::placeholder{font-size:14px!important}',
]) {
  requireCondition(appointmentDrawerCss.includes(rule), `The drawer must outrank Scheduling's important type minimum: ${rule}`);
}
function lastDrawerFontSize(selector: string): number {
  let size = Number.NaN;
  for (const [, selectors, declarations] of appointmentDrawerCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(',').some((candidate) => candidate.trim() === selector)) continue;
    const declaredSize = declarations.match(/font-size:\s*([\d.]+)px/);
    if (declaredSize) size = Number(declaredSize[1]);
  }
  return size;
}
for (const [selector, minimum] of [
  ['.sectionBody input', 14],
  ['.sectionBody input::placeholder', 14],
  ['.sectionBody textarea::placeholder', 14],
  ['.sectionBody label>span', 12],
  ['.emptyResult', 12],
  ['.previewBoundary', 12],
  ['.sourceOption span', 12],
  ['.searchResult strong', 12],
  ['.validateButton', 12],
] as const) {
  requireCondition(lastDrawerFontSize(selector) >= minimum, `${selector} must stay legible at a minimum of ${minimum}px.`);
}
const appointmentDrawerSource = readFileSync('components/scheduling/live-appointment-create-drawer.tsx', 'utf8');
for (const match of appointmentDrawerSource.matchAll(/fontSize:\s*(?:'([\d.]+)px'|([\d.]+))/g)) {
  requireCondition(Number(match[1] ?? match[2]) >= 12, 'Inline appointment guidance must not use miniature type.');
}

const arubaNoon = new Date('2026-09-01T16:11:00.000Z');
requireCondition(arubaBookingClock(arubaNoon).dateKey === '2026-09-01', 'Backdating checks must use the Aruba calendar date.');
requireCondition(arubaBookingClock(arubaNoon).time === '12:11', 'Backdating checks must use the Aruba local clock.');
requireCondition(isBackdatedAppointmentTarget('2026-08-31', '15:30', arubaNoon), 'A prior-day appointment must require backdating acknowledgement.');
requireCondition(isBackdatedAppointmentTarget('2026-09-01', '08:30', arubaNoon), 'A past same-day appointment must require backdating acknowledgement.');
requireCondition(isBackdatedAppointmentTarget('2026-09-01', '12:11', arubaNoon), 'The current minute must remain protected by backdating acknowledgement.');
requireCondition(!isBackdatedAppointmentTarget('2026-09-01', '12:12', arubaNoon), 'A future same-day appointment must keep the normal booking flow.');
requireCondition(!isBackdatedAppointmentTarget('2026-09-02', '08:30', arubaNoon), 'A future-day appointment must keep the normal booking flow.');

const canonicalWorkOrders = [
  {
    id: 'WO-APT-CANONICAL-1-1',
    appointmentId: 'APT-CANONICAL-1',
    clientId: 'CLIENT-STAR-MEDIA',
    propertyId: 'PROPERTY-STAR-MEDIA',
    serviceId: 'service-standard',
    date: '2026-08-18',
    time: '08:30',
    status: 'Confirmada',
    vanId: 'VAN-1',
    appointmentPresetId: 'standard_service',
    appointmentWorkLabel: 'Standard Service',
    appointmentAssignmentRole: 'primary',
    airConditionerCount: 2,
    appointmentDurationMinutes: 120,
    scheduledSlots: 2,
    problem: 'Servicio estándar para 2 aires acondicionados.',
    technicianInstructions: 'Avisar a recepción antes de entrar.\nRevisar el equipo de la oficina.',
    zone: 'Santa Cruz',
    confirmedAt: '2026-08-17T20:49:00.000Z',
    createdAt: '2026-08-17T20:49:00.000Z',
    updatedAt: '2026-08-17T20:49:00.000Z',
  },
];

const clients = [
  { id: 'CLIENT-STAR-MEDIA', name: 'Christian', company: 'Star Media DirecTV', phone: '+2975550000', whatsapp: '+2975550000', email: 'office@example.com', preferredLanguage: 'Papiamento' },
];

const properties = [
  { id: 'PROPERTY-STAR-MEDIA', name: 'Star Media Office', address: 'Santa Cruz 54 C, local 1', operationalZone: 'Santa Cruz', accessInstructions: 'Use front entrance.' },
];

const authorityAppointments = [
  { appointmentId: 'APT-CANONICAL-1', source: 'office-scheduling', createdBy: 'user-christian', createdByName: 'Christian' },
];

const canonicalAppointments = projectLiveSchedulingAppointments(canonicalWorkOrders, clients, properties, [], authorityAppointments);
requireCondition(canonicalAppointments.length === 1, 'A canonical Booking Authority work order must appear as one live appointment.');
const canonical = canonicalAppointments[0];
requireCondition(canonical.id === 'APT-CANONICAL-1', 'Canonical appointmentId must be preserved.');
requireCondition(canonical.technicianInstructions === canonicalWorkOrders[0].technicianInstructions, 'The live appointment must retain the Work Order instructions, including line breaks.');
requireCondition(!canonical.customerFacingDescription.includes('Avisar a recepción'), 'Internal technician instructions must remain separate from the customer-facing description.');
requireCondition(projectLiveSchedulingAppointments([{ ...canonicalWorkOrders[0], technicianInstructions: '  ' }], clients, properties)[0].technicianInstructions === undefined, 'Missing instructions must not be invented from the customer description or property access notes.');
requireCondition(canonical.primaryVanId === 'VAN-1', 'Canonical vanId must be projected into the live schedule.');
requireCondition(canonical.assignments[0].start === '08:30', 'Canonical start time must be preserved.');
requireCondition(canonical.assignments[0].end === '10:30', 'Canonical elapsed duration must be preserved.');
requireCondition(canonical.scheduledSlotCount === 2, 'Numeric Work Order scheduledSlots must remain capacity/history metadata.');
requireCondition(canonical.bookedByName === 'Christian', 'Canonical booking operator must be preserved.');
requireCondition(bookingActorLabel({ appointmentId: 'APT-MAYA', source: 'demac-customer-agent' }) === 'Maya', 'Customer Agent bookings must display Maya.');
requireCondition(canOfferRegularHistoricalCapacityCorrection(canonical, false, arubaNoon), 'A past confirmed single-Van Regular Booking must offer slot correction.');
requireCondition(!canOfferRegularHistoricalCapacityCorrection(canonical, true, arubaNoon), 'Project bookings must stay in the Project correction flow.');
requireCondition(!canOfferRegularHistoricalCapacityCorrection({ ...canonical, durationMinutesPerUnit: 120 }, false, arubaNoon), 'Known two-hour-per-unit service must not advertise the hourly correction.');
requireCondition(!canOfferRegularHistoricalCapacityCorrection({ ...canonical, dateKey: '2026-09-01' }, false, arubaNoon), 'A same-day booking must not offer historical correction.');
requireCondition(!canOfferRegularHistoricalCapacityCorrection({ ...canonical, status: 'temporary_hold' }, false, arubaNoon), 'A hold must not offer historical correction.');
requireCondition(!canOfferRegularHistoricalCapacityCorrection({ ...canonical, assignments: [canonical.assignments[0], canonical.assignments[0]] }, false, arubaNoon), 'A multi-Van booking must not offer historical correction.');
const regularHistoryRecord = {
  bookingAuthorityVersion: 1, status: 'confirmed', date: '2026-08-18', startTime: '08:30',
  customerId: 'CUSTOMER-1', propertyId: 'PROPERTY-1', primaryVanId: 'VAN-1',
  assignments: [{ vanId: 'VAN-1', time: '08:30', slots: 2, quantity: 2, durationMinutes: 120 }], workOrderIds: ['WO-1'],
};
requireCondition(regularHistoricalCapacitySource(regularHistoryRecord, arubaNoon)?.currentSlots === 2, 'Correction must read current slots from the fresh canonical Appointment.');
requireCondition(regularHistoricalCapacitySource({ ...regularHistoryRecord, projectId: 'PRJ-1' }, arubaNoon) === null, 'A canonical Project identity must block Regular correction even if the board label is missing.');
requireCondition(regularHistoricalCapacitySource({ ...regularHistoryRecord, assignments: [{ vanId: 'VAN-1', time: '08:30', slots: 2.5 }] }, arubaNoon) === null, 'Fractional historical slots must not be offered.');
requireCondition(regularHistoricalCapacitySource({ ...regularHistoryRecord, assignments: [{ vanId: 'VAN-1', time: '08:30', slots: 2, quantity: 1, durationMinutes: 120 }] }, arubaNoon) === null, 'A two-hour service must not be presented as an hourly slot correction.');
requireCondition(regularHistoricalCapacitySource({ ...regularHistoryRecord, regularCapacityCorrectionRequestId: 'prior-safe-correction', assignments: [{ vanId: 'VAN-1', time: '08:30', slots: 3, quantity: 2, durationMinutes: 180 }] }, arubaNoon)?.currentSlots === 3, 'A previously corrected hourly booking must allow another reviewed adjustment.');
requireCondition(regularHistoricalCapacitySource({ ...regularHistoryRecord, workOrderIds: ['WO-1', 'WO-2'] }, arubaNoon) === null, 'Multi-Work-Order booking must not be offered.');
requireCondition(regularHistoricalCapacitySource({ ...regularHistoryRecord, date: '2026-09-01' }, arubaNoon) === null, 'Canonical same-day bookings must not use the historical correction flow.');

const sixService = projectLiveSchedulingAppointments([{
  ...canonicalWorkOrders[0],
  id: 'WO-APT-SIX-1',
  appointmentId: 'APT-SIX',
  airConditionerCount: 6,
  appointmentDurationMinutes: 360,
  appointmentEndTime: '14:30',
  scheduledSlots: 6,
}], clients, properties)[0];
requireCondition(sixService.assignments[0].end === '14:30', 'Six Standard Services must keep the canonical 08:30–14:30 elapsed work interval.');
requireCondition(sixService.assignments[0].capacityEnd === '16:30', 'Six Standard Services must expose the complete 08:30–16:30 Van-capacity window alongside the shorter work estimate.');
requireCondition(sixService.assignments[0].capacitySlotStarts?.length === 6, 'Six Standard Services must own all six normal Van capacity starts.');
requireCondition(jobOwnsCapacityStart(sixService.assignments[0], '15:30'), 'Six Standard Services must not expose the 15:30 capacity start as available.');

const threeService = projectLiveSchedulingAppointments([{
  ...canonicalWorkOrders[0],
  id: 'WO-APT-THREE-1',
  appointmentId: 'APT-THREE',
  time: '09:30',
  airConditionerCount: 3,
  appointmentDurationMinutes: 180,
  appointmentEndTime: '12:30',
  scheduledSlots: 3,
}], clients, properties)[0];
requireCondition(threeService.assignments[0].end === '12:30', 'Three Standard Services must keep three real elapsed work hours.');
requireCondition(threeService.assignments[0].capacityEnd === '14:30', 'Three Standard Services must expose the end of their third owned capacity spot instead of labeling a shorter two-spot block.');
requireCondition(
  threeService.assignments[0].capacitySlotStarts?.join(',') === '09:30,10:30,13:30',
  'Three Standard Services must retain exactly three capacity spots when lunch removes a sellable anchor.',
);
requireCondition(jobOwnsCapacityStart(threeService.assignments[0], '13:30'), 'The third owned capacity spot must project into the live Van lane.');
requireCondition(!jobOwnsCapacityStart(threeService.assignments[0], '14:30'), 'Three Standard Services must not consume a fourth capacity spot.');

const sevenServiceFullDay = projectLiveSchedulingAppointments([{
  ...canonicalWorkOrders[0],
  id: 'WO-APT-SEVEN-1',
  appointmentId: 'APT-SEVEN',
  airConditionerCount: 7,
  appointmentDurationMinutes: 420,
  appointmentEndTime: '15:30',
  scheduledSlots: 6,
  fullDaySingleProperty: true,
}], clients, properties)[0];
requireCondition(sevenServiceFullDay.assignments[0].end === '15:30', 'Seven service-hours must remain a distinct work-effort estimate.');
requireCondition(sevenServiceFullDay.assignments[0].capacityEnd === '16:30', 'A full-day seven-service assignment must label the Van as reserved through 16:30, including historical Work Orders without the new snapshot.');
requireCondition(liveJobCapacityEnd(sevenServiceFullDay.assignments[0]) === '16:30', 'Every schedule presenter, including conflict cards, must use the canonical Van-capacity end instead of the shorter service-work estimate.');
requireCondition(sevenServiceFullDay.assignments[0].capacitySlotStarts?.length === 6, 'A full-day primary must continue to own all six normal capacity starts.');

const perVanAfterHoursTarget = afterHoursTargetForVan('2026-08-18', { id: 'VAN-3', name: 'Van 3' });
requireCondition(perVanAfterHoursTarget.vanId === 'VAN-3' && perVanAfterHoursTarget.vanName === 'Van 3', 'Per-Van after-hours creation must preserve the lane-selected Van.');
requireCondition(perVanAfterHoursTarget.start === '17:00' && perVanAfterHoursTarget.end === '', 'After-hours creation must reuse canonical booking with a 5 PM default and no fabricated end time.');
requireCondition(availableSlotAction('card') === 'book' && availableSlotAction('book') === 'book', 'Available card background and BOOK must open normal booking.');
requireCondition(availableSlotAction('support') === 'support', 'The explicit SUPPORT action must remain isolated from normal booking.');
requireCondition(liveSchedulingInteractionActive({ selectedAppointmentId: 'APT-CANONICAL-1' }), 'Opening appointment details or edit must pause background refresh so an unsaved draft cannot be rehydrated.');
requireCondition(!liveSchedulingInteractionActive({}), 'Background refresh must resume when no scheduling interaction is open.');
requireCondition(!appointmentDraftHydrationAllowed('APT-CANONICAL-1', 'APT-CANONICAL-1', true), 'A same-appointment refresh must never overwrite a dirty edit draft.');
requireCondition(appointmentDraftHydrationAllowed('APT-CANONICAL-1', 'APT-CANONICAL-1', false), 'A clean edit draft may synchronize a newer canonical revision.');
requireCondition(appointmentDraftHydrationAllowed('APT-CANONICAL-1', 'APT-CANONICAL-2', true), 'Opening a different appointment must hydrate its canonical draft.');

const supportFirstOptions = [{
  id: 'support-option-a',
  date: '2026-08-18',
  time: '08:30',
  endTime: '15:30',
  capacityEndTime: '16:30',
  assignments: [
    { vanId: 'VAN-2', vanName: 'Van 2', quantity: 3, slots: 3, time: '08:30', endTime: '11:30', capacityEndTime: '11:30', role: 'support' as const },
    { vanId: 'VAN-1', vanName: 'Van 1', quantity: 7, slots: 6, time: '08:30', endTime: '15:30', capacityEndTime: '16:30' },
  ],
}, {
  id: 'support-option-b',
  date: '2026-08-18',
  time: '08:30',
  endTime: '15:30',
  capacityEndTime: '16:30',
  assignments: [
    { vanId: 'VAN-1', vanName: 'Van 1', quantity: 7, slots: 6, time: '08:30', endTime: '15:30', capacityEndTime: '16:30', role: 'primary' as const },
    { vanId: 'VAN-2', vanName: 'Van 2', quantity: 3, slots: 3, time: '09:30', endTime: '12:30', capacityEndTime: '14:30', role: 'support' as const },
  ],
}, {
  id: 'support-option-c',
  date: '2026-08-18',
  time: '08:30',
  endTime: '15:30',
  capacityEndTime: '16:30',
  assignments: [
    { vanId: 'VAN-1', vanName: 'Van 1', quantity: 7, slots: 6, time: '08:30', endTime: '15:30', capacityEndTime: '16:30', role: 'primary' as const },
    { vanId: 'VAN-4', vanName: 'Van 4', quantity: 3, slots: 3, time: '13:30', endTime: '16:30', capacityEndTime: '16:30', role: 'support' as const },
  ],
}, {
  id: 'wrong-primary',
  date: '2026-08-18',
  time: '08:30',
  assignments: [{ vanId: 'VAN-4', vanName: 'Van 4', quantity: 10, slots: 10, time: '08:30', role: 'primary' as const }],
}];
const exactSupportOptions = fixedAppointmentOptions(supportFirstOptions, { dateKey: '2026-08-18', start: '08:30', vanId: 'VAN-1' });
requireCondition(exactSupportOptions.length === 3, 'Existing-appointment validation must preserve every exact support alternative.');
requireCondition(optionPrimaryAssignment(exactSupportOptions[0])?.vanId === 'VAN-1', 'An untagged primary assignment must remain primary when the API returns explicitly tagged support first.');
requireCondition(optionSupportAssignment(exactSupportOptions[0])?.vanId === 'VAN-2', 'The support recommendation must remain visible when support is returned before primary.');
requireCondition(optionAssignmentIsSupport(exactSupportOptions[0], exactSupportOptions[0].assignments[0]), 'The explicit support assignment must render as support.');
requireCondition(!optionAssignmentIsSupport(exactSupportOptions[0], exactSupportOptions[0].assignments[1]), 'The explicit primary assignment must never be mislabeled as support.');
const supportWindows = exactSupportOptions.map(optionSupportWindow);
requireCondition(supportWindows.every(Boolean), 'Every support alternative must expose a visible assignment window.');
requireCondition(supportWindows[0]?.assignment.vanId === 'VAN-2' && supportWindows[1]?.assignment.vanId === 'VAN-2', 'The same support Van may legitimately appear in more than one time window.');
requireCondition(supportWindows[0]?.start === '08:30' && supportWindows[0]?.end === '11:30', 'The first Van 2 tile must expose 08:30–11:30.');
requireCondition(supportWindows[1]?.start === '09:30' && supportWindows[1]?.end === '12:30', 'The second Van 2 tile must expose 09:30–12:30 instead of looking duplicated.');
requireCondition(new Set(supportWindows.map((window) => `${window?.assignment.vanId}|${window?.start}|${window?.end}`)).size === 3, 'Support tiles must be distinguishable by Van and exact time.');
const firstPrimary = optionPrimaryAssignment(exactSupportOptions[0])!;
requireCondition(optionAssignmentStart(exactSupportOptions[0], firstPrimary) === '08:30', 'Primary allocation start must remain explicit.');
requireCondition(optionAssignmentWorkEnd(exactSupportOptions[0], firstPrimary) === '15:30', 'Primary work estimate must remain distinct from capacity ownership.');
requireCondition(optionAssignmentCapacityEnd(exactSupportOptions[0], firstPrimary) === '16:30', 'Primary allocation UI must expose the complete reserved Van window.');

// Regression for an AM → PM drag created before operational-move v3. Duration is the
// timing authority, so a stale pre-move end snapshot must not hide the actual span.
const staleMovedWorkOrders = [{
  ...canonicalWorkOrders[0],
  id: 'WO-APT-STALE-MOVE-1',
  appointmentId: 'APT-STALE-MOVE',
  date: '2026-09-01',
  time: '13:30',
  vanId: 'VAN-3',
  appointmentEndTime: '11:30',
  scheduledSlots: 3,
  appointmentDurationMinutes: 180,
  airConditionerCount: 3,
  zone: 'Paradera / Hooiberg',
}];
const staleMovedAppointments = projectLiveSchedulingAppointments(staleMovedWorkOrders, clients, properties);
const staleMoved = staleMovedAppointments[0];
requireCondition(Boolean(staleMoved), 'A moved appointment with a stale pre-fix Work Order end snapshot must remain visible.');
requireCondition(staleMoved.primaryVanId === 'VAN-3', 'The recovered moved appointment must remain assigned to Van 3.');
requireCondition(staleMoved.assignments[0].start === '13:30', 'The recovered moved appointment must preserve its PM start time.');
requireCondition(staleMoved.assignments[0].end === '16:30', '13:30 plus three real hours must project to 16:30 despite a stale stored end.');
requireCondition(staleMoved.scheduledSlotCount === 3, 'The recovered moved appointment must preserve its capacity/history slot count.');

// Continuous-time regression: six real work hours beginning at 08:30 end at 14:30.
// Lunch is not a sellable start but does not add a synthetic hour to the appointment.
const commercialWorkOrders = [{
  ...canonicalWorkOrders[0],
  id: 'WO-APT-COMMERCIAL-1-1',
  appointmentId: 'APT-COMMERCIAL-1',
  serviceId: '',
  date: '2026-08-21',
  appointmentPresetId: 'commercial_service',
  appointmentWorkType: 'commercial_service',
  appointmentWorkLabel: 'Commercial Service',
  airConditionerCount: 2,
  appointmentDurationMinutes: 360,
  scheduledSlots: 6,
  appointmentWorkItems: [{
    id: 'commercial-work',
    presetId: 'commercial_service',
    label: 'Commercial Service',
    quantity: 2,
    durationMinutes: 360,
    durationMinutesPerUnit: 180,
    durationMode: 'per_unit',
  }],
  problem: 'Commercial Service × 2.',
}];
const commercialAppointments = projectLiveSchedulingAppointments(commercialWorkOrders, clients, properties);
const commercial = commercialAppointments[0];
requireCondition(Boolean(commercial), 'Commercial Service work order must project into Live Scheduling.');
requireCondition(commercial.workTypeId === 'commercial_service', 'Live Scheduling must preserve the operational Commercial Service identity instead of coercing it to Other.');
requireCondition(commercial.workLabel === 'Commercial Service', 'Live Scheduling must display the Work Order label snapshot.');
requireCondition(commercial.durationMinutesPerUnit === 180, 'Commercial Service must retain its three-hour per-unit snapshot.');
requireCondition(commercial.scheduledDurationMinutes === 360, 'Two Commercial Services must retain six total work hours.');
requireCondition(commercial.scheduledSlotCount === 6, 'Legacy scheduledSlots remains available as capacity/history metadata.');
requireCondition(commercial.assignments[0].start === '08:30' && commercial.assignments[0].end === '14:30', 'Six real hours starting at 08:30 must end at 14:30 without adding a synthetic lunch hour.');
requireCondition(commercial.propertyAddress === 'Santa Cruz 54 C, local 1', 'Live appointment details must expose canonical property address without a duplicate appointment copy.');
requireCondition(commercial.customerWhatsapp === '+2975550000', 'Live appointment details must expose canonical CRM WhatsApp contact.');

const operationalDay = buildOperationalWeek(canonical.dateKey).find((day) => day.dateKey === canonical.dateKey);
requireCondition(Boolean(operationalDay), 'The live appointment date must resolve to an operational day.');

const baseCapacity: LiveOperationalCapacityState = {
  vans: new Map([
    ['VAN-1', { id: 'VAN-1', active: true, status: '', responsibleStaffId: 'STAFF-TECH-1', regularHelperId: 'STAFF-HELPER-1' }],
    ['VAN-2', { id: 'VAN-2', active: true, status: '' }],
    ['VAN-3', { id: 'VAN-3', active: true, status: '' }],
    ['VAN-4', { id: 'VAN-4', active: true, status: '' }],
  ]),
  staffProfiles: [
    { id: 'STAFF-TECH-1', name: 'Miguel Technician', active: true },
    { id: 'STAFF-HELPER-1', name: 'Rafael Helper', active: true },
    { id: 'STAFF-TECH-OVERRIDE', name: 'Daily Technician', active: true },
  ],
  dailyAssignments: [],
  halfDaySchedules: [],
  calendarClosures: [],
  closedWeekdays: [0],
};

const octoberWeek = buildOperationalWeek('2026-10-03');
const saturday = octoberWeek.find((day) => day.dateKey === '2026-10-03');
const sunday = octoberWeek.find((day) => day.dateKey === '2026-10-04');
requireCondition(Boolean(saturday) && saturday!.isOpen, 'Saturday must remain a normal open operating day.');
requireCondition(saturday!.shiftLabel === '8:00 AM–5:00 PM', 'Saturday must display the configured normal full-day shift instead of a global 1 PM close.');
requireCondition(Boolean(sunday) && !sunday!.isOpen, 'Sunday must remain the global closed day.');
const saturdayRequest = {
  customer: 'Saturday Customer',
  site: 'Saturday Property',
  sector: 'Santa Cruz',
  presetId: 'standard_service' as const,
  quantity: 1,
  restriction: { halfDay: 'pm' as const },
};
const saturdayCandidates = findCandidateSlotsForDay(saturday!, saturdayRequest, []);
requireCondition(saturdayCandidates.length > 0 && saturdayCandidates.every((slot) => ['13:30', '14:30', '15:30'].includes(slot.start)), 'Saturday PM requests must use the normal afternoon work starts.');
requireCondition(findCandidateSlotsForDay(sunday!, saturdayRequest, []).length === 0, 'Sunday must not expose candidate work capacity.');
const saturdayHalfDayCapacity: LiveOperationalCapacityState = {
  ...baseCapacity,
  halfDaySchedules: [{
    id: 'HALF-SAT-VAN2',
    active: true,
    vanId: 'VAN-2',
    weekday: 6,
    workdayStart: '08:00',
    workdayEnd: '13:00',
  }],
};
requireCondition(liveOperationalWindowAllows(saturdayHalfDayCapacity, 'VAN-1', '2026-10-03', '13:30', '14:30'), 'A van without a Saturday exception must keep normal afternoon capacity.');
requireCondition(!liveOperationalWindowAllows(saturdayHalfDayCapacity, 'VAN-2', '2026-10-03', '13:30', '14:30'), 'Only the van explicitly configured for a Saturday half-day may close after 1 PM.');

const regularCrew = liveVanCrew(baseCapacity, 'VAN-1', canonical.dateKey);
requireCondition(regularCrew.label === 'Miguel Technician · Rafael Helper', 'Live van headers must show the regular technician first and helper second.');
const dailyCrewCapacity: LiveOperationalCapacityState = {
  ...baseCapacity,
  dailyAssignments: [{
    id: 'DAILY-CREW-VAN1',
    date: canonical.dateKey,
    vanId: 'VAN-1',
    driverStaffId: 'STAFF-TECH-OVERRIDE',
    helperStaffId: 'STAFF-HELPER-1',
  }],
};
requireCondition(liveVanCrew(dailyCrewCapacity, 'VAN-1', canonical.dateKey).label === 'Daily Technician · Rafael Helper', 'A daily crew override must replace the regular technician without changing the helper ordering.');

const dragCandidates = liveDragMoveCandidates(operationalDay!, canonical, canonical.assignments, baseCapacity);
requireCondition(dragCandidates.length > 0, 'A single-van appointment must expose same-day drag targets.');
requireCondition(dragCandidates.some((slot) => slot.start === '09:30'), 'Past wall-clock time must not hide a physically open manual destination.');
requireCondition(dragCandidates.some((slot) => slot.start === '10:30' && slot.end === '12:30'), 'A two-hour block must be allowed at 10:30 because lunch is not a hard conflict.');
requireCondition(dragCandidates.filter((slot) => slot.start === '15:30').every((slot) => slot.vanId !== canonical.primaryVanId && slot.possibleOvertime?.requiredSlots === 2 && slot.possibleOvertime.ordinarySlots === 1), 'An overrun may only be offered as a marked cross-Van confirmation candidate, never ordinary capacity.');
requireCondition(dragCandidates.some((slot) => slot.start === '15:30' && slot.possibleOvertime), 'The marked overrun destination must remain selectable before confirmation.');

const target = dragCandidates.find((slot) => slot.vanId !== canonical.primaryVanId) ?? dragCandidates[0];
requireCondition(Boolean(target), 'A valid target must exist for committed projection coverage.');
requireCondition(liveMoveTargetKey(target.vanId, target.start) === `${target.vanId}|${target.start}`, 'Move target keys must be deterministic.');
const projectedMove = projectCommittedLiveMove({
  appointment: canonical,
  slot: target,
  dateKey: canonical.dateKey,
  actor: { id: 'user-office', name: 'Office User' },
});
requireCondition(projectedMove.record.primaryVanId === target.vanId, 'Committed move projection must update the destination van immediately.');
requireCondition(projectedMove.record.assignments[0].start === target.start, 'Committed move projection must update the destination time immediately.');

const halfDayCapacity: LiveOperationalCapacityState = {
  ...baseCapacity,
  halfDaySchedules: [{
    id: 'HALF-TUE-VAN2',
    active: true,
    vanId: 'VAN-2',
    weekday: 2,
    workdayStart: '08:00',
    workdayEnd: '13:00',
    extraMorningSlot: '11:30',
  }],
};
requireCondition(liveVanIsHalfDay(halfDayCapacity, 'VAN-2', canonical.dateKey), 'Tuesday must resolve as Van 2 weekly half-day.');
requireCondition(
  liveOperationalStartTimes(
    halfDayCapacity,
    'VAN-2',
    canonical.dateKey,
    getRuntimeSchedulingSettings().serviceStartTimes,
  ).join('|') === '08:30|09:30|10:30|11:30|13:30|14:30|15:30',
  'Normal Scheduling and Reschedule must share the same four-slot half-day timeline.',
);
requireCondition(liveOperationalWindowAllows(halfDayCapacity, 'VAN-2', canonical.dateKey, '11:30', '12:30'), 'The canonical extra 11:30 half-day slot must remain available when a one-hour appointment fits.');
requireCondition(!liveOperationalWindowAllows(halfDayCapacity, 'VAN-2', canonical.dateKey, '13:30', '14:30'), 'Van 2 afternoon must be closed on its Tuesday half-day.');

function appointmentAt(id: string, customer: string, vanId: string, start: string, end: string, quantity: number) {
  return {
    ...canonical,
    id,
    customer,
    primaryVanId: vanId,
    totalQuantity: quantity,
    scheduledDurationMinutes: Math.max(1, Math.round((new Date(`1970-01-01T${end}:00Z`).getTime() - new Date(`1970-01-01T${start}:00Z`).getTime()) / 60_000)),
    scheduledSlotCount: Math.max(1, Math.ceil((new Date(`1970-01-01T${end}:00Z`).getTime() - new Date(`1970-01-01T${start}:00Z`).getTime()) / 3_600_000)),
    assignments: canonical.assignments.map((assignment) => ({
      ...assignment,
      id: `${id}-PRIMARY`,
      customer,
      vanId,
      start,
      end,
      quantity,
    })),
  };
}

const christianPm = appointmentAt('APT-CHRISTIAN-PM', 'Christian', 'VAN-3', '13:30', '15:30', 2);
const overtimeExample = appointmentAt('APT-OVERTIME', 'Synthetic overtime example', 'VAN-1', '08:30', '11:30', 3);
const overtimeCandidates = liveDragMoveCandidates(operationalDay!, overtimeExample, overtimeExample.assignments, baseCapacity);
const overtimeTarget = overtimeCandidates.find((slot) => slot.vanId === 'VAN-2' && slot.start === '14:30');
requireCondition(overtimeTarget?.possibleOvertime?.requiredSlots === 3 && overtimeTarget.possibleOvertime.ordinarySlots === 2 && overtimeTarget.end === '17:30', 'The three-slot / two ordinary slots case must retain all three hours and remain selectable.');
const movedPartialDay: LiveOperationalCapacityState = {
  ...baseCapacity,
  halfDaySchedules: [{
    id: 'rule-van-1', vanId: 'VAN-1', weekday: 1, active: true, workdayEnd: '13:00',
    versions: [{ effectiveFrom: '2026-12-07', weekday: 6, active: true, workdayStart: '08:00', workdayEnd: '13:00' }],
  }],
};
function existingReservation(date: string, time: string, scheduledSlots: number | string[], end: string, fullDaySingleProperty = false) {
  return projectLiveSchedulingAppointments([{
    ...canonicalWorkOrders[0], date, time, vanId: 'VAN-1', scheduledSlots, fullDaySingleProperty,
    appointmentDurationMinutes: 60, appointmentCapacityEndTime: end,
  }], clients, properties, [], [], movedPartialDay)[0].assignments[0];
}
const saturdayAfternoon = existingReservation('2026-12-12', '13:30', 2, '15:30');
requireCondition(saturdayAfternoon.capacitySlotStarts?.join('|') === '13:30|14:30', 'A normal Saturday reservation must keep its two afternoon spots after a partial-day change.');
const mondayExtra = existingReservation('2026-12-07', '11:30', 1, '12:30');
const displayed = reservedLaneStarts('2026-12-07', 'VAN-1', [mondayExtra, saturdayAfternoon], []);
requireCondition(displayed.includes('11:30') && !displayed.includes('13:30'), 'The lane must display a previously booked Monday 11:30 on its original date.');
requireCondition(!liveOperationalStartTimes(movedPartialDay, 'VAN-1', '2026-12-07', getRuntimeSchedulingSettings().serviceStartTimes).includes('11:30'), 'A grandfathered reservation must not make 11:30 ordinary capacity.');
const saturdayFull = existingReservation('2026-12-12', '08:30', 6, '16:30', true);
requireCondition(saturdayFull.capacitySlotStarts?.join('|') === '08:30|09:30|10:30|13:30|14:30|15:30', 'Existing full-day assignments must retain all six original starts, including the Saturday afternoon.');
const savedLunchEdge = existingReservation('2026-12-12', '10:30', 2, '14:30');
requireCondition(savedLunchEdge.capacitySlotStarts?.join('|') === '10:30|13:30', 'Saved capacity end selects the original grid across lunch.');
const explicitSlot = existingReservation('2026-12-07', '09:30', ['09:30', '10:30', '11:30'], '12:30');
requireCondition(explicitSlot.capacitySlotStarts?.at(-1) === '11:30', 'An explicit list of reserved starts must remain authoritative.');
requireCondition(reservedLaneStarts('2026-12-07', 'VAN-1', [], [{date: '2026-12-07', vanId: 'VAN-1', slot: '11:30'}]).includes('11:30'), 'An internal block on a retired slot stays visible for release.');

const refreshedOvertime = projectLiveSchedulingAppointments([{ ...canonicalWorkOrders[0], time: '14:30', vanId: 'VAN-2', appointmentDurationMinutes: 180, scheduledSlots: 3, appointmentEndTime: '17:30', appointmentCapacityEndTime: '17:30', operationalMoveOvertime: { accepted: true, capacityEnd: '17:30' } }], clients, properties)[0];
requireCondition(refreshedOvertime.scheduledSlotCount === 3 && refreshedOvertime.assignments[0].capacitySlotStarts?.join('|') === '14:30|15:30|16:30', 'Reload must preserve the three capacity units including the extension.');
requireCondition(refreshedOvertime.assignments[0].possibleOvertime && refreshedOvertime.assignments[0].end === '17:30', 'Reload must retain the accepted estimate, without actual overtime data.');
const maribelVan1Am = appointmentAt('APT-MARIBEL-V1-AM', 'Maribel Marquez', 'VAN-1', '08:30', '11:30', 3);
const maribelVan1Pm = appointmentAt('APT-MARIBEL-V1-PM', 'Maribel Marquez', 'VAN-1', '13:30', '16:30', 3);
const maribelVan4Pm = appointmentAt('APT-MARIBEL-V4-PM', 'Maribel Marquez', 'VAN-4', '13:30', '16:30', 3);
const screenshotJobs = [
  ...christianPm.assignments,
  ...maribelVan1Am.assignments,
  ...maribelVan1Pm.assignments,
  ...maribelVan4Pm.assignments,
];

const christianTargets = new Set(liveDragMoveCandidates(operationalDay!, christianPm, screenshotJobs, halfDayCapacity).map((slot) => liveMoveTargetKey(slot.vanId, slot.start)));
requireCondition(christianTargets.has('VAN-2|08:30'), 'A two-hour appointment must still fit Van 2 Tuesday morning when capacity is open.');
requireCondition(!christianTargets.has('VAN-2|13:30') && !christianTargets.has('VAN-2|14:30'), 'Van 2 Tuesday afternoon must not be offered as a drag target because its canonical half-day ends at 1 PM.');

const oneHour = appointmentAt('APT-ONE-HOUR', 'Quick Visit', 'VAN-3', '13:30', '14:30', 1);
const oneHourTargets = new Set(liveDragMoveCandidates(operationalDay!, oneHour, oneHour.assignments, halfDayCapacity).map((slot) => liveMoveTargetKey(slot.vanId, slot.start)));
requireCondition(oneHourTargets.has('VAN-2|11:30'), 'A one-hour appointment must be able to use Van 2 canonical 11:30 extra morning slot.');
requireCondition(!oneHourTargets.has('VAN-2|13:30'), 'A one-hour appointment must not be offered Van 2 after the 1 PM half-day cutoff.');

const maintenanceCapacity: LiveOperationalCapacityState = {
  ...baseCapacity,
  vans: new Map(baseCapacity.vans),
  dailyAssignments: [{ id: 'TUE-VAN2', date: canonical.dateKey, vanId: 'VAN-2', status: 'Mantenimiento' }],
};
const maintenanceTargets = new Set(liveDragMoveCandidates(operationalDay!, christianPm, screenshotJobs, maintenanceCapacity).map((slot) => liveMoveTargetKey(slot.vanId, slot.start)));
requireCondition(![...maintenanceTargets].some((key) => key.startsWith('VAN-2|')), 'A van in maintenance must not be exposed as a drag target that Booking Authority will reject.');

const closedDateCapacity: LiveOperationalCapacityState = {
  ...baseCapacity,
  calendarClosures: [{ id: 'CLOSED-AUG18', active: true, date: canonical.dateKey, reason: 'Company closed' }],
};
requireCondition(liveDragMoveCandidates(operationalDay!, christianPm, screenshotJobs, closedDateCapacity).length === 0, 'A canonical company closure must remove all manual drag destinations for that date.');

const realVan2ConflictJobs = [
  ...screenshotJobs,
  { ...canonical.assignments[0], id: 'WO-REAL-VAN2-AM', customer: 'Other Customer', vanId: 'VAN-2', start: '08:30', end: '09:30' },
];
const conflictTargets = new Set(liveDragMoveCandidates(operationalDay!, christianPm, realVan2ConflictJobs, halfDayCapacity).map((slot) => liveMoveTargetKey(slot.vanId, slot.start)));
requireCondition(!conflictTargets.has('VAN-2|08:30'), 'A real visible Van 2 overlap must still block manual drag inside otherwise open half-day capacity.');

const supportWorkOrders = [
  canonicalWorkOrders[0],
  {
    ...canonicalWorkOrders[0],
    id: 'WO-APT-CANONICAL-1-2',
    vanId: 'VAN-2',
    appointmentAssignmentRole: 'support',
    parentWorkOrderId: 'WO-APT-CANONICAL-1-1',
    airConditionerCount: 1,
    appointmentDurationMinutes: 60,
    scheduledSlots: 1,
  },
];
const supportedAppointments = projectLiveSchedulingAppointments(supportWorkOrders, clients, properties);
requireCondition(supportedAppointments[0].assignments.length === 2, 'Primary and support work orders must remain linked as one appointment.');
requireCondition(liveDragMoveCandidates(operationalDay!, supportedAppointments[0], supportedAppointments[0].assignments, baseCapacity).length === 0, 'Multi-van bookings must not enter simple drag.');

const fleetRecords = [
  { id: 'v4', name: 'Van 4', active: true },
  { id: 'van-1783800405341', name: 'Van 4', active: true },
];
requireCondition(resolveCanonicalVanId('v4', fleetRecords) === 'VAN-4', 'Short van aliases must resolve to canonical Van 4.');
requireCondition(resolveCanonicalVanId('van-1783800405341', fleetRecords) === 'VAN-4', 'Legacy duplicate van documents must resolve to one physical lane.');

console.log('Live scheduling acceptance passed: canonical duration drives elapsed work time while scheduled slot ownership drives capacity; flexible lunch, per-Van after-hours targeting, full-card booking, full-day Saturdays, half-days, closures and communication ownership remain protected.');

requireCondition(canPlanAfterHours('2026-09-30', '2026-09-29'), 'Future emergency must be enabled.');
requireCondition(!canPlanAfterHours('2026-09-28', '2026-09-29'), 'Past emergency remains blocked.');
const restSlot = { dateKey: '2026-09-29', today: '2026-09-28', start: '13:30', companyOpen: true, vanAvailable: true, schedule: { workdayStart: '08:00', workdayEnd: '13:00' } };
requireCondition(weeklyRestSlotEligible(restSlot), 'Weekly rest can be explicitly selected for overtime.');
requireCondition(!weeklyRestSlotEligible({ ...restSlot, vanAvailable: false }), 'Out-of-service Van is not weekly rest.');
requireCondition(!weeklyRestSlotEligible({ ...restSlot, companyOpen: false }), 'Closure cannot be overridden by weekly-rest booking.');
requireCondition(!weeklyRestSlotEligible({ ...restSlot, start: '08:30' }), 'Ordinary morning must retain normal booking.');
const restBooking = projectLiveSchedulingAppointments([{ ...canonicalWorkOrders[0], time: '13:30', vanId: 'VAN-2', appointmentDurationMinutes: 240, scheduledSlots: 4, appointmentEndTime: '17:30', appointmentCapacityEndTime: '17:30', scheduledOvertime: { accepted: true, capacityEnd: '17:30', slotStarts: ['13:30', '14:30', '15:30', '16:30'] } }], clients, properties, [], [], halfDayCapacity)[0];
requireCondition(restBooking.assignments[0].scheduledOvertime === true && restBooking.assignments[0].capacitySlotStarts?.length === 4, 'Reload must retain scheduled overtime and all four slots on a half-day.');
requireCondition(jobOwnsCapacityStart(restBooking.assignments[0], '16:30'), 'Fourth overtime slot must remain occupied after refresh.');

requireCondition(canPlanCoworkerSupport('2026-09-29'), 'Today support remains available.');
requireCondition(canPlanCoworkerSupport('2026-09-30'), 'Tomorrow support is available from an open slot.');
requireCondition(canPlanCoworkerSupport('2026-09-28'), 'Past support is available for acknowledged historical corrections.');

requireCondition(!canPlanCoworkerSupport('2026-09-31'), 'Invalid calendar dates remain blocked for support.');

const supportSlots = ['08:30', '09:30', '10:30', '13:30', '14:30', '15:30'].map(start => ({
  start, end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:30`, operational: true, occupied: false,
}));
requireCondition(consecutiveSupportOptions(supportSlots, '08:30').length === 3, 'Support offers three open morning slots and stops at lunch.');
requireCondition(consecutiveSupportOptions(supportSlots, '09:30')[1]?.end === '11:30', 'Later support start retains the correct end.');
requireCondition(consecutiveSupportOptions(supportSlots, '13:30').length === 3, 'Support offers all consecutive afternoon slots.');
requireCondition(consecutiveSupportOptions(supportSlots.map(slot => ({ ...slot, occupied: slot.start === '09:30' })), '08:30').length === 1, 'Support cannot jump an occupied slot.');
requireCondition(consecutiveSupportOptions(supportSlots.map(slot => ({ ...slot, operational: slot.start !== '10:30' })), '08:30').length === 2, 'Support stops at unavailable capacity.');
requireCondition(consecutiveSupportOptions(supportSlots, '15:30').length === 1, 'Last slot does not extend beyond end of day.');
requireCondition(consecutiveSupportOptions(supportSlots, '12:30').length === 0, 'Unsupported start fails closed.');
requireCondition(consecutiveSupportOptions(supportSlots.map(slot => ({ ...slot, occupied: true })), '08:30').length === 0, 'Occupied start offers no support duration.');


// Future date makes weekly-rest move eligibility independent of the test runner's day.
const restMoveDate = '2099-10-05';
const restMoveDay = buildOperationalWeek(restMoveDate).find(day => day.dateKey === restMoveDate)!;
const restMoveWeekday = new Date(`${restMoveDate}T12:00:00Z`).getUTCDay();
for (const vanId of ['VAN-1', 'VAN-2', 'VAN-3', 'VAN-4']) {
  const state: LiveOperationalCapacityState = { ...baseCapacity, halfDaySchedules: [{ id: `REST-${vanId}`, vanId, weekday: restMoveWeekday, active: true, workdayStart: '08:00', workdayEnd: '13:00' }] };
  const source = { ...overtimeExample, dateKey: restMoveDate, scheduledSlotCount: 4, scheduledDurationMinutes: 240, assignments: overtimeExample.assignments.map(job => ({ ...job, dateKey: restMoveDate, end: '12:30' })) };
  const targets = liveDragMoveCandidates(restMoveDay, source, source.assignments, state);
  const target = targets.find(slot => slot.vanId === vanId && slot.start === '13:30');
  requireCondition(target?.possibleOvertime?.kind === 'weekly_rest_overtime' && target.possibleOvertime.ordinarySlots === 0 && target.possibleOvertime.requiredSlots === 4 && target.end === '17:30', `${vanId} must expose the complete weekly-rest move, including the same Van.`);
  const blocker = { ...source.assignments[0], id: 'OTHER', vanId, start: '16:30', end: '17:30', capacitySlotStarts: ['16:30'] };
  requireCondition(!liveDragMoveCandidates(restMoveDay, source, [...source.assignments, blocker], state).some(slot => slot.vanId === vanId && slot.start === '13:30'), 'A late occupied slot must block the complete rest move.');
  requireCondition(!liveDragMoveCandidates(restMoveDay, source, source.assignments, { ...state, calendarClosures: [{ id: 'CLOSED', date: restMoveDate, active: true }] }).length, 'Canonical company closure cannot become overtime availability.');
  const refreshed = projectLiveSchedulingAppointments([{ ...canonicalWorkOrders[0], date: restMoveDate, time: '13:30', vanId, appointmentDurationMinutes: 240, scheduledSlots: 4, appointmentEndTime: '17:30', appointmentCapacityEndTime: '17:30', operationalMoveOvertime: { accepted: true, kind: 'weekly_rest_overtime', capacityEnd: '17:30' } }], clients, properties, [], [], state)[0];
  requireCondition(refreshed.assignments[0].scheduledOvertimeKind === 'weekly_rest_overtime' && refreshed.assignments[0].scheduledOvertime === true, 'Reload must explain the weekly-rest overtime reason.');
  requireCondition(refreshed.assignments[0].capacitySlotStarts?.join('|') === '13:30|14:30|15:30|16:30', 'Reload must retain all four weekly-rest capacity slots.');
}
console.log('Weekly-rest move acceptance passed: every Van, same-Van move, four slots, occupied tail, canonical closure and refreshed capacity.');
