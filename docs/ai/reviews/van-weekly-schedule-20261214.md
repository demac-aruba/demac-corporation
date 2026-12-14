# Review of effective weekly partial days

## Scope and decision

Independent review of the feature branch based on ca8f202. A separate reviewer examined the diff and affected callers without implementing changes. The scope covers [the task](../tasks/van-weekly-schedule-20261214.md) and [the schedule contract](../decisions/ADR-20261214-van-weekly-schedule.md). No blocking issue remains in the reviewed code. The release and production access-rule change are pending owner approval.

## Findings verified after correction

- A two-spot 10:30 booking could change its last owned slot across lunch while its stored end remained stale. Revalidation now refreshes the end and commit rejects inconsistent ownership. Tests cover both directions.
- Date-specific readers now pin the lane when a physical alias is renumbered. Ambiguous edits fail. The UI and server agree on complete hourly spots for new partial days.
- Legacy arrays, explicit ends, earlier durations, holds and the former extra spot can conflict. The command protects them before writing. New Van and roster edits are interlocked.
- The independent review included 102 focused tests and a separate 30,295-date comparison against an independent chronological model, including repeated saves.

## Local verification

- ERP Next TypeScript, production build and prebuild gates passed. The roster acceptance suite compares every day of a closed payroll period, report totals, saved overtime, absence, both crew members, assignments and capacity after a change on day 27. Live scheduling and attendance suites passed.
- Chromium synthetic tests at 1440 and 390 pixels covered date validation, two future changes, correction, reload, permissions, conflict recovery and crew draft preservation. Run `node apps/erp-next/scripts/van-weekly-schedule-browser.cjs` using the roster browser test dependencies. Settings was also checked on both widths.
- Functions syntax validation passed. The local combined booking, scheduling, roster, technician, office and Work Order run passed 472 tests. The new cases cover legacy dates, today in Aruba, midnight rollover, duplicates, authorization, stale writes, conflict protection and retry.
- Firestore emulator tests passed for the roster and weekly change (5), internal blocks (2), operational moves and overtime (23), schedule history (1) and historical Project reservations (9). Direct admin and office writes were denied. A real emulator race between a two-spot booking and the first schedule creation left one winner and consistent locks.
- All data used for writes was synthetic. No production record, configuration, provider message or credential was used for testing. Live service latency and historical data predating the stored baseline are outside this evidence. Review the volume limits and coordinate rollout before release.

## Baseline comparison and integration follow-up

Compiled the previous main tree separately. A synthetic year with five Vans, ten employees and four appended changes per Van produced identical results for all earlier dates across 120 monthly employee summaries, 3,650 attendance and payroll days, 1,825 work-order projections and 12,775 visual slot checks.

The first remote ERP Next run exposed a stale test transport for new Van creation. The dynamic fleet scenario now runs the real weekly command on the synthetic newly created Van. It verifies exactly one dated change, no weekly change on profile activation and zero direct schedule writes, preserving the prior messaging checks. Both desktop and mobile passed locally.
