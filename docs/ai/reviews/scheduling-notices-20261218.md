# Independent review of optional schedule-change notices

The independent reviewer examined the change on top of 8e8c4f4, including the
Office endpoint, lifecycle writes, CRM resolution, the operator dialog, the
confirmation producer, monitor, transport and integration tests. The reviewer
did not implement the change. The scope follows
[OPS-SCHED-NOTICE-001](../tasks/scheduling-notices-20261218.md).

## Findings and disposition

| Severity | Evidence | Resolution |
| --- | --- | --- |
| High | A contact document could override its own identity with a different embedded ID. | Resolve by canonical document ID and validate property and dwelling relationships before enqueue and dispatch. |
| High | A queued notice could remain eligible when the phone or assignment changed after enqueue. | Revalidate the selected CRM identity and time before claim and the final permit. Reject expired, cancelled or superseded notices. |
| Medium | A legacy property contact with a generated identifier was not listed as a choice. | Retain the directory's generated ID and reject ambiguous duplicates. |
| Medium | The slot-history integration fixture lacked the new Office client methods. | Add fail-on-call stubs and run the complete history exercise. |
| Low | The old hold instructions conflicted with an explicitly selected provisional notice. | Clarify the Office note without altering existing bookings. |

## Evidence

The independent review ran 441 tests across 32 suites and reproduced changed
numbers, inactive links, wrong properties, stale statuses, expiration, dismissal
and reselection. The builder additionally ran 702 focused tests across 60 suites
and 16 Firestore emulator scenarios. These sets overlap. The emulator covered
the actual Office facade, concurrent request replay, date-only changes, retained
holds, a revoked contact between claim and permit, and one permitted attempt
under concurrent retries. Functions validation and ERP Next type, scheduling
and lifecycle checks passed. Chromium covered the new dialog on desktop and
mobile, failures, the detail panel, slot history, fleet size and timed refresh.

## Decision

Pass for review on the feature branch. No customer or provider was contacted.
The UI reports queue acceptance, never guaranteed delivery. A provider send
already authorized cannot be recalled. Keep the coordinated release order in
the task notes. Production deployment remains subject to owner approval.
