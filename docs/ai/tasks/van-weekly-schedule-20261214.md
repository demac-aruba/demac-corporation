# Effective weekly Van schedules

## Context and scope

The owner requests a start date for each change, protecting historical availability, jobs and payroll. The existing two editors overwrite one rule. Retain the recurring partial day, its hours, Sunday closure, existing crew inheritance, explicit overtime exceptions and the existing Booking Authority. Exclude a fleet configuration change, backfill, automatic rescheduling and any production release.

## Governance and acceptance

- OPS-VAN-PROFILE-003, OPS-STAFF-SCHEDULE, OPS-STAFF-ATTENDANCE and OPS-SCHED. Each date uses the latest applicable version from the same Van rule. An earlier day must produce the same availability, report and daily payroll calculation it produced before the edit.
- An active operations user chooses today or a later date in Aruba, inclusive, with no expiry. A later change supersedes this one only from its own date. Preserve scheduled later changes and allow corrections on the same effective date.
- Reject stale, unauthorized, backdated or conflicting changes. Log actor and time. No change may move orders, alter timesheets, send messages, or release locks. Old clients must fail closed on direct writes.
- An ordinary booking must respect the destination date at offer and commit, even after a competing change.

## Plan, risk and evidence

Freeze legacy fields and append validated history in a server transaction. Share the same date contract between the ERP and Functions. Exercise synthetic browser, transaction, payroll and schedule fixtures and Firestore rules. Check version changes around month end, crew transfers, partial-day conflict and races. A release would require protected writers and compatible readers together. See the [decision](../decisions/ADR-20261214-van-weekly-schedule.md) and [review](../reviews/van-weekly-schedule-20261214.md).
