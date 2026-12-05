# Effective dating of Van weekly partial days

- Status: proposed for release
- Date: 2026-12-05
- Owners: ERP Operations, Scheduling and Workforce
- Rule: OPS-VAN-PROFILE-003

## Decision

Keep existing top-level schedule fields as the original baseline in `vanHalfDaySchedules`. Each change appends a complete weekly rule to `versions` on the same document. Use the greatest `effectiveFrom` that is at or before the requested Aruba business date. When two entries take effect on the same date, the last append wins. This also supports a January return entered before a December correction. A Van without an existing rule starts with an inactive baseline. Preserve the existing document ID for previously configured Vans.

The canonical editor compares the document it read with the operator's draft, then saves using a Firestore document-version precondition. The access rules check the actor, the date against server time, the valid work window, and the intact prior entries. Historic rules remain readable without a migration. Replacing the top-level weekday would make the past depend on today's configuration. Separate per-day documents would require new collection scans or indexes by readers that already fetch the fleet's rule documents.

## Tradeoffs and recovery

Rare weekly-policy changes add a small entry per change to the existing document. Keep the baseline and all accepted corrections. If a Van approaches Firestore's document-size limit, plan archival with a separate compatibility review. The system can preserve changes going forward; it cannot reconstruct rules overwritten before this feature.

Deploy date-aware readers and the protective rules before enabling writes in the new editor. Include the packaged `sendDailyTechnicianSchedules` reader in the Functions release; the historical messaging workflow does not watch every transitive module. Deploying its code does not require invoking the scheduler or touching its queue. Older screens can continue to read a legacy baseline but cannot interpret a new version. Refresh web clients and use the dated ERP editor for changes. After the first version is saved, keep dated readers and the data guard during any rollback; disable the editor or forward-fix the readers. A scheduling mistake can be corrected with another dated entry. No production backfill, data purge or outbound message is part of the rollout.

## Evidence

[Task and acceptance](../tasks/van-weekly-schedule-effective-date.md) · [Review](../reviews/van-weekly-schedule-effective-date.md)
