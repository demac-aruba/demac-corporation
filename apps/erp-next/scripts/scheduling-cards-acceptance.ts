import assert from 'node:assert/strict';
import { projectLiveSchedulingAppointments } from '../lib/live-scheduling';
import { assignmentReservationLabel, assignmentReservedSlots, hasServiceWorkEstimate, schedulingAssignmentSummary, schedulingWorkSummary } from '../lib/scheduling-card-presentation';
import { schedulingProjectLabel, schedulingProjectLabelFromSnapshots } from '../lib/scheduling-project-labels';

const base = { id: 'SYNTHETIC-WO-1', appointmentId: 'SYNTHETIC-APT', date: '2026-09-18',
  time: '08:30', vanId: 'VAN-1', status: 'confirmed', appointmentPresetId: 'other',
  appointmentWorkLabel: 'Other', appointmentDurationMode: 'manual', appointmentDurationMinutes: 360,
  appointmentEndTime: '14:30', appointmentCapacityEndTime: '16:30', scheduledSlots: 6, fullDaySingleProperty: true,
  appointmentWorkItems: [{ id: 'synthetic', presetId: 'other', label: 'Other', quantity: 1, durationMode: 'manual' }],
};
const [manual] = projectLiveSchedulingAppointments([base, { ...base, id: 'SYNTHETIC-WO-2', vanId: 'VAN-2' }], [], []);
for (const job of manual.assignments) {
  assert.equal(assignmentReservedSlots(job), 6);
  assert.equal(job.capacityEnd, '16:30');
  assert.equal(job.end, '14:30', 'presentation never overwrites the technical duration');
  assert.equal(schedulingWorkSummary(manual, job.quantity), 'Other', 'manual capacity is not an AC unit or an invented Project relation');
}
assert.equal(hasServiceWorkEstimate(manual), false);
const [partial] = projectLiveSchedulingAppointments([{ ...base, scheduledSlots: 2, appointmentDurationMinutes: 120,
  appointmentEndTime: '10:30', appointmentCapacityEndTime: '10:30', fullDaySingleProperty: false }], [], []);
assert.equal(assignmentReservedSlots(partial.assignments[0]), 2);
assert.equal(partial.assignments[0].capacityEnd, '10:30');
assert.doesNotMatch(schedulingWorkSummary(partial), /Full day|Project/);
const [mixed] = projectLiveSchedulingAppointments([{ ...base, appointmentPresetId: 'standard_service', appointmentDurationMode: 'per_unit',
  appointmentWorkItems: [
    { id: 'line-1', presetId: 'standard_service', label: 'Standard service', quantity: 2, durationMode: 'per_unit' },
    { id: 'line-2', presetId: 'deep_cleaning', label: 'Deep cleaning', quantity: 1, durationMode: 'per_unit' },
  ] }], [], []);
assert.equal(schedulingWorkSummary(mixed), 'Standard service · 2 units + Deep cleaning · 1 unit');
assert.equal(schedulingWorkSummary(mixed, 99), 'Standard service + Deep cleaning', 'no appointment total copied onto each Van');
assert.equal(hasServiceWorkEstimate(mixed), true);

// Same input as loadLiveSchedulingAppointmentsFast: only Work Orders, no
// supplemental appointment or invoice reads. Support is deliberately first.
const install = { id: 'work-1', serviceId: 'install', label: '12K BTU Standard Installation', quantity: 1 };
const second = { ...install, id: 'work-2' };
const primary = { id: 'main', appointmentId: 'invoice-appointment', date: '2027-01-05', time: '13:30',
  appointmentEndTime: '15:30', scheduledSlots: 2, appointmentDurationMinutes: 120, status: 'confirmed',
  vanId: 'VAN-3', clientId: 'customer', propertyId: 'site', bookingOfferId: 'offer',
  appointmentAssignmentRole: 'primary', appointmentWorkItems: [install, second], invoiceAssignment: [install] };
const support = { ...primary, id: 'helper', vanId: 'VAN-1', appointmentAssignmentRole: 'support',
  supportForWorkOrderId: 'main', workloadSupport: true, supportAssignmentKind: 'adhoc_rescue',
  appointmentWorkItems: [], invoiceAssignment: [second] };
const [same] = projectLiveSchedulingAppointments([support, primary], [], []);
for (const job of same.assignments) {
  assert.equal(schedulingAssignmentSummary(same, job), '1 × 12K BTU Standard Installation');
  assert.equal(assignmentReservationLabel(job), '2 slots reserved');
  assert.equal(job.capacityEnd, '15:30');
}
assert.equal(same.workSummaryLines?.length, 2, 'global appointment still describes the two services');
const other = { ...second, serviceId: 'install-18', label: '18K BTU Standard Installation' };
const [distinct] = projectLiveSchedulingAppointments([
  { ...support, invoiceAssignment: [{ ...other, equipmentSource: 'customer' }] },
  { ...primary, appointmentWorkItems: [install, other], invoiceAssignment: [{ ...install, equipmentSource: 'demac' }] },
], [], []);
assert.deepEqual(distinct.assignments.map(job => schedulingAssignmentSummary(distinct, job)), [
  '1 × 12K BTU Standard Installation · Sold by DEMAC', '1 × 18K BTU Standard Installation · Customer’s own AC',
]);
const [grouped] = projectLiveSchedulingAppointments([
  { ...primary, appointmentWorkItems: [{ ...install, quantity: 2 }], invoiceAssignment: [{ ...install, equipmentSource: 'customer' }] },
  { ...support, invoiceAssignment: [{ ...install, equipmentSource: 'demac' }] },
], [], []);
assert.deepEqual(grouped.assignments.map(job => schedulingAssignmentSummary(grouped, job)), [
  '1 × 12K BTU Standard Installation · Customer’s own AC', '1 × 12K BTU Standard Installation · Sold by DEMAC',
]);
for (const patch of [{ bookingOfferId: 'old' }, { propertyId: 'other' }, { invoiceAssignment: [install] },
  { invoiceAssignment: [{ ...second, quantity: 2 }] }, { invoiceAssignment: [] }]) {
  const [invalid] = projectLiveSchedulingAppointments([primary, { ...support, ...patch }], [], []);
  for (const job of invalid.assignments) assert.equal(schedulingAssignmentSummary(invalid, job), 'Van assignment pending verification');
}
const [solo] = projectLiveSchedulingAppointments([primary, { ...support, status: 'cancelled' }], [], []);
assert.equal(solo.assignments.length, 1);
assert.equal(solo.assignments[0].invoiceAssignment, undefined);
console.log('PASS invoice cards: exact per-van units, BTU, equipment source, slots and stale split rejection');
const singleService = { ...base, appointmentPresetId: 'standard_service', appointmentDurationMode: 'per_unit',
  appointmentWorkItems: [{ id: 'standard', presetId: 'standard_service', label: 'Standard service', quantity: 4, durationMode: 'per_unit' }], quantity: 4 };
const [split] = projectLiveSchedulingAppointments([singleService, { ...singleService, id: 'SYNTHETIC-SUPPORT', vanId: 'VAN-2',
  appointmentAssignmentRole: 'support', quantity: 3, appointmentWorkItems: [{ ...singleService.appointmentWorkItems[0], quantity: 3 }] }], [], []);
assert.equal(schedulingWorkSummary(split), 'Standard service · 7 units');
assert.equal(schedulingWorkSummary(split, split.assignments[0].quantity), 'Standard service · 4 units');
assert.equal(schedulingWorkSummary(split, split.assignments[1].quantity), 'Standard service · 3 units');
const [itemOnly] = projectLiveSchedulingAppointments([{ ...singleService, quantity: undefined }], [], []);
assert.equal(schedulingWorkSummary(itemOnly, itemOnly.assignments[0].quantity), 'Standard service · 4 units', 'a canonical work-item quantity must precede the legacy default of one');
const [legacy] = projectLiveSchedulingAppointments([{ id: 'unknown', appointmentId: 'unknown', date: base.date, time: base.time, vanId: 'VAN-1' }], [], []);
assert.equal(schedulingWorkSummary(legacy), 'Work details pending verification');
assert.equal(hasServiceWorkEstimate(legacy), false);
assert.equal(assignmentReservedSlots({ capacitySlotStarts: ['08:30', '08:30', '09:30'] }), 2);
console.log('PASS card projections: per-assignment six/two slots, technical/capacity separation, all service lines, manual/unknown quantities and no invented Project identity');

const linkedAppointment = { ...manual, customerId: 'SYNTHETIC-CUSTOMER', siteId: 'SYNTHETIC-PROPERTY' };
const project = {
  id: 'SYNTHETIC-PROJECT', projectNumber: 'SYNTHETIC-001', name: 'Synthetic VRF project',
  customerId: linkedAppointment.customerId, siteId: linkedAppointment.siteId,
  phases: [{ id: 'phase-1', name: 'Installation', status: 'Completed' }],
  assignments: manual.workOrderIds!.map((workOrderId) => ({
    projectId: 'SYNTHETIC-PROJECT', appointmentId: manual.id, workOrderId, phaseId: 'phase-1',
  })),
};
const state = (projects: unknown[]) => ({ version: 1, projects });
const label = schedulingProjectLabel(linkedAppointment, state([project]));
assert.deepEqual(label, { projectId: project.id, name: project.name, phaseNames: ['Installation'] });
for (const job of linkedAppointment.assignments) {
  assert.equal(schedulingWorkSummary(linkedAppointment, job.quantity, label), 'Project · Synthetic VRF project · Installation');
  assert.equal(assignmentReservedSlots(job), 6);
  assert.equal(job.end, '14:30');
  assert.equal(job.capacityEnd, '16:30');
}
assert.equal(hasServiceWorkEstimate(mixed, label), false, 'a linked Project never inherits a service-unit estimate');
assert.equal(assignmentReservedSlots(partial.assignments[0]), 2);
assert.doesNotMatch(schedulingWorkSummary(partial, 2, label), /Full day|unit|Other/);
for (const patch of [{ id: 'unrelated-appointment' }, { customerId: 'wrong-customer' }, { siteId: 'wrong-property' },
  { workOrderId: 'wrong-wo', workOrderIds: ['wrong-wo'] }, { customerId: undefined }]) {
  assert.equal(schedulingProjectLabel({ ...linkedAppointment, ...patch }, state([project])), undefined);
}
assert.equal(schedulingWorkSummary(manual, 1, schedulingProjectLabel(manual, state([project]))), 'Other');
for (const patch of [{ projectId: 'wrong-project' }, { appointmentId: 'wrong-appointment' }, { workOrderId: 'wrong-wo' }]) {
  assert.equal(schedulingProjectLabel(linkedAppointment, state([{ ...project, assignments: project.assignments.map((link) => ({ ...link, ...patch })) }])), undefined);
}
assert.equal(schedulingProjectLabel(linkedAppointment, state([project, { ...project, name: 'Duplicate identity' }])), undefined);
assert.equal(schedulingProjectLabel(linkedAppointment, state([project, { ...project, id: 'another-project', assignments: project.assignments.map(link => ({ ...link, projectId: 'another-project' })) }])), undefined);
assert.equal(schedulingProjectLabel(linkedAppointment, state([{ ...project, name: 'Renamed project' }]))?.name, 'Renamed project');
for (const invalid of [null, {}, { version: 1, projects: [null, {}, { ...project, assignments: [null, 42, {}] }] }]) {
  assert.equal(schedulingProjectLabel(linkedAppointment, invalid), undefined);
}
assert.deepEqual(schedulingProjectLabel(linkedAppointment, state([{ ...project, phases: [null, 42, {}] }]))?.phaseNames, []);
const operatorProject = {
  ...project,
  serverVersion: 2,
  type: 'VRF Project', status: 'Planned' as const,
  customerName: 'Synthetic Customer', location: 'Synthetic Property', technicianInstructions: 'Use west gate',
  slotsPerWorkDay: 6, slotDurationMinutes: 60, estimatedLaborHours: 12, scheduledFutureHours: 6, actualLaborHours: 0,
  phases: [{ ...project.phases[0], status: 'Completed' as const, estimatedLaborHours: 12, actualLaborHours: 0 }],
  assignments: project.assignments.map(link => ({ ...link, scheduledHours: 6 })),
};
assert.deepEqual(schedulingProjectLabelFromSnapshots(linkedAppointment, [operatorProject]), label,
  'Scheduling-only Project data must show the exact verified Project name to an operator.');
assert.equal(schedulingProjectLabelFromSnapshots(linkedAppointment, [operatorProject, operatorProject]), undefined,
  'Duplicate Project identities must not produce an arbitrary operator label.');
assert.equal(schedulingProjectLabelFromSnapshots({ ...linkedAppointment, siteId: 'wrong-property' }, [operatorProject]), undefined);
assert.equal(schedulingProjectLabelFromSnapshots(linkedAppointment, [{ ...operatorProject,
  assignments: operatorProject.assignments.map(link => ({ ...link, workOrderId: 'wrong-wo' })) }]), undefined);
console.log('PASS Project labels: exact appointment/work-order/customer/property links, ambiguous/stale/malformed rejection, phase/name refresh and unchanged per-Van capacity');
