# Salary advances in an employee’s final payroll period

## Scope and decision

The calendar already used employment dates and recorded time to select employees. Salary Advances used the current active directory. A departure during the selected period removed the employee immediately, and a future hire could appear early. Period navigation also retained the previous date and could move the operator back to the wrong period on save.

Under OPS-STAFF-ADVANCE-PERIOD, a payroll operator can record a final settlement for any employee whose employment intersects the selected period. For a December 15 departure, the period from November 27 through December 26 accepts advances dated December 22 and 26. From December 27 onward the employee is excluded from new advances. New time entries stop after December 15. Historical entries, including explicit adjustments for archived employees, remain independently reportable.

The form uses the existing canonical staff profile and the same employment bounds as payroll. A period change resets the advance form. The creation path verifies the selected period against the actual date. An audited move to another period checks the destination using the same profile ID. Replays, voids and within-period corrections retain the existing history contract. No new storage, staff activation, schedule change, deduction, security rule or data migration is involved. Eligibility uses the loaded profile. Existing Firestore payroll permissions remain the authorization boundary.

## Independent review and evidence

The reviewer identified two additional cases during the financial review. Direct calls could create time entries after a known departure. A failed payroll reload could expose previously loaded ledger rows when the filter returned to all employees. Creation now checks employment on the work date and the ledger requires a successful payroll load and the existing permission.

Desktop and mobile tests used synthetic employees and isolated persistence. Coverage includes cash and transfer, the 26/27 boundary, returning to a prior period, refresh, active and former employees, future hires, the all-employees view, invalid dates, out-of-period edits, permission denial, retries, and payroll totals in both Employees and Finance. A final-period advance changes the advance amount in PDF and CSV without changing regular or overtime hours. The following period excludes the employee and advance. See the PR checks for the build and integrated tests.

## Release and recovery

This is an ERP Next web change. Roll back to the previous web revision if needed. A rollback does not delete or reverse saved advances. Use the existing reasoned correction and void workflow to resolve any individual input errors.
