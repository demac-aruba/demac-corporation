# Payroll bonus categories and active recipients

## Context and scope
Accounting needs a breakdown of approved bonus amounts per employee on the same PDF row. The ERP has one total, no Christmas category, and offers archived staff in the two bonus selectors. Change ERP Next only. Do not calculate tax, create awards, edit attendance, change salary advances or alter the overtime allocation.

## Authority and risk
Use Deep Review for payroll inputs. Staff status comes from staffProfiles. OPS-STAFF-BONUS-MANUAL and OPS-STAFF-INPUT-CORRECTIONS retain the existing employeePayrollSettings adjustment array, payroll role, version checks, identity and correction history. No schema migration, new collection or rule change. Existing input corrections remain the only manual correction path.

## Acceptance criteria
- Both selectors offer active employees as of the Aruba work date. New entries check the loaded identity and the current profile. Keep past records reportable and correctable.
- Add Christmas Bonus. Resolve an exact Other Bonus Christmas description consistently in the ledger, editor and exports. No inferred awards from names or amounts. Keep unrelated, mixed, voided and deduction entries unchanged.
- Employees and Finance export one PDF with category amounts, employee totals and a reconciled footer. Show the 150% and 200% overtime columns and retain the allocation review warning. Keep detailed CSV compatibility.
- Test isolated synthetic inputs, stale profiles, permissions, retries, correction conflicts, category grouping, totals, long rows and both exports on desktop and mobile. Reverting the client must never erase entries or history.
