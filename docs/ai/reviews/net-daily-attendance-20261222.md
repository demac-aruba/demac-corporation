# Net daily attendance and split shifts, 22 December 2026

## Scope and acceptance

The owner identified two hours of overtime and two hours of unpaid or paid absence on an eight-hour split shift. Reproduction in the desktop and mobile editor confirmed that both window deviations were added to overtime while only six hours inside the planned window counted as regular. The earlier part-time fix left standard days on the schedule-variance path. The same defect affected a continuous eight-hour day shifted by one hour.

For a 09:00–18:00 plan with a planned 60-minute lunch, actual 08:00–10:00 and 13:00–19:00 with zero breaks mean 480 regular minutes, 180 minutes between intervals, no overtime, no classification and no extra lunch deduction. Ending at 18:59 leaves a one-minute shortfall. Ending at 19:01 earns one minute at the default 150%. Explicit special rates still require allocation of the actual overtime. See OPS-STAFF-ATTENDANCE-DAILY-NET.

## Change and authority

The existing clock-window calculation supplies diagnostics, break accounting and deduplicated evidence. Employee Calendar and save use the same daily pay projection. Recurring schedules, permissions, Sunday closure, explicit flexible premiums, standalone emergencies and the 27–26 period stay in place. No collection, migration or new source of truth is introduced. The existing authenticated employeeTimesheets write retains actor, reason, before/after snapshots, adjacent-day validation and stale-edit protection. A saved day with real clocks and a different calculation offers an explicit correction. Opening it does not post changes. Payroll aggregates the stored overtime minutes before rounding.

Work Order completion adds only the new time beyond existing clocks and evidence. Previous premium choices are preserved. An unambiguous paid or unpaid permission is retained only on the balance still missing. Incompatible decisions with time still to distribute abort the entire transaction for Payroll review. Retry uses the new completion time, so verify the actual end if review delayed closure. Earlier records with incorrect classifications require separate correction. A later order alone does not authorize historical repricing.

## Independent review and verification

A separate reviewer checked the calculation, save, payroll and Work Order paths. Findings addressed include standalone evidence inheriting fictitious base hours, an ordinary clock without manual rates bypassing the daily rule in Work Orders, and a permission edit repricing historical work. A second check caught accumulated rounding in period totals. Three one-minute days must total three minutes.

Synthetic cases cover full and short schedules, single and split attendance, 479/480/481 minutes, unpaid breaks, shifted and overnight work, mixed rates, true shortfalls, overlapping orders, conflicting decisions, retry, stale writes and audit history. Browser tests exercise desktop and mobile preview, persistence and reload with isolated adapters. Additional cases retain old amounts on note or permission edits and explicitly correct a saved split. No live employee data is used. The pull request checks provide the type, build, emulator and integration evidence for the revision.

## Recovery

Release the web and Work Order changes together after required checks and approval. On failure restore the preceding web and Work Order revisions. Identify affected dates in the recorded change history for separate authorized review. Do not run a bulk rewrite.
