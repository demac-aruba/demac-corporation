# Review of bonus types and accounting detail

## Scope and ownership
Independent review by a second reviewer, separate from implementation. The reviewed ERP Next paths cover the bonus ledger and correction editor, accounting exports in Employees and Finance, their shared report and PDF, and the schedule, adjustment and browser regression cases. Reference OPS-STAFF-BONUS-MANUAL, OPS-STAFF-INPUT-CORRECTIONS and the existing payroll input correction ADR. The staff and payroll authorities remain unchanged.

## Findings and resolution
- Invalid history could cause the ledger and payroll report to fail while resolving an old category. The report retains the amount, flags the record, disables its correction controls and blocks export until reviewed. Synthetic corrupt history tests passed.
- A specific category change back to Other must take precedence over an old Christmas description. The category resolver honors audited changes. A projection leaves the stored value available for exact version checks. Corrections, conflicts, undo by another audited edit and retries were tested.
- A former employee must disappear from the selectors without disappearing from a past payroll. The full roster is used for historical identity and the two selectors use the current Aruba date. New entries recheck a masked staff profile before the existing versioned payroll patch. This check is separate from the payroll document write. Simultaneous offboarding after that read remains a race across records. Existing payroll writers are trusted and Firestore rules did not change.

## Verification and release
- Local TypeScript and acceptance checks covered bonus categorization, unrelated entries, denials, lost responses, serial corrections, concurrent changes, active and inactive recipients, employee schedules and attendance. No test used real payroll records.
- Browser fixtures covered the Employees and Finance PDF and CSV paths on desktop and mobile, no writes from reading historical bonuses, hidden former employees, preserved historical records, and a denied profile read.
- Synthetic accounting sheets were rendered for zero to forty staff, including several categories in one row. Category subtotals and employee totals were reconciled in cents. The 14-person sample stayed on one landscape A4 page. Very dense rosters use the existing taller sheet strategy.
- No material blockers after the independent retest. Require the PR build and typecheck checks and owner release approval. Reverting the web client preserves input data. A prior client may use its generic label for a new category. No backfill runs on load. No live employee edits, tax logic, payroll deduction or permission changes are part of this release.
