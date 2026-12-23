import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AuthPrincipal } from '../lib/security';
import type { EmployeePayrollSettings } from '../lib/employee-attendance';
import type { PayrollAdjustment, BonusDraft } from '../lib/employee-bonuses';

// This fixture intercepts every fetch and owns its synthetic REST destination.
// Do not inherit the app's loopback preview routing from an enclosing build.
process.env.NEXT_PUBLIC_ISOLATED_PREVIEW = 'false';
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'demo-demac-bonuses';
process.env.NEXT_PUBLIC_FIREBASE_API_KEY = 'synthetic';
process.env.NEXT_PUBLIC_FIREBASE_APP_ID = 'synthetic';
process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN = 'demo-demac-bonuses.firebaseapp.com';
process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET = 'demo-demac-bonuses.appspot.com';
process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID = '123';
const session = require('../lib/firebase/session');
session.requireFirebaseWebSession = async () => ({ idToken: 'synthetic' });
const rest = require('../lib/firebase/firestore-rest') as typeof import('../lib/firebase/firestore-rest');
const { payrollBonusReport, payrollBonusCsv, saveEmployeeBonus, voidEmployeeBonus, isActiveBonusEmployee, bonusCategoryLabel } = require('../lib/employee-bonuses') as typeof import('../lib/employee-bonuses');
const { payrollPeriodBounds } = require('../lib/employee-attendance') as typeof import('../lib/employee-attendance');
const { buildPayrollAccountingPdf } = require('../lib/payroll-accounting-pdf') as typeof import('../lib/payroll-accounting-pdf');
const { summarizeEmployee, payrollPeriodFromDates } = require('../lib/employee-payroll') as typeof import('../lib/employee-payroll');
const principal: AuthPrincipal = { userId: 'synthetic-owner', displayName: 'Synthetic Owner', role: 'super_admin', active: true, capabilities: new Set(['payroll_sensitive.view']) };
const employees = [{ id: 'staff-one', name: 'Synthetic One', active: true }, { id: 'staff-two', name: 'Synthetic Two', active: true }];
const liveProfiles = new Map(employees.map(profile => [profile.id, { ...profile }]));
const period = payrollPeriodBounds('2026-09-14');
const legacy: PayrollAdjustment = { id: 'legacy-bonus', employeeId: 'legacy-one', employeeName: 'Synthetic One', type: 'bonus', amountAfl: 100, date: '2026-09-14', concept: 'Legacy attendance award', payrollPeriodId: period.id, status: 'active', createdAt: '2026-09-14T12:00:00Z', updatedAt: '2026-09-14T12:00:00Z' };
const deduction: PayrollAdjustment = { ...legacy, id: 'legacy-deduction', type: 'deduction', amountAfl: 50 };
const database = new Map<string, EmployeePayrollSettings>([['legacy-one', { id: 'legacy-one', name: 'Synthetic One', weekdayHours: 8, weeklyHalfDayWeekday: 3, payrollAdjustments: [legacy, deduction] }]]);
const versions = new Map([['legacy-one', 1]]);
let patchCount = 0, denied = false, unknownOutcome = false;
let concurrentWrite: (() => void) | null = null;
const stamp = (id: string) => `2026-09-14T12:00:00.${String(versions.get(id) ?? 0).padStart(6, '0')}Z`;
const document = (id: string) => ({ name: `projects/demo-demac-bonuses/databases/(default)/documents/employeePayrollSettings/${id}`, fields: rest.encodeFirestoreFields(database.get(id) as unknown as Record<string, unknown>), updateTime: stamp(id) });
const reply = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (request, init) => {
  const url = new URL(String(request)), id = decodeURIComponent(url.pathname.split('/').at(-1)!);
  assert.equal(url.hostname, 'firestore.googleapis.com');
  if (url.pathname.includes('/documents/staffProfiles/')) {
    assert.match(url.pathname, /projects\/demo-demac-bonuses\/databases\/\(default\)\/documents\/staffProfiles\//);
    assert.equal(init?.method ?? 'GET', 'GET');
    const profile = liveProfiles.get(id);
    return profile ? reply({ fields: rest.encodeFirestoreFields(profile) }) : reply({}, 404);
  }
  assert.match(url.pathname, /projects\/demo-demac-bonuses\/databases\/\(default\)\/documents(?:\/employeePayrollSettings\/|:batchGet|:commit)/);
  if (denied) return reply({ error: { status: 'PERMISSION_DENIED', message: 'Synthetic rules denial' } }, 403);
  if (url.pathname.endsWith(':batchGet')) return reply(JSON.parse(String(init?.body)).documents.map((name: string) => {
    const key = name.split('/').at(-1)!; return database.has(key) ? { found: document(key) } : { missing: name };
  }));
  if (url.pathname.endsWith(':commit')) {
    const write = JSON.parse(String(init?.body)).writes[0], key = write.update.name.split('/').at(-1)!;
    assert.equal(write.currentDocument.updateTime, stamp(key));
    const changes = rest.decodeFirestoreFields(write.update.fields);
    database.set(key, { ...database.get(key), ...changes, id: key }); versions.set(key, (versions.get(key) ?? 0) + 1); patchCount++;
    return reply({ commitTime: stamp(key) });
  }
  if (init?.method !== 'PATCH') return database.has(id) ? reply(document(id)) : reply({}, 404);
  patchCount += 1;
  if (concurrentWrite) { const run = concurrentWrite; concurrentWrite = null; run(); }
  if ((database.has(id) && url.searchParams.get('currentDocument.updateTime') !== stamp(id)) || (!database.has(id) && url.searchParams.get('currentDocument.exists') !== 'false')) return reply({ error: { status: 'FAILED_PRECONDITION', message: 'Version changed' } }, 409);
  const changes = rest.decodeFirestoreFields(JSON.parse(String(init.body)).fields);
  assert.deepEqual(url.searchParams.getAll('updateMask.fieldPaths').sort(), Object.keys(changes).sort());
  database.set(id, { ...database.get(id), ...changes, id }); versions.set(id, (versions.get(id) ?? 0) + 1);
  if (unknownOutcome) { unknownOutcome = false; throw new Error('Connection lost after commit'); }
  return reply(document(id));
};
const settings = () => [...database.values()];
const draft = (id: string, employeeId = 'staff-one', category: BonusDraft['category'] = 'service_sales'): BonusDraft => ({ id, employeeId, date: '2026-09-14', amount: '25.50', category, concept: 'Approved service sales commission' });
const save = (value: BonusDraft, actor = principal) => saveEmployeeBonus({ employee: employees.find((item) => item.id === value.employeeId)!, employees, settings: settings(), period, draft: value, principal: actor });

async function main() {
  let report = payrollBonusReport(settings(), employees, period);
  assert.equal(report.total, 100); assert.equal(report.byEmployee['staff-one'], 100); assert.deepEqual(report.issues, []);
  assert.equal(payrollBonusReport(settings(), employees, payrollPeriodBounds('2026-09-27')).total, 0);
  await save(draft('one'));
  assert.equal(database.size, 1, 'Legacy settings are reused, not duplicated');
  assert.equal(database.get('legacy-one')!.weeklyHalfDayWeekday, 3);
  assert.deepEqual(database.get('legacy-one')!.payrollAdjustments![1], deduction, 'Deductions remain byte-for-byte unchanged');
  const beforeRetry = patchCount; await save(draft('one')); assert.equal(patchCount, beforeRetry, 'Exact replay performs no second write');
  liveProfiles.get('staff-one')!.active = false;
  await assert.rejects(save(draft('offboarded-during-entry')), /Only active employees/);
  await save(draft('one')); // Acknowledging a committed request does not create a new bonus.
  liveProfiles.delete('staff-one');
  await assert.rejects(save(draft('missing-profile')), /Only active employees/);
  liveProfiles.set('staff-one', { ...employees[0] });
  await assert.rejects(saveEmployeeBonus({ employee: employees[0], employees: [{ ...employees[0], active: false }],
    settings: settings(), period, draft: draft('stale-selection'), principal }), /Only active employees/);
  assert.equal(patchCount, beforeRetry);
  const today = '2026-12-23';
  assert.equal(isActiveBonusEmployee({ ...employees[0], employmentStartedAt: today }, today), true);
  assert.equal(isActiveBonusEmployee({ ...employees[0], employmentStartedAt: '2026-12-24' }, today), false);
  assert.equal(isActiveBonusEmployee({ ...employees[0], employmentEndedAt: '2026-12-15' }, today), false);
  assert.equal(isActiveBonusEmployee({ ...employees[0], active: false }, today), false);
  assert.equal(isActiveBonusEmployee({ ...employees[0], availability: 'Vacaciones' }, today), true);
  await assert.rejects(save({ ...draft('one'), amount: '26.00' }), /different details/);
  for (const amount of ['', '0', '-1', 'Infinity', 'NaN', '1.001', '1e3', '9'.repeat(40)]) await assert.rejects(save({ ...draft('invalid'), amount }), /positive Afl/);
  for (const date of ['2026-08-26', '2026-09-27', '2026-02-30']) await assert.rejects(save({ ...draft('invalid'), date }));
  await assert.rejects(save({ ...draft('invalid'), concept: '  ' }), /concept/);
  await assert.rejects(save(draft('unauthorized'), { ...principal, role: 'technician', capabilities: new Set() }), /restricted/);
  await assert.rejects(save(draft('inactive'), { ...principal, active: false }), /restricted/);
  denied = true; await assert.rejects(save(draft('denied')), /Synthetic rules denial/); denied = false;
  assert.equal(database.get('legacy-one')!.payrollAdjustments!.length, 3);

  concurrentWrite = () => {
    const record = database.get('legacy-one')!;
    database.set('legacy-one', { ...record, weeklyHalfDayWeekday: 5, payrollAdjustments: [...record.payrollAdjustments!, { ...legacy, id: 'concurrent', amountAfl: 10, concept: 'Other approved award' }] });
    versions.set('legacy-one', versions.get('legacy-one')! + 1);
  };
  await save(draft('race'));
  assert.equal(database.get('legacy-one')!.weeklyHalfDayWeekday, 5);
  assert.deepEqual(database.get('legacy-one')!.payrollAdjustments!.map((item) => item.id), ['legacy-bonus', 'legacy-deduction', 'one', 'concurrent', 'race']);
  unknownOutcome = true;
  await assert.rejects(save(draft('unknown')), /Connection lost/);
  await save(draft('unknown'));
  assert.equal(database.get('legacy-one')!.payrollAdjustments!.filter((item) => item.id === 'unknown').length, 1);
  for (const category of ['perfect_attendance', 'achievement', 'service_sales', 'equipment_sales', 'other'] as const) await save(draft(`category-${category}`, 'staff-two', category));
  assert.equal(database.size, 2);
  assert.equal(database.get('staff-two')!.sourceStaffId, 'staff-two');

  report = payrollBonusReport(settings(), employees, period);
  const cancelling = report.bonuses.find((item) => item.id === 'legacy-bonus')!;
  await assert.rejects(voidEmployeeBonus({ bonus: { ...cancelling, amountAfl: 999 }, employee: employees[0], principal, reason: 'Stale amount' }), /details changed/);
  await assert.rejects(voidEmployeeBonus({ bonus: cancelling, employee: employees[0], principal, reason: '' }), /cancellation reason/);
  await voidEmployeeBonus({ bonus: cancelling, employee: employees[0], principal, reason: 'Duplicate legacy award' });
  await voidEmployeeBonus({ bonus: cancelling, employee: employees[0], principal, reason: 'Duplicate legacy award' });
  await assert.rejects(voidEmployeeBonus({ bonus: cancelling, employee: employees[0], principal, reason: 'Repeated cancellation' }), /different details/);
  const cancelled = database.get('legacy-one')!.payrollAdjustments![0];
  assert.equal(cancelled.status, 'voided'); assert.equal(cancelled.voidReason, 'Duplicate legacy award'); assert.equal(cancelled.voidedByUserId, principal.userId);
  report = payrollBonusReport(settings(), employees, period);
  assert.equal(report.byEmployee['staff-one'], 86.5); assert.equal(report.byEmployee['staff-two'], 127.5); assert.equal(report.total, 214);
  assert.match(report.detailsByEmployee['staff-two'], /Air Conditioner Sales/);
  assert.doesNotMatch(report.detailsByEmployee['staff-one'], /Legacy attendance award/);
  const csv = payrollBonusCsv(report.bonuses); assert.match(csv, /voided/); assert.match(csv, /Duplicate legacy award/); assert.match(csv, /25.50/);
  assert.match(payrollBonusCsv([{ ...report.bonuses[0], concept: '=1+1' }]), /"'=1\+1"/);
  const ambiguous = [{ id: 'old', name: 'Repeated', payrollAdjustments: [{ ...legacy, employeeId: 'old' }] }];
  assert.equal(payrollBonusReport(ambiguous, [{ id: 'a', name: 'Repeated' }, { id: 'b', name: 'Repeated' }], period).issues.length, 1);
  assert.equal(payrollBonusReport([{ ...database.get('legacy-one')!, sourceStaffId: 'wrong-identity' }], employees, period).total, 0);

  const operations = { staffProfiles: employees, vans: [], vanHalfDaySchedules: [], staffAbsences: [] } as unknown as import('../lib/canonical-operations').CanonicalOperationsState;
  const attendance = { payrollSettings: settings(), timesheets: [], advances: [] };
  const payrollPeriod = payrollPeriodFromDates(period.start, period.end);
  const summaries = employees.map((employee) => summarizeEmployee({ employee, period: payrollPeriod, operations, attendance }));
  const pdf = buildPayrollAccountingPdf({ periodLabel: payrollPeriod.label, summaries, bonusesByEmployee: report.byEmployee,
    bonusBreakdownByEmployee: report.breakdownByEmployee, advancesByEmployee: { 'staff-one': 40 } });
  const text = Buffer.from(pdf).toString('latin1');
  assert.match(text, /Bonuses/); assert.match(text, /Afl. 214.00/); assert.match(text, /Afl. 40.00/);
  for (const label of ['Service Sales', 'Air Conditioner Sales', 'Achievement / Performance', 'Perfect Attendance', 'Other Bonus']) {
    assert.ok(text.includes(`(${label})`), label);
  }
  assert.throws(() => buildPayrollAccountingPdf({ periodLabel: payrollPeriod.label, summaries, bonusesByEmployee: report.byEmployee,
    bonusBreakdownByEmployee: {} }), /do not match/);
  const withoutBonuses = employees.map((employee) => summarizeEmployee({ employee, period: payrollPeriod, operations, attendance: { ...attendance, payrollSettings: settings().map(({ payrollAdjustments: _ignored, ...item }) => item) } }));
  assert.deepEqual(summaries, withoutBonuses, 'Bonuses do not change any attendance/payroll hour value');
  // Exercise the old 13-row page break and a growing roster without dropping rows
  // or appending a separate overtime table. These are presentation-only projections.
  for (const count of [0, 1, 13, 14, 20, 40]) {
    const roster = Array.from({ length: count }, (_, index) => ({
      ...summaries[index % 2],
      employee: { ...employees[index % 2], id: `synthetic-${index}`, name: `Synthetic Employee ${String(index + 1).padStart(2, '0')} Long Surname`, role: 'Technician', employmentStartedAt: '2026-01-01' },
      actualRegularHours: 160 + index, overtimeHours: 15.5,
      overtime150Hours: 9.5, overtime200Hours: 6,
      aoHours: index === 0 ? 8 : 0, vacationHours: index === 1 ? 16 : 0,
      noWorkNoPayHours: index === 2 ? 4 : 0, paidFreeHours: index === 3 ? 2 : 0,
    }));
    const advances = Object.fromEntries(roster.map((item, index) => [item.employee.id, index * 100.25]));
    const bonuses = Object.fromEntries(roster.map((item) => [item.employee.id, 25]));
    const options = { periodLabel: 'SYNTHETIC PREVIEW - Sep 27 to Oct 26, 2026', summaries: roster, advancesByEmployee: advances, bonusesByEmployee: bonuses };
    const before = structuredClone(options);
    const bytes = buildPayrollAccountingPdf(options);
    const reportText = Buffer.from(bytes).toString('latin1');
    assert.equal((reportText.match(/\/Type \/Page\b/g) ?? []).length, 1, `${count} employees stay on one PDF page`);
    assert.match(reportText, /\/Count 1\b/);
    assert.match(reportText, /Page 1 of 1/);
    assert.doesNotMatch(reportText, /OVERTIME PAY RATE BREAKDOWN/);
    assert.doesNotMatch(reportText, /Paid Free|paidFree/, 'Internal paid-free hours are not part of the accountant PDF');
    assert.doesNotMatch(reportText, /\(Regular\)|\(Hours\)/, 'Regular Hours is not part of the accountant PDF');
    for (const label of ['(Employee)', '(Weekly)', '(Base)', '(Regular OT)', '(150%)', '(Special OT)', '(200%)', '(AO / Sick)', '(Vacation)', '(Taken)', '(No Work)', '(/ No Pay)', '(Salary)', '(Advance)', '(Bonus breakdown)', '(Total)', '(Bonuses)', '(TOTALS)']) assert.ok(reportText.includes(label), label);
    assert.doesNotMatch(reportText, /Total OT/);
    for (const item of roster) assert.equal(reportText.split(`(${item.employee.name})`).length - 1, 1, 'Every complete employee name appears exactly once');
    if (count) {
      assert.ok(!reportText.includes('(160 h)'), 'Regular hours remain in source data but are omitted from the PDF');
      assert.ok(!reportText.includes('(15 h 30 min)'), 'The combined overtime column is omitted from the PDF.');
      assert.ok(reportText.includes('(9 h 30 min)'));
      assert.ok(reportText.includes('(6 h)'));
      assert.ok(reportText.includes(`(Afl. ${(25 * count).toLocaleString('en-AW', {minimumFractionDigits: 2, maximumFractionDigits: 2})})`));
    }
    if (count === 14) assert.match(reportText, /\/MediaBox \[0 0 841.89 595.28\]/, 'The current-size workforce fits one A4 landscape sheet');
    assert.deepEqual(options, before, 'PDF generation cannot modify payroll inputs');
    if (process.env.BONUS_TEST_OUTPUT) {
      fs.mkdirSync(process.env.BONUS_TEST_OUTPUT, { recursive: true });
      fs.writeFileSync(`${process.env.BONUS_TEST_OUTPUT}/accounting-${count}-employees.pdf`, bytes);
    }
  }
  const reviewPdf = Buffer.from(buildPayrollAccountingPdf({ periodLabel: 'Review fixture', summaries: [{ ...summaries[0], overtimeRateReviewRequired: true }] })).toString('latin1');
  assert.match(reviewPdf, /REVIEW REQUIRED/);
  const christmas = { ...draft('christmas', 'staff-two', 'christmas_bonus'), concept: '' };
  await save(christmas);
  await save(christmas);
  const newEntry = database.get('staff-two')!.payrollAdjustments!.filter(row => row.id === christmas.id);
  assert.equal(newEntry.length, 1);
  assert.equal(newEntry[0].category, 'christmas_bonus');
  assert.equal(newEntry[0].concept, 'Christmas Bonus');
  testCategoryBreakdown(summaries);
  console.log('PASS bonuses: identity, active recipients, six categories, validation, conflicts, retries, cancellation, grouped CSV/PDF and unchanged hours.');
}

function testCategoryBreakdown(summaries: ReturnType<typeof summarizeEmployee>[]) {
  const other: PayrollAdjustment = { ...legacy, employeeId: employees[0].id, concept: '  CHRISTMAS   bonus ', category: 'other' };
  const inputs: EmployeePayrollSettings[] = [
    { id: employees[0].id, payrollAdjustments: [
      { ...other, id: 'old', amountAfl: 399.99 },
      { ...other, id: 'new', amountAfl: 0.01, category: 'christmas_bonus' },
      { ...other, id: 'attendance', amountAfl: 300, category: 'perfect_attendance', concept: 'Perfect attendance exception' },
      { ...other, id: 'cancelled', status: 'voided' },
      { ...other, id: 'deduction', type: 'deduction' },
      { ...other, id: 'next', payrollPeriodId: payrollPeriodBounds('2026-09-27').id },
    ] },
    { id: employees[1].id, payrollAdjustments: [{ ...other, id: 'second', employeeId: employees[1].id, amountAfl: 200 }] },
  ];
  const before = structuredClone(inputs);
  const result = payrollBonusReport(inputs, [employees[0], { ...employees[1], active: false }], period);
  assert.deepEqual(result.issues, []);
  assert.equal(result.total, 900);
  assert.equal(result.byEmployee['staff-one'], 700);
  assert.deepEqual(result.breakdownByEmployee['staff-one'], [
    { label: 'Perfect Attendance', amount: 300 }, { label: 'Christmas Bonus', amount: 400 },
  ]);
  assert.deepEqual(result.breakdownByEmployee['staff-two'], [{ label: 'Christmas Bonus', amount: 200 }]);
  assert.match(result.detailsByEmployee['staff-one'], /Christmas Bonus/);
  assert.match(payrollBonusCsv(result.bonuses), /"Christmas Bonus","  CHRISTMAS   bonus "/);
  assert.deepEqual(inputs, before, 'Report generation preserves the raw category, history and unrelated entries.');
  assert.equal(result.bonuses.find(entry => entry.id === 'old')?.category, 'other');
  for (const concept of ['No Christmas Bonus', 'Christmas bonus + service sales', 'Christmas', 'Holiday bonus']) {
    assert.equal(bonusCategoryLabel({ ...other, concept }), 'Other Bonus');
  }
  assert.equal(bonusCategoryLabel({ ...other, status: 'voided' }), 'Other Bonus');
  assert.equal(bonusCategoryLabel({ ...other, category: undefined }), 'Bonus');
  assert.equal(bonusCategoryLabel({ ...other, category: 'service_sales' }), 'Service Sales');
  const fractional = payrollBonusReport([{ id: other.employeeId, payrollAdjustments: [{ ...other, amountAfl: 21.005 }] }], employees, period);
  assert.match(fractional.issues.join(' '), /amount precision/);
  for (const changeHistory of [{}, [null], [{}]]) {
    const damaged = { ...other, changeHistory } as PayrollAdjustment;
    const review = payrollBonusReport([{ id: other.employeeId, payrollAdjustments: [damaged] }], employees, period);
    assert.match(review.issues.join(' '), /correction history/);
    assert.equal(review.total, other.amountAfl);
    assert.equal(bonusCategoryLabel(damaged), 'Other Bonus');
  }
  const pdf = Buffer.from(buildPayrollAccountingPdf({ periodLabel: period.id, summaries,
    bonusesByEmployee: result.byEmployee, bonusBreakdownByEmployee: result.breakdownByEmployee })).toString('latin1');
  assert.equal(pdf.match(/\(Christmas Bonus\)/g)?.length, 3, 'One per employee and one category total');
  for (const amount of [300, 400, 700, 200, 600, 900]) assert.ok(pdf.includes(`(Afl. ${amount}.00)`));
  assert.doesNotMatch(pdf, /Other Bonus|Total OT/);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
