import type { CanonicalStaffProfile } from './canonical-operations';
import { payrollPeriodBounds, payrollSettingsForEmployee, type EmployeePayrollSettings, type PayrollPeriodBounds } from './employee-attendance';
import { getFirestoreDocument, mutateFirestoreDocument } from './firebase/firestore-rest';
import { arubaDateKey } from './aruba-date';
import type { AuthPrincipal } from './security';
import { assertPayrollCorrectionPermission, mutatePayrollCorrection, payrollCorrectionPatch, payrollInputAmount, payrollInputDate, type PayrollCorrection, type PayrollInputAudit } from './payroll-input-corrections';

// Existing Legacy contract: employeePayrollSettings/{owner}.payrollAdjustments.
// Deductions stay in the same array and are never changed by the bonus editor.
export type PayrollAdjustment = PayrollInputAudit & {
  id: string; payrollPeriodId: string; employeeId: string; employeeName: string;
  type: 'bonus' | 'deduction'; amountAfl: number; date: string; concept: string;
  status: 'active' | 'voided'; createdAt: string; updatedAt: string;
  createdByUserId?: string; createdByName?: string;
  category?: BonusCategory;
  voidedAt?: string; voidedByUserId?: string; voidedByName?: string; voidReason?: string;
};

export const BONUS_CATEGORIES = {
  perfect_attendance: 'Perfect Attendance', christmas_bonus: 'Christmas Bonus', achievement: 'Achievement / Performance',
  service_sales: 'Service Sales', equipment_sales: 'Air Conditioner Sales', other: 'Other Bonus',
} as const;
export type BonusCategory = keyof typeof BONUS_CATEGORIES;
export type PayrollBonus = PayrollAdjustment & { settingsId: string; canonicalEmployeeId: string };
export type BonusDraft = { id: string; employeeId: string; date: string; amount: string; category: BonusCategory; concept: string };

const normalizedName = (name?: string) => String(name ?? '').trim().toLocaleLowerCase('es').replace(/\s+/g, ' ');

type BonusRecipient = CanonicalStaffProfile & { employmentStartedAt?: string; employmentEndedAt?: string };
export function isActiveBonusEmployee(employee: BonusRecipient, today = arubaDateKey()) {
  return employee.active !== false && employee.availability !== 'Inactivo'
    && (!employee.employmentStartedAt || employee.employmentStartedAt <= today)
    && (!employee.employmentEndedAt || employee.employmentEndedAt >= today);
}

export function validBonusHistory({ changeHistory }: PayrollAdjustment) {
  return changeHistory == null || (Array.isArray(changeHistory)
    && changeHistory.every(entry => entry?.id && entry.request && entry.before && entry.after)
    && new Set(changeHistory.map(entry => entry.id)).size === changeHistory.length);
}

// Resolve the old exact description without mutating the original used by the
// audit trail and the version check. Respect later, explicit category changes.
export function resolvedBonusCategory(bonus: PayrollAdjustment): BonusCategory | undefined {
  if (bonus.type === 'bonus' && bonus.status === 'active' && bonus.category === 'other'
    && normalizedName(bonus.concept) === 'christmas bonus'
    && validBonusHistory(bonus)
    && !bonus.changeHistory?.some(change => change.after.category === 'other' && change.before.category !== 'other')) {
    return 'christmas_bonus';
  }
  return bonus.category && Object.hasOwn(BONUS_CATEGORIES, bonus.category) ? bonus.category : undefined;
}

export function bonusCategoryLabel(bonus: PayrollAdjustment) {
  const category = resolvedBonusCategory(bonus);
  return category ? BONUS_CATEGORIES[category] : 'Bonus';
}

function bonusConcept(draft: Pick<BonusDraft, 'category' | 'concept'>) {
  const concept = draft.concept.trim() || (draft.category === 'christmas_bonus' ? BONUS_CATEGORIES.christmas_bonus : '');
  if (!concept || concept.length > 500) throw new Error('Enter a concept/reason of 1 to 500 characters.');
  return concept;
}

function ownerFor(settings: EmployeePayrollSettings, employees: CanonicalStaffProfile[]) {
  if (settings.sourceStaffId) return employees.find((employee) => employee.id === settings.sourceStaffId);
  const exact = employees.find((employee) => employee.id === settings.id);
  if (exact) return exact;
  const matches = employees.filter((employee) => normalizedName(settings.name) && normalizedName(employee.name) === normalizedName(settings.name));
  return matches.length === 1 ? matches[0] : undefined;
}

export function canManageBonuses(principal: AuthPrincipal) {
  return principal.active && (principal.role === 'super_admin' || principal.role === 'finance' || principal.capabilities.has('payroll_sensitive.view'));
}

export function payrollBonusReport(settings: EmployeePayrollSettings[], employees: CanonicalStaffProfile[], period: PayrollPeriodBounds) {
  const bonuses: PayrollBonus[] = [], issues: string[] = [];
  const seen = new Set<string>();
  for (const document of settings) {
    if (document.payrollAdjustments !== undefined && !Array.isArray(document.payrollAdjustments)) { issues.push(`Invalid bonus history in payroll record ${document.id}.`); continue; }
    const owner = ownerFor(document, employees);
    for (const adjustment of document.payrollAdjustments ?? []) {
      if (!adjustment || typeof adjustment !== 'object') { issues.push(`Invalid bonus entry in payroll record ${document.id}.`); continue; }
      if (adjustment.type !== 'bonus' || adjustment.payrollPeriodId !== period.id) continue;
      if (!owner || ![document.id, owner.id].includes(adjustment.employeeId)) {
        issues.push(`Review employee linkage for bonus ${adjustment.id}; it cannot be assigned safely.`); continue;
      }
      if (seen.has(adjustment.id)) { issues.push(`Duplicate bonus identifier ${adjustment.id}; review before exporting.`); continue; }
      seen.add(adjustment.id);
      if (!adjustment.id || typeof adjustment.date !== 'string' || typeof adjustment.concept !== 'string'
        || !Number.isFinite(adjustment.amountAfl) || adjustment.amountAfl <= 0 || !['active', 'voided'].includes(adjustment.status)) {
        issues.push(`Review details/amount/status for bonus ${adjustment.id}.`); continue;
      }
      if (!validBonusHistory(adjustment)) issues.push(`Review correction history for bonus ${adjustment.id} before exporting.`);
      const cents = Math.round(adjustment.amountAfl * 100);
      if (adjustment.status === 'active' && (!Number.isSafeInteger(cents) || cents / 100 !== adjustment.amountAfl)) {
        issues.push(`Review amount precision for bonus ${adjustment.id} before exporting.`);
      }
      bonuses.push({ ...adjustment, settingsId: document.id, canonicalEmployeeId: owner.id, employeeName: owner.name ?? adjustment.employeeName });
    }
  }
  bonuses.sort((a, b) => b.date.localeCompare(a.date) || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  const byEmployee: Record<string, number> = Object.create(null);
  const detailsByEmployee: Record<string, string> = Object.create(null);
  const breakdownByEmployee: Record<string, { label: string; amount: number }[]> = Object.create(null);
  const centsByEmployee = new Map<string, Map<string, number>>();
  for (const bonus of bonuses.filter((item) => item.status === 'active')) {
    const id = bonus.canonicalEmployeeId;
    const label = bonusCategoryLabel(bonus);
    const groups = centsByEmployee.get(id) ?? new Map<string, number>();
    groups.set(label, (groups.get(label) ?? 0) + Math.round(bonus.amountAfl * 100));
    centsByEmployee.set(id, groups);
    const detail = `${bonus.date} · ${label} · ${bonus.concept} · Afl. ${bonus.amountAfl.toFixed(2)}`;
    detailsByEmployee[id] = [detailsByEmployee[id], detail].filter(Boolean).join(' | ');
  }
  const labels = [...Object.values(BONUS_CATEGORIES), 'Bonus'];
  let totalCents = 0;
  for (const [id, groups] of centsByEmployee) {
    const cents = [...groups.values()].reduce((sum, group) => sum + group, 0);
    byEmployee[id] = cents / 100;
    totalCents += cents;
    breakdownByEmployee[id] = labels.filter(label => groups.has(label)).map(label => ({ label, amount: groups.get(label)! / 100 }));
  }
  if (!Number.isSafeInteger(totalCents)) issues.push('Review the combined bonus amount before exporting.');
  return { bonuses, issues, byEmployee, breakdownByEmployee, detailsByEmployee, total: totalCents / 100 };
}

export function payrollBonusCsv(bonuses: PayrollBonus[]) {
  const rows = [['Employee', 'Date', 'Category', 'Concept / Reason', 'Amount Afl.', 'Status', 'Payroll Period', 'Recorded By', 'Void Reason'],
    ...bonuses.map((item) => [item.employeeName, item.date, bonusCategoryLabel(item), item.concept, item.amountAfl.toFixed(2), item.status, item.payrollPeriodId, item.createdByName ?? '', item.voidReason ?? ''])];
  return '\uFEFF' + rows.map((row) => row.map((cell) => `"${String(cell).replace(/^\s*[=+@-]/, "'$&").replaceAll('"', '""')}"`).join(',')).join('\n');
}

function assertPermission(principal: AuthPrincipal) {
  if (!canManageBonuses(principal)) throw new Error('Bonuses are restricted to authorized payroll users.');
}
function validateOwner(current: EmployeePayrollSettings | null, employee: CanonicalStaffProfile, settingsId: string) {
  if (!current) {
    if (settingsId !== employee.id) throw new Error('The linked payroll settings record no longer exists. Refresh before saving.');
    return;
  }
  if ('recordType' in current || ownerFor(current, [employee])?.id !== employee.id) throw new Error('Payroll employee linkage changed. Refresh before saving.');
  if (current.payrollAdjustments !== undefined && !Array.isArray(current.payrollAdjustments)) throw new Error('Invalid payroll adjustment history. Review before saving.');
}

export async function saveEmployeeBonus(input: {
  employee: CanonicalStaffProfile; employees: CanonicalStaffProfile[]; settings: EmployeePayrollSettings[];
  period: PayrollPeriodBounds; draft: BonusDraft; principal: AuthPrincipal;
}) {
  assertPermission(input.principal);
  const { employee, draft, period, principal } = input;
  if (!employee.id || draft.employeeId !== employee.id || !draft.id || !/^[a-zA-Z0-9_-]+$/.test(draft.id)) throw new Error('Choose a valid employee and bonus request.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.date) || new Date(`${draft.date}T12:00:00Z`).toISOString().slice(0, 10) !== draft.date
    || draft.date < period.start || draft.date > period.end || payrollPeriodBounds(draft.date).id !== period.id) throw new Error('Bonus date must be inside the selected payroll period.');
  const amountText = draft.amount.trim().replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(amountText) || !Number.isFinite(Number(amountText)) || Number(amountText) <= 0 || !Number.isSafeInteger(Math.round(Number(amountText) * 100))) throw new Error('Enter a positive Afl. amount with at most two decimals.');
  if (!Object.hasOwn(BONUS_CATEGORIES, draft.category)) throw new Error('Select a bonus category.');
  const concept = bonusConcept(draft);
  const linked = payrollSettingsForEmployee(input.settings, employee);
  if (!linked && input.settings.some((item) => normalizedName(item.name) === normalizedName(employee.name))) throw new Error('Ambiguous payroll employee linkage. Review before saving a bonus.');
  if (linked && ownerFor(linked, input.employees)?.id !== employee.id) throw new Error('Ambiguous payroll employee linkage. Review before saving a bonus.');
  const settingsId = linked?.id ?? employee.id;
  const amountAfl = Math.round(Number(amountText) * 100) / 100;
  const currentProfile = await getFirestoreDocument<BonusRecipient>('staffProfiles', employee.id, {
    fieldPaths: ['active', 'availability', 'employmentStartedAt', 'employmentEndedAt'],
  });
  const selectedProfile = input.employees.find(item => item.id === employee.id);
  return mutateFirestoreDocument<EmployeePayrollSettings>('employeePayrollSettings', settingsId, (current) => {
    validateOwner(current, employee, settingsId);
    const entries = current?.payrollAdjustments ?? [];
    const existing = entries.find((entry) => entry.id === draft.id);
    if (existing) {
      if (existing.type !== 'bonus' || existing.status !== 'active' || existing.employeeId !== employee.id || existing.payrollPeriodId !== period.id
        || existing.date !== draft.date || existing.amountAfl !== amountAfl || existing.concept !== concept || existing.category !== draft.category || existing.createdByUserId !== principal.userId) {
        throw new Error('This bonus request already exists with different details. Refresh and review its history.');
      }
      return null;
    }
    const today = arubaDateKey();
    if (!currentProfile || !selectedProfile || !isActiveBonusEmployee(currentProfile, today)
      || !isActiveBonusEmployee(selectedProfile, today) || !isActiveBonusEmployee(employee, today)) {
      throw new Error('Only active employees can receive a new bonus. Refresh the employee list.');
    }
    const now = new Date().toISOString();
    const bonus: PayrollAdjustment = { id: draft.id, employeeId: employee.id, employeeName: employee.name ?? '', type: 'bonus',
      payrollPeriodId: period.id, date: draft.date, category: draft.category, concept, amountAfl, status: 'active',
      createdAt: now, updatedAt: now, createdByUserId: principal.userId, createdByName: principal.displayName };
    return { payrollAdjustments: [...entries, bonus], ...(!current ? { sourceStaffId: employee.id, name: employee.name ?? '' } : {}) };
  });
}

/** Compatibility entry point; new UI supplies its own stable correction request ID. */
export async function voidEmployeeBonus(input: { bonus: PayrollBonus; employee: CanonicalStaffProfile; reason: string; principal: AuthPrincipal }) {
  if (!input.reason.trim()) throw new Error('Enter a cancellation reason of 1 to 500 characters.');
  return correctEmployeeBonus({ bonus: input.bonus, employee: input.employee, correction: {
    requestId: `void-${input.bonus.id}-${input.bonus.updatedAt}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 160),
    action: 'delete', reason: input.reason, principal: input.principal,
  } });
}

export function bonusValues(bonus: PayrollAdjustment) {
  return { employeeId: bonus.employeeId, employeeName: bonus.employeeName, date: bonus.date, payrollPeriodId: bonus.payrollPeriodId,
    amount: bonus.amountAfl, category: bonus.category ?? '', concept: bonus.concept, status: bonus.status };
}

export async function correctEmployeeBonus(input: {
  bonus: PayrollBonus; employee: CanonicalStaffProfile; draft?: Pick<BonusDraft, 'date' | 'amount' | 'category' | 'concept'>; correction: PayrollCorrection;
}) {
  assertPayrollCorrectionPermission(input.correction.principal);
  const { bonus, draft, correction } = input;
  const before = bonusValues(bonus);
  let after = { ...before, status: 'voided' as string };
  if (correction.action === 'edit') {
    if (!draft) throw new Error('Missing bonus details.');
    const date = payrollInputDate(draft.date), amount = payrollInputAmount(draft.amount);
    if (!Object.hasOwn(BONUS_CATEGORIES, draft.category)) throw new Error('Select a bonus category.');
    const concept = bonusConcept(draft);
    after = { ...before, date, payrollPeriodId: payrollPeriodBounds(date).id, amount, category: draft.category, concept };
  }
  return mutatePayrollCorrection<EmployeePayrollSettings>(bonus.settingsId, (current) => {
    validateOwner(current, input.employee, bonus.settingsId);
    const entries = current?.payrollAdjustments ?? [];
    const matching = entries.filter((entry) => entry.id === bonus.id);
    const existing = matching[0];
    if (matching.length !== 1 || existing.type !== 'bonus' || ![bonus.settingsId, input.employee.id].includes(existing.employeeId)) throw new Error('Bonus no longer matches this employee. Refresh and review.');
    // Report labels may use the current employee name; stored historical name stays intact.
    const expectedValues = { ...before, employeeName: existing.employeeName };
    const persistedAfter = { ...after, employeeName: existing.employeeName };
    const audit = payrollCorrectionPatch({ current: existing, expected: bonus, before: bonusValues(existing), expectedValues, after: persistedAfter, correction });
    if (!audit) return null;
    return { payrollAdjustments: entries.map((entry) => entry.id === bonus.id ? { ...entry, date: after.date,
      payrollPeriodId: after.payrollPeriodId, amountAfl: after.amount, ...(after.category ? { category: after.category } : {}), concept: after.concept,
      status: after.status, ...audit } : entry) };
  });
}
