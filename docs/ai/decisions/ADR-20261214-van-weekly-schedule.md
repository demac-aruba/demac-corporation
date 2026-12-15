# ADR-20261214 — Effective weekly partial days

Proposed on 2026-12-14 for Operations, Scheduling and Payroll. Applies to [OPS-VAN-PROFILE-003](../BUSINESS_RULES.md), OPS-STAFF-SCHEDULE and OPS-STAFF-ATTENDANCE. Complements the [dated crew decision](ADR-20261026-atomic-van-roster.md).

## Context and decision

Replacing the weekday reinterprets past appointments and inferred attendance. Keep the original fields of each existing `vanHalfDaySchedules` document as its baseline. A new document has no baseline weekday. Only the authenticated Office Booking Authority command `save_van_weekly_schedule` may append a version. Each includes its inclusive Aruba date, actor, server timestamp, weekday and exact work window. Preserve the physical Van reference and pin the canonical lane for versioned reads.

Choose the latest effective date on or before the work date. The last append on a tied date wins. This preserves already-planned later changes. Resolving on the work date lets an operator book ahead and does not require a timer, midnight writes or new queries per slot. The contract covers crew rosters, Field, ordinary booking, manual moves, technician schedule projections, internal blocks and attendance. Existing explicit overtime actions retain consent checks. A partial day offers only full morning spots within the selected window, ending by 13:30. Payroll uses the exact shift. For the weekly base, the template uses the Van rule at period close so that the following period cannot alter that base. Actual daily calculations use each day's rule and existing attendance evidence.

## Integrity and operational limits

Each transaction rechecks the active admin, office or supervisor role, resolves the existing lane and compares the observed revision. A hash of actor, normalized command and prior revision identifies an exact retry. A retry after supersession is stale. Reject retroactive or ambiguous changes, including when the Aruba date changes during validation. An existing conflicting reservation prevents the schedule update. Only the rule document changes. The client receives the updated schedule, invalidates capacity and refreshes an unmodified roster. Other sessions can briefly show cached data. Booking Authority rechecks actual slots and end time on commit.

Bound the work-order read to the affected date interval, stopping before the next saved change. Like crew swaps, refuse to write if the fleet-wide review would exceed 1,000 orders. The current catalog ceilings are 250 Van documents and 250 rule documents. Verify older orders against at most 1,000 services where duration is absent. At 512 schedule revisions require reviewed archival without dropping the baseline. Revisit indexing and these guards with the maintainer before traffic reaches the limits.

## Alternatives and rollout

A single replacement or deferred midnight job cannot answer historical and forward availability together. A per-day copy would introduce additional reads, compulsory backfill and another schedule authority. Existing records need no migration. The baseline cannot reconstruct earlier rules overwritten before rollout.

After human approval, coordinate the Functions readers and command, Firestore direct-write denial and ERP release. Verify deployed function source parity before enabling the editor. Do not rely on a web-only deploy. Old Legacy clients cannot edit weekly rules and their local display remains based on the original fields. Use ERP Next for scheduling. Keep the dated readers and direct-write guard during recovery. Suspend schedule edits if needed and correct future versions through the command. Never revert by removing history or by restoring a pre-version reader after the first write.

See [verification and residual risks](../reviews/van-weekly-schedule-20261214.md).
